import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildBaseline, CLOCKS, clockValue, loadUnits, lookup, quantile, type Clock, type Unit } from "./baseline.ts";
import { measureWindow } from "./clocks/chunks.ts";
import type { Config } from "./config.ts";
import { loadSession } from "./ingest.ts";
import { KINDS, SIZES, type Kind, type Size } from "./rules/engine.ts";
import type { Store } from "./store/db.ts";
import { ID_RE } from "./store/schema.ts";

/**
 * Receipts: an append-only JSONL log of estimate events (`<home>/receipts.jsonl`). A receipt is immutable;
 * later events (final estimate, extend, close, corrections) refer to it by id. The scope line is the one piece
 * of agent-written text wallpace stores, capped at SCOPE_MAX chars.
 */
export const SCOPE_MAX = 120;

export interface BaselineRef { p50: number; p80: number; n: number; key: string; path: string[] }

export interface Receipt {
  t: "receipt";
  v: 1;
  id: string;
  /** When the forecast was issued (the CLI call). */
  issuedAt: number;
  /** Where measurement starts: the prompt that started the task (absent on early receipts: `issuedAt`). */
  windowFrom?: number;
  sessionId: string;
  scope: string;
  kind: Kind;
  kindSource: "explicit" | "rules";
  /** The agent's own pre-work size judgment. */
  size: Size;
  /** Whether the receipt is the session's first task (no earlier task chunk or receipt in the session). */
  opener: "first" | "later";
  model: string | null;
  /** The clock the guess, baseline and final estimate are in. */
  clock: Clock;
  /** Locked before the baseline is shown. ms */
  unaidedGuess: number;
  /** The guess divided by the agent's typical over-estimate at issue time (≥ 3 earlier done receipts). ms */
  calibratedGuess?: number;
  /** Messages from a person expected until done, counting the one that started the task (0 for agent hand-offs). */
  predictedHumanPrompts: number;
  baseline: BaselineRef | null;
  ruleVersion: string;
  dataCutoff: number;
  /** Set on sub-tasks: the receipt this one was split from. */
  parent?: string;
  /** Prepared ahead of a go: no window until `start`. */
  planned?: true;
}

/** One measured window: a stretch of one session. */
export interface Window { sessionId: string; start: number; end: number }

export interface Actual {
  start: number; end: number;
  wallEngaged: number; agentWork: number; externalWait: number; humanInLoop: number; unobserved: number;
  /** Time waiting on sub-tasks while this session had nothing of its own running (part of task time). */
  delegatedWait?: number;
  /** Gaps ending in a peer prompt that no sub-task window covers (not task time); absent on older receipts. */
  peerWait?: number;
  /** Agent time summed over this session's streams (in-session sub-agents counted separately). */
  agentSummed?: number;
  humanPrompts: number; turns: number;
  /** The windows measured (one per session stretch); absent on early receipts (then [start, end]). */
  windows?: Window[];
}

/**
 * A sub-task, declared by the session that holds `parent`: scope, the declarer's locked guess and the computed
 * estimate (baseline at declaration, coded adjustments). Another session claims it, which starts its window.
 */
export interface SubtaskDecl {
  t: "subtask"; v: 1; id: string; parent: string; at: number;
  scope: string; kind: Kind | "unclassified"; kindSource: "explicit" | "rules"; size: Size; clock: Clock;
  unaidedGuess: number; predictedHumanPrompts: number;
  calibratedGuess?: number;
  baseline?: BaselineRef | null; model?: string | null;
  finalEstimate?: number; basis?: FinalBasis; adjustments?: Adjustment[];
  /** Another sub-task of the same parent that must finish first (for the team's critical path). */
  after?: string;
  /** The last part of the estimate that needs a shared one-at-a-time resource (a shared verify, a deploy lock), ms. */
  serial?: number;
}

export interface Claim {
  t: "claim"; id: string; at: number; sessionId: string; opener: "first" | "later"; model: string | null;
  baseline: BaselineRef | null; ruleVersion: string; dataCutoff: number;
  /** Where the worker's window starts: the hand-off prompt (absent on early claims: `at`). */
  windowFrom?: number;
}

export type CloseStatus = "done" | "paused" | "abandoned";

/**
 * The ways to move a final estimate off the baseline: fixed codes for waits known to take minutes, sized from
 * measured history where there is some. They only add time. The final is computed, never typed.
 */
export const ADJUSTMENTS = { build: 1, ci: 1, deploy: 1, external: 1 } as const;
/** Codes accepted before the menu was cut (still read and scored). */
const RETIRED_ADJUSTMENTS = {
  "test-suite": 1, browser: 1, migration: 1, "multi-part": 1, "small-change": -1, "known-fix": -1, mechanical: -1, "partly-done": -1,
} as const;
export type AdjustCode = keyof typeof ADJUSTMENTS | keyof typeof RETIRED_ADJUSTMENTS;
const ALL_ADJUSTMENTS: Record<string, number> = { ...ADJUSTMENTS, ...RETIRED_ADJUSTMENTS };
export interface Adjustment { code: AdjustCode; ms: number }
/** What the final starts from: the baseline P50 (default), its P80 (named risk), or the guess when there is no baseline. */
/** `path`: a team receipt's planned critical path over its sub-tasks. */
export type FinalBasis = "p50" | "p80" | "guess" | "path";

/** Why a receipt is left out of scoring. Fixed codes only: no free text is stored. */
export const EXCLUDE_REASONS = ["scope-changed", "mismeasured", "test", "duplicate"] as const;
export type ExcludeReason = (typeof EXCLUDE_REASONS)[number];

export type ReceiptEvent =
  | Receipt
  | SubtaskDecl
  | Claim
  /**
   * The forecast. The first one is the issued forecast and is final; later ones carry `replan` and are kept as
   * dated replans, never scored. `basis` and `adjustments` are absent on early, free-typed finals.
   */
  | { t: "final"; id: string; at: number; finalEstimate: number; basis?: FinalBasis; adjustments?: Adjustment[]; replan?: boolean }
  | { t: "extend"; id: string; at: number }
  | { t: "close"; id: string; at: number; status: CloseStatus; actual: Actual | null }
  /** Reopen a paused receipt with a new window in `sessionId` starting at `at` (any session, e.g. the next one). */
  | { t: "resume"; id: string; at: number; sessionId: string }
  /**
   * Corrections. Windows and status are correctable; estimates and measured clocks are not (an amended window
   * is measured again from the transcript). `reopen` undoes a close of any status. `amend` moves the current
   * window's start and/or end; on a closed receipt it carries the actual re-measured over the new window.
   * `remeasure` refreshes a closed parent's actual after one of its sub-tasks changed.
   */
  /** Open a planned receipt's window (in `sessionId`, from `windowFrom`, else `at`). */
  | { t: "start"; id: string; at: number; sessionId: string; windowFrom?: number }
  /** Remove a receipt created by mistake, with its sub-tasks, from everything (the log keeps the record). */
  | { t: "delete"; id: string; at: number }
  | { t: "reopen"; id: string; at: number }
  | { t: "amend"; id: string; at: number; from?: number; to?: number; actual?: Actual | null }
  | { t: "remeasure"; id: string; at: number; actual: Actual | null }
  | { t: "exclude"; id: string; at: number; reason: ExcludeReason }
  | { t: "include"; id: string; at: number };

export interface ReceiptState {
  /** For an unclaimed sub-task, `sessionId` is "" and `issuedAt` is the declaration time. */
  receipt: Receipt;
  /** False for a declared sub-task nobody has claimed yet, and for a planned receipt not started yet. */
  claimed: boolean;
  /** Prepared ahead of a go and not started yet. */
  planned: boolean;
  /** Start of the current window (prompt that started the task, claim, resume, or an amended start). */
  windowStart: number;
  /** Every window start of this receipt, by session (cuts earlier receipts' windows in that session). */
  starts: { sessionId: string; at: number }[];
  /** The issued forecast; null until `final`. */
  finalEstimate: number | null;
  finalAt: number | null;
  /** How the issued forecast was computed; null for early free-typed finals. */
  finalBasis: FinalBasis | null;
  /** How the final was composed; empty for early free-typed finals. */
  adjustments: Adjustment[];
  /** Later forecasts, kept for the record, never scored. */
  replans: { at: number; finalEstimate: number }[];
  /** Number of following chunks merged into this receipt's window. */
  extends: number;
  closed: { status: CloseStatus; actual: Actual | null; at: number } | null;
  /** Earlier windows combined, frozen when the receipt was paused before a `resume`. */
  segments: Actual[];
  /** End of the current window set by `amend --to` (otherwise it follows the chunks). */
  windowTo: number | null;
  /** Left out of scoring, with the reason code. */
  excluded: ExcludeReason | null;
  /** Set on sub-tasks: the sub-task that had to finish first. */
  after: string | null;
  /** Set on sub-tasks: the serial slot at the end of the estimate (ms), 0 when none. */
  serial: number;
}

export const receiptsPath = (cfg: Pick<Config, "home">) => join(cfg.home, "receipts.jsonl");

export function newId(now = Date.now()): string {
  return `r-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function checkAdjustments(list: Adjustment[] | undefined, active: boolean): void {
  for (const a of list ?? []) {
    const dir = active ? (ADJUSTMENTS as Record<string, number>)[a.code] : ALL_ADJUSTMENTS[a.code];
    if (dir === undefined) throw new Error(`unknown adjustment ${a.code}`);
    if (!Number.isFinite(a.ms) || Math.sign(a.ms) !== dir) throw new Error(`adjustment ${a.code} must be ${dir > 0 ? "+" : "-"}minutes`);
  }
}

function checkEvent(e: ReceiptEvent): void {
  if (!ID_RE.test(e.id)) throw new Error("receipt id not id-like");
  if ((e.t === "claim" || e.t === "resume" || e.t === "start") && !ID_RE.test(e.sessionId)) throw new Error("session id not id-like");
  if (e.t === "subtask" && !ID_RE.test(e.parent)) throw new Error("parent id not id-like");
  if (e.t === "subtask" && e.after !== undefined && !ID_RE.test(e.after)) throw new Error("after id not id-like");
  if (e.t === "subtask" && e.serial !== undefined && !(e.serial > 0 && e.serial <= (e.finalEstimate ?? e.unaidedGuess))) throw new Error("serial slot must be > 0 and within the estimate");
  if (e.t === "exclude" && !(EXCLUDE_REASONS as readonly string[]).includes(e.reason)) throw new Error(`reason must be one of ${EXCLUDE_REASONS.join(", ")}`);
  if (e.t === "final") {
    if (!(e.finalEstimate > 0)) throw new Error("final estimate must be > 0");
    if (e.basis !== undefined && !["p50", "p80", "guess", "path"].includes(e.basis)) throw new Error("unknown final basis");
    checkAdjustments(e.adjustments, true);
  }
  if (e.t === "amend") {
    if (e.from === undefined && e.to === undefined) throw new Error("amend needs from and/or to");
    if ([e.from, e.to].some((x) => x !== undefined && !Number.isFinite(x))) throw new Error("amend times must be numbers");
    if (e.from !== undefined && e.to !== undefined && e.from >= e.to) throw new Error("amend: from must be before to");
  }
  if (e.t !== "receipt" && e.t !== "subtask") return;
  if (e.t === "receipt" && !ID_RE.test(e.sessionId)) throw new Error("session id not id-like");
  if (e.t === "receipt" && e.windowFrom !== undefined && !(e.windowFrom <= e.issuedAt)) throw new Error("window can't start after the issue time");
  if (e.t === "receipt" && e.planned && e.windowFrom !== undefined) throw new Error("a planned receipt has no window until start");
  if (e.t === "subtask") {
    checkAdjustments(e.adjustments, true);
    if (e.finalEstimate !== undefined && !(e.finalEstimate > 0)) throw new Error("final estimate must be > 0");
  }
  if (e.scope.length === 0 || e.scope.length > SCOPE_MAX || /[\r\n]/.test(e.scope)) throw new Error(`scope must be one line of 1-${SCOPE_MAX} chars`);
  if (![...KINDS, "unclassified"].includes(e.kind)) throw new Error("unknown kind");
  if (!(SIZES as readonly string[]).includes(e.size)) throw new Error("size must be S, M or L");
  if (!(CLOCKS as readonly string[]).includes(e.clock)) throw new Error("unknown clock");
  if (!(e.unaidedGuess > 0)) throw new Error("unaided guess must be > 0");
  if (!(Number.isInteger(e.predictedHumanPrompts) && e.predictedHumanPrompts >= 0)) throw new Error("predicted human prompts must be an integer ≥ 0");
}

export function appendEvent(cfg: Pick<Config, "home">, e: ReceiptEvent): void {
  checkEvent(e);
  appendFileSync(receiptsPath(cfg), JSON.stringify(e) + "\n");
}

const blank = (receipt: Receipt, claimed: boolean, start: number): ReceiptState => ({
  receipt, claimed, planned: false, windowStart: start, starts: claimed ? [{ sessionId: receipt.sessionId, at: start }] : [],
  finalEstimate: null, finalAt: null, finalBasis: null, adjustments: [], replans: [], extends: 0, closed: null, segments: [], windowTo: null, excluded: null, after: null, serial: 0,
});

export function readReceipts(cfg: Pick<Config, "home">): Map<string, ReceiptState> {
  const out = new Map<string, ReceiptState>();
  const deleted = new Set<string>();
  const path = receiptsPath(cfg);
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    let e: ReceiptEvent;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== "object" || typeof e.id !== "string") continue;
    if (deleted.has(e.id)) continue;
    if (e.t === "delete") { deleted.add(e.id); continue; }
    if (e.t === "receipt") {
      const st = blank(e, !e.planned, e.windowFrom ?? e.issuedAt);
      st.planned = !!e.planned;
      out.set(e.id, st);
      continue;
    }
    if (e.t === "subtask") {
      const { t: _t, at, finalEstimate, basis, adjustments, after, serial, baseline, model, ...rest } = e;
      const receipt: Receipt = { ...rest, t: "receipt", issuedAt: at, sessionId: "", opener: "later", model: model ?? null, baseline: baseline ?? null, ruleVersion: "", dataCutoff: 0 };
      const st = blank(receipt, false, at);
      if (finalEstimate !== undefined) { st.finalEstimate = finalEstimate; st.finalAt = at; st.finalBasis = basis ?? null; st.adjustments = adjustments ?? []; }
      st.after = after ?? null;
      st.serial = serial ?? 0;
      out.set(e.id, st);
      continue;
    }
    const st = out.get(e.id);
    if (!st) continue;
    // Corrections apply whether the receipt is open or closed.
    if (e.t === "exclude") { st.excluded = e.reason; continue; }
    if (e.t === "include") { st.excluded = null; continue; }
    if (e.t === "final") {
      // The first forecast is the issued one; later ones are replans.
      if (st.finalEstimate === null && !e.replan && !st.closed) { st.finalEstimate = e.finalEstimate; st.finalAt = e.at; st.finalBasis = e.basis ?? null; st.adjustments = e.adjustments ?? []; }
      else st.replans.push({ at: e.at, finalEstimate: e.finalEstimate });
      continue;
    }
    if (e.t === "amend") {
      if (!st.claimed) continue;
      if (e.from !== undefined) {
        st.windowStart = e.from;
        const last = st.starts.at(-1);
        if (last) last.at = e.from;
      }
      if (e.to !== undefined) st.windowTo = e.to;
      if (st.closed && e.actual !== undefined) st.closed = { ...st.closed, actual: e.actual };
      continue;
    }
    if (e.t === "remeasure") { if (st.closed) st.closed = { ...st.closed, actual: e.actual }; continue; }
    if (e.t === "start") {
      if (!st.planned || st.closed) continue;
      st.planned = false;
      st.claimed = true;
      st.receipt = { ...st.receipt, sessionId: e.sessionId };
      st.windowStart = e.windowFrom ?? e.at;
      st.starts.push({ sessionId: e.sessionId, at: st.windowStart });
      continue;
    }
    if (st.closed) {
      // Closed receipts are final, except that a close can be undone and a paused one can be resumed.
      if (e.t === "reopen") st.closed = null;
      else if (e.t === "resume" && st.closed.status === "paused") {
        // A close freezes the combined actual of all windows so far: it replaces the earlier segments.
        if (st.closed.actual) st.segments = [st.closed.actual];
        st.receipt = { ...st.receipt, sessionId: e.sessionId };
        st.windowStart = e.at;
        st.starts.push({ sessionId: e.sessionId, at: e.at });
        st.closed = null;
        st.extends = 0;
        st.windowTo = null;
      }
      continue;
    }
    if (e.t === "claim") {
      if (st.claimed) continue; // first claim wins
      const { t: _t, id: _id, at, windowFrom, baseline, ...ctx } = e;
      // The declaration's baseline is the issued one; the claim's only fills in when the declaration had none.
      st.receipt = { ...st.receipt, ...ctx, baseline: st.receipt.baseline ?? baseline, issuedAt: at };
      st.claimed = true;
      st.windowStart = windowFrom ?? at;
      st.starts.push({ sessionId: e.sessionId, at: st.windowStart });
    } else if (e.t === "extend") st.extends++;
    else if (e.t === "close") st.closed = { status: e.status, actual: e.actual, at: e.at };
  }
  for (const [id, st] of out) if (deleted.has(id) || (st.receipt.parent && deleted.has(st.receipt.parent))) out.delete(id);
  return out;
}

interface ChunkSpan { idx: number; start: number; end: number; kind: string | null }

const sessionChunks = (store: Store, sessionId: string) =>
  store.db.query<ChunkSpan, [string]>("SELECT idx, start, end, kind FROM chunks WHERE session_id = ? ORDER BY idx").all(sessionId);

/** Latest window start of any other receipt in `sessionId` at or before `at` (a new window must start after it). */
function priorStart(states: Iterable<ReceiptState>, sessionId: string, at: number, except?: ReceiptState): number {
  let m = -Infinity;
  for (const s of states) if (s !== except) for (const x of s.starts) if (x.sessionId === sessionId && x.at <= at && x.at > m) m = x.at;
  return m;
}

/** Issue-time context for a new receipt in `sessionId` at `at`: opener and current model. */
export function issueContext(store: Store, sessionId: string, at: number, states: Iterable<ReceiptState> = []): { opener: "first" | "later"; model: string | null } {
  const chunks = sessionChunks(store, sessionId);
  const current = [...chunks].reverse().find((c) => c.start <= at) ?? null;
  const firstTask = chunks.find((c) => c.kind !== null) ?? null;
  // A second task in the same stretch of work is "later" too: an earlier receipt in the session says so.
  const earlier = Number.isFinite(priorStart(states, sessionId, at));
  const opener = earlier || (firstTask && current && current.idx > firstTask.idx) ? "later" : "first";
  const model = store.db.query<{ model: string }, [string, number]>(
    "SELECT model FROM messages WHERE session_id = ? AND agent_id IS NULL AND ts <= ? ORDER BY ts DESC LIMIT 1").get(sessionId, at)?.model ?? null;
  return { opener, model };
}

/**
 * Where a window opened at `at` starts: the prompt (from a person or an agent) that started the current turn, if
 * it is in the current stretch of work and after `floor` (an earlier receipt's start, a paused window's end);
 * else `at`. The CLI call comes after the prompt, so starting at `at` would miss the prompt and the work before.
 */
export function taskStart(store: Store, cfg: Pick<Config, "idleCapMs">, sessionId: string, at: number, floor = -Infinity): number {
  const prompt = store.db.query<{ ts: number }, [string, number]>(
    "SELECT ts FROM records WHERE session_id = ? AND agent_id IS NULL AND kind = 'prompt' AND origin IN ('human', 'peer') AND ts <= ? ORDER BY ts DESC LIMIT 1").get(sessionId, at);
  if (!prompt || prompt.ts <= floor) return at;
  // Same stretch of work: no idle gap above the cap between the prompt and now.
  const chunk = store.db.query<{ start: number; end: number }, [string, number]>(
    "SELECT start, end FROM chunks WHERE session_id = ? AND start <= ? ORDER BY start DESC LIMIT 1").get(sessionId, prompt.ts);
  if (chunk && at - chunk.end > cfg.idleCapMs) return at;
  return prompt.ts;
}

/** Floor for a new window in `sessionId` at `at`: after other receipts' starts there and after this receipt's earlier windows. */
export function windowFloor(states: Iterable<ReceiptState>, sessionId: string, at: number, own?: ReceiptState): number {
  const prior = priorStart(states, sessionId, at, own);
  const segEnd = own ? Math.max(-Infinity, ...own.segments.map((a) => a.end), own.closed?.actual?.end ?? -Infinity) : -Infinity;
  return Math.max(prior, segEnd);
}

export function currentBaseline(store: Store, ruleVersion: string, clock: Clock): { lookup: (q: Pick<Unit, "kind" | "opener" | "model">) => BaselineRef | null; cutoff: number } {
  const { units } = loadUnits(store, { clock });
  const b = buildBaseline(units, { ruleVersion });
  return { lookup: (q) => lookup(b, q), cutoff: Number.isFinite(b.cutoff) ? b.cutoff : 0 };
}

/** Median measured duration per step for wait categories in this project (from the index), for sizing adjustments. */
export function measuredWaits(store: Store, sessionId: string): { category: string; median: number; n: number }[] {
  const proj = store.db.query<{ p: string | null }, [string]>("SELECT project_hash p FROM chunks WHERE session_id = ? AND project_hash IS NOT NULL ORDER BY start DESC LIMIT 1").get(sessionId)?.p;
  if (!proj) return [];
  const per = new Map<string, number[]>();
  for (const r of store.db.query<{ steps: string | null; step_time: string | null }, [string]>("SELECT steps, step_time FROM chunks WHERE project_hash = ?").all(proj)) {
    const n = JSON.parse(r.steps ?? "{}") as Record<string, number>, t = JSON.parse(r.step_time ?? "{}") as Record<string, number>;
    for (const c of ["test", "build", "deploy", "ci", "install"]) if (n[c] && t[c] !== undefined) {
      const xs = per.get(c) ?? [];
      for (let i = 0; i < n[c]!; i++) xs.push(t[c]! / n[c]!);
      per.set(c, xs);
    }
  }
  return [...per].map(([category, xs]) => ({ category, median: quantile(xs.sort((a, b) => a - b), 0.5), n: xs.length }));
}

export interface Provisional {
  state: ReceiptState;
  actual: Actual | null;
  /** The window has ended (idle gap, branch switch or next receipt); the receipt waits for an answer. */
  settled: boolean;
}

const windowsOf = (a: Actual): Window[] => a.windows ?? [{ sessionId: "", start: a.start, end: a.end }];

/** Sum of a receipt's windows: earlier (paused) segments plus the current one. The windows stay separate. */
export function combineActuals(parts: (Actual | null)[]): Actual | null {
  const xs = parts.filter((a): a is Actual => a !== null);
  if (xs.length <= 1) return xs[0] ?? null;
  const sum = (k: "wallEngaged" | "agentWork" | "externalWait" | "humanInLoop" | "unobserved" | "humanPrompts" | "turns") => xs.reduce((n, a) => n + a[k], 0);
  const opt = (k: "delegatedWait" | "peerWait" | "agentSummed") => xs.reduce((n, a) => n + (a[k] ?? 0), 0);
  const del = opt("delegatedWait"), peer = opt("peerWait"), summed = opt("agentSummed");
  return {
    start: Math.min(...xs.map((a) => a.start)), end: Math.max(...xs.map((a) => a.end)),
    wallEngaged: sum("wallEngaged"), agentWork: sum("agentWork"), externalWait: sum("externalWait"), humanInLoop: sum("humanInLoop"), unobserved: sum("unobserved"),
    ...(del > 0 ? { delegatedWait: del } : {}), ...(peer > 0 ? { peerWait: peer } : {}), ...(summed > 0 ? { agentSummed: summed } : {}),
    humanPrompts: sum("humanPrompts"), turns: sum("turns"),
    windows: xs.flatMap(windowsOf),
  };
}

/** Merge spans whose gaps are ≤ `cap`. */
function bridgeSpans(spans: [number, number][], cap: number): [number, number][] {
  const out: [number, number][] = [];
  for (const [s, e] of [...spans].sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && s - last[1] <= cap) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/**
 * Provisional actuals. The window runs from its start (the prompt that started the task, the claim's hand-off,
 * a resume) to the end of that chunk (plus one chunk per `extend`), or to the next unrelated receipt's start in
 * the same session, whichever comes first. While sub-tasks run, the gaps they cover don't end the window: it runs
 * on through later chunks. Only the sub-tasks' own windows count as delegated wait; the gaps between them
 * (hand-off latency) stay in the window as unobserved time. `context` holds every receipt.
 */
export function provisional(store: Store, cfg: Config, states: Iterable<ReceiptState>, now = Date.now(), context?: Iterable<ReceiptState>): Provisional[] {
  const targets = [...states];
  const all = context ? [...context] : targets;
  return targets.map((state) => {
    const r = state.receipt;
    if (!state.claimed) return { state, actual: null, settled: false };
    const start = state.windowStart;
    // Base chunk: the last one starting at or before the window start. It may end just before it (the transcript
    // lags the CLI call); it still counts while that gap is within the idle cap.
    const all_ = sessionChunks(store, r.sessionId);
    let base = all_.findLastIndex((c) => c.start <= start);
    if (base < 0 || all_[base]!.end < start - cfg.idleCapMs) base = all_.findIndex((c) => c.start > start);
    const chunks = base < 0 ? [] : all_.slice(base);
    const related = (o: ReceiptState) => o.receipt.parent === r.id || r.parent === o.receipt.id;
    let next = Infinity;
    for (const o of all) if (o !== state && !related(o)) for (const x of o.starts) if (x.sessionId === r.sessionId && x.at > start && x.at < next) next = x.at;
    // Sub-task windows as measured in their own sessions (frozen once closed): one span per window. A part this
    // session claimed for itself is its own work, already measured here: no delegated credit.
    const spans = all.filter((c) => c.receipt.parent === r.id && c.claimed && !isSelfClaimed(c, all)).flatMap((c): [number, number][] => {
      const a = c.closed ? c.closed.actual : provisional(store, cfg, [c], now, all)[0]!.actual;
      return a ? windowsOf(a).map((w): [number, number] => [w.start, w.end]) : [];
    });
    const bridged = bridgeSpans(spans, cfg.idleCapMs); // continuity only
    const childOpen = all.some((c) => c.receipt.parent === r.id && !c.closed);
    if (chunks.length === 0) return { state, actual: combineActuals(state.segments), settled: (Number.isFinite(next) || state.windowTo !== null) && !childOpen };
    // Last chunk in the window: manual merges, then any chunk reached across a gap covered by delegated work.
    const covered = (from: number, to: number) => bridged.some(([s, e]) => s <= from + cfg.idleCapMs && e >= to - cfg.idleCapMs);
    let li = Math.min(state.extends, chunks.length - 1);
    while (li + 1 < chunks.length && covered(chunks[li]!.end, chunks[li + 1]!.start)) li++;
    let end = chunks[li]!.end;
    // Sub-tasks still running (or finished) after this session's last activity extend the window to their end.
    for (const [s, e] of bridged) if (s <= end + cfg.idleCapMs && e > end) end = e;
    if (state.windowTo !== null) end = state.windowTo; // amended end overrides the chunk rule
    end = Math.min(end, next);
    const m = measureWindow(loadSession(store, r.sessionId), cfg, start, end, spans);
    const actual: Actual | null = m && {
      start, end,
      wallEngaged: m.wallEngaged, agentWork: m.agentWork, externalWait: m.externalWait, humanInLoop: m.humanInLoop, unobserved: m.unobserved,
      ...(m.delegatedWait > 0 ? { delegatedWait: m.delegatedWait } : {}),
      ...(m.peerWait > 0 ? { peerWait: m.peerWait } : {}),
      ...(m.agentSummed > 0 ? { agentSummed: m.agentSummed } : {}),
      humanPrompts: m.humanPrompts, turns: m.turns,
      windows: [{ sessionId: r.sessionId, start, end }],
    };
    const chunkOver = chunks.length > li + 1 || now - end > cfg.idleCapMs || (state.windowTo !== null && now > state.windowTo);
    return { state, actual: combineActuals([...state.segments, actual]), settled: !childOpen && (Number.isFinite(next) || chunkOver) };
  });
}

/** Measure a receipt's window as if it were open (for `amend` and parent refreshes on a closed receipt). */
export function remeasure(store: Store, cfg: Config, state: ReceiptState, context: Iterable<ReceiptState>, now = Date.now()): Actual | null {
  const open: ReceiptState = { ...state, closed: null };
  const ctx = [...context].map((s) => (s === state ? open : s));
  return provisional(store, cfg, [open], now, ctx)[0]!.actual;
}

/** All events for one receipt id, in log order (for `receipts --history`). */
export function readHistory(cfg: Pick<Config, "home">, id: string): ReceiptEvent[] {
  const path = receiptsPath(cfg);
  if (!existsSync(path)) return [];
  const out: ReceiptEvent[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    try { const e = JSON.parse(line) as ReceiptEvent; if (e.id === id || (e.t === "subtask" && e.parent === id)) out.push(e); } catch { /* skip */ }
  }
  return out;
}

export interface Suspect { id: string; problem: string; fix: string }

const SUSPECT_PRE_WORK_MS = 2 * 60_000;
// "Before the window" runs from the prompt that started the task (see taskStart) to the window start.

/**
 * Closed receipts whose measurement looks wrong, each with the correction to propose: substantial work in the
 * same stretch before the window started (the receipt was opened late), or a close within two minutes of a
 * resume that no later amend corrected.
 */
export function suspicious(store: Store, cfg: Config, states: Iterable<ReceiptState>): Suspect[] {
  const list = [...states];
  const out: Suspect[] = [];
  for (const s of list) {
    if (!s.closed || s.excluded || s.closed.status === "abandoned" || !s.claimed) continue;
    const id = s.receipt.id;
    const first = s.closed.actual ? windowsOf(s.closed.actual)[0] : undefined;
    const sessionId = first?.sessionId || s.receipt.sessionId;
    const start = first?.start ?? s.windowStart;
    const chunk = store.db.query<{ start: number; end: number }, [string, number]>(
      "SELECT start, end FROM chunks WHERE session_id = ? AND start <= ? ORDER BY start DESC LIMIT 1").get(sessionId, start);
    if (chunk && chunk.end >= start - cfg.idleCapMs) {
      // Only time after every earlier receipt's start and measured window in this session counts as "before".
      let boundary = priorStart(list, sessionId, start - 1, s);
      for (const o of list) if (o !== s && o.closed?.actual) for (const w of windowsOf(o.closed.actual))
        if ((w.sessionId === sessionId || w.sessionId === "") && w.end < start && w.end > boundary) boundary = w.end;
      // From the prompt that started the task: earlier talk in the stretch isn't this task's work.
      const from = Math.max(chunk.start, taskStart(store, cfg, sessionId, start, boundary));
      const m = from < start ? measureWindow(loadSession(store, sessionId), cfg, from, start - 1) : null;
      const pre = m ? clockValue("task_time", m) : 0;
      if (pre >= SUSPECT_PRE_WORK_MS) out.push({ id, problem: `${Math.round(pre / 60_000)} min of work in the same stretch before the window started`, fix: `wallpace amend ${id} --from <when the task started>` });
    }
    const hist = readHistory(cfg, id).filter((e) => e.id === id);
    const lastResume = hist.findLast((e) => e.t === "resume");
    const lastClose = hist.findLast((e) => e.t === "close");
    const amendedAfter = lastClose && hist.some((e) => e.t === "amend" && e.at > lastClose.at);
    if (lastResume && lastClose && lastClose.at > lastResume.at && lastClose.at - lastResume.at < 120_000 && !amendedAfter)
      out.push({ id, problem: "closed within 2 min of resuming (work likely done before the resume)", fix: `wallpace amend ${id} --from <when the work started>` });
  }
  return out;
}

/**
 * The final estimate from a basis plus adjustments, and the planning bound to quote with it (the baseline P80
 * moved by the same adjustments, never below the final). Without a baseline the basis is the unaided guess.
 */
export function composeFinal(r: Pick<Receipt, "baseline" | "unaidedGuess">, basis: "p50" | "p80", adjustments: Adjustment[]): { basis: FinalBasis; final: number; bound: number } {
  const delta = adjustments.reduce((n, a) => n + a.ms, 0);
  const b = r.baseline;
  const used: FinalBasis = b ? basis : "guess";
  const start = b ? (basis === "p80" ? b.p80 : b.p50) : r.unaidedGuess;
  const final = Math.max(60_000, Math.round(start + delta));
  return { basis: used, final, bound: Math.max(final, Math.round((b?.p80 ?? final) + delta)) };
}

/**
 * A team receipt's final from its planned critical path (sub-task estimates, `after` chains, serial slots) plus
 * adjustments; the bound is the same path over the sub-tasks' P80s. Null without sub-tasks.
 */
export function composePathFinal(parentId: string, states: Iterable<ReceiptState>, adjustments: Adjustment[]): { basis: FinalBasis; final: number; bound: number } | null {
  const all = [...states];
  if (!all.some((s) => s.receipt.parent === parentId)) return null;
  const delta = adjustments.reduce((n, a) => n + a.ms, 0);
  const path = criticalPath(parentId, all);
  const slow = criticalPath(parentId, all, (s) => Math.max(estimateOf(s), s.receipt.baseline?.p80 ?? 0));
  const final = Math.max(60_000, Math.round(path + delta));
  return { basis: "path", final, bound: Math.max(final, Math.round(slow + delta)) };
}

const isDone = (s: ReceiptState, clock?: Clock) =>
  !s.excluded && s.closed?.status === "done" && !!s.closed.actual && clockValue(clock ?? s.receipt.clock, s.closed.actual) > 0;
const actualOn = (s: ReceiptState, clock?: Clock) => clockValue(clock ?? s.receipt.clock, s.closed!.actual!);
const median = (xs: number[]) => quantile([...xs].sort((a, b) => a - b), 0.5);
/** A forecast that left the baseline P50 by judgement (typed finals were whole minutes, so within a minute counts as unmoved). */
const movedOff = (s: ReceiptState) => !!s.receipt.baseline && s.finalEstimate !== null && s.finalBasis !== "path" && Math.abs(s.finalEstimate - s.receipt.baseline.p50) >= 60_000;

export interface TrackRecord {
  n: number;
  /** Model the record is for, or null when it pools all models (too few receipts for this one). */
  model: string | null;
  /** Typical unaided guess ÷ actual (geometric median); > 1 means guesses run high. */
  guessFactor: number;
  /** Receipts whose final moved off the baseline P50, and how many of those ended further from the actual. */
  adjusted: number; worse: number;
}

const MIN_OWN_RECORD = 3;

/** How the agent's own estimates have fared on closed `done` receipts, for the model when it has enough. */
export function trackRecord(states: Iterable<ReceiptState>, model: string | null, clock?: Clock, before = Infinity): TrackRecord {
  const done = [...states].filter((s) => !s.receipt.parent && isDone(s, clock) && s.closed!.at < before);
  const own = done.filter((s) => s.receipt.model === model);
  const rows = own.length >= MIN_OWN_RECORD ? own : done;
  const logs = rows.map((s) => Math.log(s.receipt.unaidedGuess / actualOn(s, clock)));
  const moved = rows.filter(movedOff);
  const err = (est: number, s: ReceiptState) => Math.abs(Math.log(actualOn(s, clock) / est));
  return {
    n: rows.length, model: own.length >= MIN_OWN_RECORD ? model : null,
    guessFactor: rows.length ? Math.exp(median(logs)) : NaN,
    adjusted: moved.length, worse: moved.filter((s) => err(s.finalEstimate!, s) > err(s.receipt.baseline!.p50, s)).length,
  };
}

/** The guess divided by the agent's typical over-estimate so far; only with ≥ 3 earlier done receipts. */
export function calibrate(guess: number, t: TrackRecord): number | undefined {
  return t.n >= MIN_OWN_RECORD && Number.isFinite(t.guessFactor) && t.guessFactor > 0 ? Math.round(guess / t.guessFactor) : undefined;
}

export const MIN_CODE_N = 5;

/**
 * Per adjustment code: uses, and how the final compared with the plain baseline P50 on those receipts, plus the
 * measured external wait (what wait codes claim to add). Codes with fewer than MIN_CODE_N uses are counted only.
 */
export function scoreAdjustments(states: Iterable<ReceiptState>, clock?: Clock): { code: AdjustCode; n: number; final?: number; baseline?: number; claimed?: number; waited?: number }[] {
  const done = [...states].filter((s) => isDone(s, clock) && s.receipt.baseline && s.finalEstimate);
  return (Object.keys(ALL_ADJUSTMENTS) as AdjustCode[]).flatMap((code) => {
    const rows = done.filter((s) => s.adjustments.some((a) => a.code === code));
    if (rows.length === 0) return [];
    if (rows.length < MIN_CODE_N) return [{ code, n: rows.length }];
    const err = (est: number, s: ReceiptState) => Math.abs(Math.log(actualOn(s, clock) / est));
    return [{
      code, n: rows.length,
      final: median(rows.map((s) => err(s.finalEstimate!, s))), baseline: median(rows.map((s) => err(s.receipt.baseline!.p50, s))),
      claimed: median(rows.map((s) => s.adjustments.find((a) => a.code === code)!.ms)), waited: median(rows.map((s) => s.closed!.actual!.externalWait)),
    }];
  });
}

export interface Effort {
  elapsed: number; own: number; subtasks: number; total: number; parallelism: number; unmeasured: number;
  /** Part of `own` spent on sub-tasks this session claimed for itself (the rest is coordination). */
  selfWork: number;
}

/** A sub-task claimed in the session that holds its parent: the lead's own part, measured inside the parent too. */
export function isSelfClaimed(s: ReceiptState, all: Iterable<ReceiptState>): boolean {
  if (!s.claimed || !s.receipt.parent) return false;
  for (const p of all) if (p.receipt.id === s.receipt.parent) return p.claimed && p.receipt.sessionId === s.receipt.sessionId;
  return false;
}

/** Team roll-up of `parent` over its sub-tasks: self-claimed parts count once (inside the parent's own time). */
export function teamEffort(parent: Actual, kids: ReceiptState[], all: ReceiptState[], actualOf: (s: ReceiptState) => Actual | null, clock: Clock): Effort {
  const self = kids.filter((c) => isSelfClaimed(c, all));
  const others = kids.filter((c) => !self.includes(c));
  return rollUp(parent, others.map(actualOf), clock, deeperEffort(kids[0]?.receipt.parent ?? "", all, actualOf, clock), self.map(actualOf));
}

/**
 * Team roll-up on `clock`: the parent's elapsed time (its own window, delegated waits included), its own work
 * (elapsed minus delegated waits), and the sub-tasks' measured time. Parallelism = total effort / elapsed.
 * `unmeasured` counts sub-tasks without an actual (not claimed, or nothing measured): their effort is missing.
 */
export function rollUp(parent: Actual, children: (Actual | null)[], clock: Clock, deeper: { effort: number; unmeasured: number } = { effort: 0, unmeasured: 0 }, selfParts: (Actual | null)[] = []): Effort {
  const elapsed = clockValue(clock, parent);
  const own = ownTime(parent, clock);
  // Self-claimed parts ran in the parent's own session: their time is inside `own`, so it isn't added again.
  const selfWork = Math.min(own, selfParts.reduce((sum, a) => sum + (a ? ownTime(a, clock) : 0), 0));
  // A sub-task's effort is its own time: its waits on its own sub-tasks are not work; their effort comes in `deeper`.
  const subtasks = children.reduce((sum, a) => sum + (a ? ownTime(a, clock) : 0), 0) + deeper.effort;
  const total = own + subtasks;
  return { elapsed, own, subtasks, total, parallelism: elapsed > 0 ? total / elapsed : 0, unmeasured: children.filter((a) => !a).length + deeper.unmeasured, selfWork };
}

/**
 * Time a receipt's session worked on it: elapsed minus waits on its sub-tasks. For a receipt that delegated, the
 * unobserved gaps are hand-off latency (between a hand-off and the pick-up): part of elapsed, not of effort.
 */
export const ownTime = (a: Actual, clock: Clock) =>
  Math.max(0, clockValue(clock, a) - (a.delegatedWait ?? 0) - (a.delegatedWait ? a.unobserved : 0));

/** Effort of everything below the direct sub-tasks of `id` (their sub-tasks, recursively), for `rollUp`'s `deeper`. */
export function deeperEffort(id: string, all: ReceiptState[], actualOf: (s: ReceiptState) => Actual | null, clock: Clock): { effort: number; unmeasured: number } {
  let effort = 0, unmeasured = 0;
  const walk = (pid: string, level: number): void => {
    if (level > 8) return; // guard against malformed cycles
    for (const c of all.filter((x) => x.receipt.parent === pid)) {
      // A self-claimed part's time is already in its parent's own time.
      if (level >= 2 && !isSelfClaimed(c, all)) { const a = actualOf(c); if (a) effort += ownTime(a, clock); else unmeasured++; }
      walk(c.receipt.id, level + 1);
    }
  };
  walk(id, 1);
  return { effort, unmeasured };
}

/**
 * The team's critical path as planned: sub-tasks start when their `after` finishes (else at once) and run their
 * estimate, except the `serial` slot at the end, which waits for a shared one-at-a-time resource (a shared verify,
 * a deploy lock). Slots are served in the order parts become ready. Returns the last finish.
 */
export const estimateOf = (s: ReceiptState) => s.finalEstimate ?? s.receipt.baseline?.p50 ?? s.receipt.unaidedGuess;

export function criticalPath(parentId: string, states: Iterable<ReceiptState>, est: (s: ReceiptState) => number = estimateOf): number {
  const kids = [...states].filter((s) => s.receipt.parent === parentId);
  const ids = new Set(kids.map((s) => s.receipt.id));
  const finish = new Map<string, number>();
  const pending = new Set(kids);
  let free = 0, last = 0;
  while (pending.size > 0) {
    // Parts whose predecessor is known (finished, missing or unrelated); a cycle is broken by dropping its `after`.
    const startOf = (s: ReceiptState) => (s.after && ids.has(s.after) && s.after !== s.receipt.id ? finish.get(s.after) : 0);
    let ready = [...pending].filter((s) => startOf(s) !== undefined);
    if (ready.length === 0) ready = [...pending];
    const readyAt = (s: ReceiptState) => (startOf(s) ?? 0) + est(s) - Math.min(s.serial, est(s));
    const next = ready.reduce((a, b) => (readyAt(b) < readyAt(a) ? b : a));
    const at = readyAt(next);
    const end = next.serial > 0 ? (free = Math.max(free, at) + Math.min(next.serial, est(next))) : at;
    finish.set(next.receipt.id, end);
    last = Math.max(last, end);
    pending.delete(next);
  }
  return last;
}

export interface EstimatorStats { medAbsLog: number; bias: number }
export interface Pair { n: number; a: EstimatorStats; p50: EstimatorStats; p50Wins: number; ties: number }
export interface ScoreReport {
  n: number;
  guess: Pair; final: Pair; calibrated: Pair;
  /** Finals before computed finals (free-typed), and computed ones. */
  typedFinals: number; computedFinals: number;
  p80: { n: number; coverage: number; width: number };
  prompts: { n: number; medAbsErr: number; exact: number };
  status: { issued: number; open: number; paused: number; abandoned: number; done: number; excluded: Record<string, number> };
}

/**
 * Paired scoring over closed `done` receipts. Each estimator is compared with the baseline P50 on the receipts
 * where both exist: median |log(actual/estimate)|, median signed log(estimate/actual) (bias > 0 = too high), and
 * how often the P50 was closer. P80: coverage and median width (P80 ÷ actual). Prompts: absolute count error.
 * Each receipt is scored on its own clock unless `clock` overrides it (estimates stay as issued: a sensitivity view).
 */
export function scoreReceipts(states: Iterable<ReceiptState>, clock?: Clock): ScoreReport {
  const list = [...states];
  const done = list.filter((s) => isDone(s, clock));
  const stats = (rows: { est: number; act: number }[]): EstimatorStats => ({
    medAbsLog: rows.length ? median(rows.map((r) => Math.abs(Math.log(r.act / r.est)))) : NaN,
    bias: rows.length ? median(rows.map((r) => Math.log(r.est / r.act))) : NaN,
  });
  const pair = (estOf: (s: ReceiptState) => number | null | undefined): Pair => {
    const rows = done.flatMap((s) => {
      const e = estOf(s), p = s.receipt.baseline?.p50;
      return e && e > 0 && p ? [{ e, p, act: actualOn(s, clock) }] : [];
    });
    let wins = 0, ties = 0;
    for (const r of rows) {
      const de = Math.abs(Math.log(r.act / r.e)), dp = Math.abs(Math.log(r.act / r.p));
      if (Math.abs(de - dp) < 1e-9) ties++;
      else if (dp < de) wins++;
    }
    return { n: rows.length, a: stats(rows.map((r) => ({ est: r.e, act: r.act }))), p50: stats(rows.map((r) => ({ est: r.p, act: r.act }))), p50Wins: wins, ties };
  };
  const withBase = done.filter((s) => s.receipt.baseline);
  const promptRows = done.map((s) => Math.abs(s.receipt.predictedHumanPrompts - s.closed!.actual!.humanPrompts));
  const excluded: Record<string, number> = {};
  for (const s of list) if (s.excluded) excluded[s.excluded] = (excluded[s.excluded] ?? 0) + 1;
  return {
    n: done.length,
    guess: pair((s) => s.receipt.unaidedGuess),
    final: pair((s) => s.finalEstimate),
    calibrated: pair((s) => s.receipt.calibratedGuess),
    typedFinals: done.filter((s) => s.finalEstimate !== null && s.finalBasis === null).length,
    computedFinals: done.filter((s) => s.finalBasis !== null).length,
    p80: {
      n: withBase.length,
      coverage: withBase.length ? withBase.filter((s) => actualOn(s, clock) <= s.receipt.baseline!.p80).length / withBase.length : NaN,
      width: withBase.length ? median(withBase.map((s) => s.receipt.baseline!.p80 / actualOn(s, clock))) : NaN,
    },
    prompts: { n: promptRows.length, medAbsErr: promptRows.length ? median(promptRows) : NaN, exact: promptRows.filter((d) => d === 0).length },
    status: {
      issued: list.length, open: list.filter((s) => !s.closed).length, done: list.filter((s) => s.closed?.status === "done").length,
      paused: list.filter((s) => s.closed?.status === "paused").length, abandoned: list.filter((s) => s.closed?.status === "abandoned").length, excluded,
    },
  };
}
