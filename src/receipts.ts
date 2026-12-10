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
 * later events (final estimate, extend, close) refer to it by id. The scope line is the one piece of
 * agent-written text wallpace stores, capped at SCOPE_MAX chars.
 */
export const SCOPE_MAX = 120;

export interface BaselineRef { p50: number; p80: number; n: number; key: string; path: string[] }

export interface Receipt {
  t: "receipt";
  v: 1;
  id: string;
  issuedAt: number;
  sessionId: string;
  scope: string;
  kind: Kind;
  kindSource: "explicit" | "rules";
  /** The agent's own pre-work size judgment. */
  size: Size;
  /** Whether the chunk the receipt was issued in is the session's first task chunk. */
  opener: "first" | "later";
  model: string | null;
  /** The clock the guess, baseline and final estimate are in. */
  clock: Clock;
  /** Locked before the baseline is shown. ms */
  unaidedGuess: number;
  predictedHumanPrompts: number;
  baseline: BaselineRef | null;
  ruleVersion: string;
  dataCutoff: number;
  /** Set on sub-tasks: the receipt this one was split from. */
  parent?: string;
}

export interface Actual {
  start: number; end: number;
  wallEngaged: number; agentWork: number; externalWait: number; humanInLoop: number; unobserved: number;
  /** Time waiting on open sub-tasks while this session had nothing of its own running (part of task time). */
  delegatedWait?: number;
  humanPrompts: number; turns: number;
}

/**
 * A sub-task, declared by the session that holds `parent`: scope and the declarer's guess. Another session
 * (another agent, harness or machine) claims it, which binds the window to that session from the claim on.
 */
export interface SubtaskDecl {
  t: "subtask"; v: 1; id: string; parent: string; at: number;
  scope: string; kind: Kind | "unclassified"; kindSource: "explicit" | "rules"; size: Size; clock: Clock;
  unaidedGuess: number; predictedHumanPrompts: number;
}

export interface Claim {
  t: "claim"; id: string; at: number; sessionId: string; opener: "first" | "later"; model: string | null;
  baseline: BaselineRef | null; ruleVersion: string; dataCutoff: number;
}

export type CloseStatus = "done" | "paused" | "abandoned";

/**
 * The only ways to move a final estimate off the baseline: fixed codes for concrete, checkable reasons, each with
 * the direction it may move the estimate (+1 adds time, -1 removes it). The final is computed, never typed.
 */
export const ADJUSTMENTS = {
  build: 1, ci: 1, deploy: 1, "test-suite": 1, external: 1, browser: 1, migration: 1, "multi-part": 1,
  "small-change": -1, "known-fix": -1, mechanical: -1, "partly-done": -1,
} as const;
export type AdjustCode = keyof typeof ADJUSTMENTS;
export interface Adjustment { code: AdjustCode; ms: number }
/** What the final starts from: the baseline P50 (default), its P80 (named risk), or the guess when there is no baseline. */
export type FinalBasis = "p50" | "p80" | "guess";

/** Why a receipt is left out of scoring. Fixed codes only: no free text is stored. */
export const EXCLUDE_REASONS = ["scope-changed", "mismeasured", "test", "duplicate"] as const;
export type ExcludeReason = (typeof EXCLUDE_REASONS)[number];

export type ReceiptEvent =
  | Receipt
  | SubtaskDecl
  | Claim
  /** `basis` and `adjustments` are absent on early, free-typed finals. */
  | { t: "final"; id: string; at: number; finalEstimate: number; basis?: FinalBasis; adjustments?: Adjustment[] }
  | { t: "extend"; id: string; at: number }
  | { t: "close"; id: string; at: number; status: CloseStatus; actual: Actual | null }
  /** Reopen a paused receipt with a new window in `sessionId` (any session, e.g. the next one). */
  | { t: "resume"; id: string; at: number; sessionId: string }
  /**
   * Corrections. Windows and status are correctable; estimates and measured clocks are not (an amended window
   * is measured again from the transcript). `reopen` undoes a close of any status. `amend` moves the current
   * window's start and/or end; on a closed receipt it carries the actual re-measured over the new window.
   */
  | { t: "reopen"; id: string; at: number }
  | { t: "amend"; id: string; at: number; from?: number; to?: number; actual?: Actual | null }
  | { t: "exclude"; id: string; at: number; reason: ExcludeReason }
  | { t: "include"; id: string; at: number };

export interface ReceiptState {
  /** For an unclaimed sub-task, `sessionId` is "" and `issuedAt` is the declaration time. */
  receipt: Receipt;
  /** False for a declared sub-task nobody has claimed yet. */
  claimed: boolean;
  finalEstimate: number | null;
  /** How the final was composed; empty for early free-typed finals. */
  adjustments: Adjustment[];
  /** Number of following chunks merged into this receipt's window. */
  extends: number;
  closed: { status: CloseStatus; actual: Actual | null; at: number } | null;
  /** Earlier windows combined, frozen when the receipt was paused before a `resume`. */
  segments: Actual[];
  /** End of the current window set by `amend --to` (otherwise it follows the chunks). */
  windowTo: number | null;
  /** Left out of scoring, with the reason code. */
  excluded: ExcludeReason | null;
}

export const receiptsPath = (cfg: Pick<Config, "home">) => join(cfg.home, "receipts.jsonl");

export function newId(now = Date.now()): string {
  return `r-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function checkEvent(e: ReceiptEvent): void {
  if (!ID_RE.test(e.id)) throw new Error("receipt id not id-like");
  if ((e.t === "claim" || e.t === "resume") && !ID_RE.test(e.sessionId)) throw new Error("session id not id-like");
  if (e.t === "subtask" && !ID_RE.test(e.parent)) throw new Error("parent id not id-like");
  if (e.t === "exclude" && !(EXCLUDE_REASONS as readonly string[]).includes(e.reason)) throw new Error(`reason must be one of ${EXCLUDE_REASONS.join(", ")}`);
  if (e.t === "final") {
    if (!(e.finalEstimate > 0)) throw new Error("final estimate must be > 0");
    if (e.basis !== undefined && !["p50", "p80", "guess"].includes(e.basis)) throw new Error("unknown final basis");
    for (const a of e.adjustments ?? []) {
      const dir = (ADJUSTMENTS as Record<string, number>)[a.code];
      if (dir === undefined) throw new Error(`unknown adjustment ${a.code}`);
      if (!Number.isFinite(a.ms) || Math.sign(a.ms) !== dir) throw new Error(`adjustment ${a.code} must be ${dir > 0 ? "+" : "-"}minutes`);
    }
  }
  if (e.t === "amend") {
    if (e.from === undefined && e.to === undefined) throw new Error("amend needs from and/or to");
    if ([e.from, e.to].some((x) => x !== undefined && !Number.isFinite(x))) throw new Error("amend times must be numbers");
    if (e.from !== undefined && e.to !== undefined && e.from >= e.to) throw new Error("amend: from must be before to");
  }
  if (e.t !== "receipt" && e.t !== "subtask") return;
  if (e.t === "receipt" && !ID_RE.test(e.sessionId)) throw new Error("session id not id-like");
  if (e.scope.length === 0 || e.scope.length > SCOPE_MAX || /[\r\n]/.test(e.scope)) throw new Error(`scope must be one line of 1-${SCOPE_MAX} chars`);
  if (![...KINDS, "unclassified"].includes(e.kind)) throw new Error("unknown kind");
  if (!(SIZES as readonly string[]).includes(e.size)) throw new Error("size must be S, M or L");
  if (!(CLOCKS as readonly string[]).includes(e.clock)) throw new Error("unknown clock");
  if (!(e.unaidedGuess > 0)) throw new Error("unaided guess must be > 0");
  if (!(Number.isInteger(e.predictedHumanPrompts) && e.predictedHumanPrompts >= 1)) throw new Error("predicted human prompts must be an integer ≥ 1");
}

export function appendEvent(cfg: Pick<Config, "home">, e: ReceiptEvent): void {
  checkEvent(e);
  appendFileSync(receiptsPath(cfg), JSON.stringify(e) + "\n");
}

export function readReceipts(cfg: Pick<Config, "home">): Map<string, ReceiptState> {
  const out = new Map<string, ReceiptState>();
  const path = receiptsPath(cfg);
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    let e: ReceiptEvent;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.t === "receipt") { out.set(e.id, { receipt: e, claimed: true, finalEstimate: null, adjustments: [], extends: 0, closed: null, segments: [], windowTo: null, excluded: null }); continue; }
    if (e.t === "subtask") {
      const { t: _t, at, ...rest } = e;
      const receipt: Receipt = { ...rest, t: "receipt", issuedAt: at, sessionId: "", opener: "first", model: null, baseline: null, ruleVersion: "", dataCutoff: 0 };
      out.set(e.id, { receipt, claimed: false, finalEstimate: null, adjustments: [], extends: 0, closed: null, segments: [], windowTo: null, excluded: null });
      continue;
    }
    const st = out.get(e.id);
    if (!st) continue;
    // Corrections apply whether the receipt is open or closed.
    if (e.t === "exclude") { st.excluded = e.reason; continue; }
    if (e.t === "include") { st.excluded = null; continue; }
    if (e.t === "final") {
    if (!(e.finalEstimate > 0)) throw new Error("final estimate must be > 0");
    if (e.basis !== undefined && !["p50", "p80", "guess"].includes(e.basis)) throw new Error("unknown final basis");
    for (const a of e.adjustments ?? []) {
      const dir = (ADJUSTMENTS as Record<string, number>)[a.code];
      if (dir === undefined) throw new Error(`unknown adjustment ${a.code}`);
      if (!Number.isFinite(a.ms) || Math.sign(a.ms) !== dir) throw new Error(`adjustment ${a.code} must be ${dir > 0 ? "+" : "-"}minutes`);
    }
  }
  if (e.t === "amend") {
      if (!st.claimed) continue;
      if (e.from !== undefined) st.receipt = { ...st.receipt, issuedAt: e.from };
      if (e.to !== undefined) st.windowTo = e.to;
      if (st.closed && e.actual !== undefined) st.closed = { ...st.closed, actual: e.actual };
      continue;
    }
    if (st.closed) {
      // Closed receipts are final, except that a close can be undone and a paused one can be resumed.
      if (e.t === "reopen") st.closed = null;
      else if (e.t === "resume" && st.closed.status === "paused") {
        // A close freezes the combined actual of all windows so far: it replaces the earlier segments.
        if (st.closed.actual) st.segments = [st.closed.actual];
        st.receipt = { ...st.receipt, sessionId: e.sessionId, issuedAt: e.at };
        st.closed = null;
        st.extends = 0;
        st.windowTo = null;
      }
      continue;
    }
    if (e.t === "claim") {
      if (st.claimed) continue; // first claim wins
      const { t: _t, id: _id, at, ...ctx } = e;
      st.receipt = { ...st.receipt, ...ctx, issuedAt: at };
      st.claimed = true;
    } else if (e.t === "final") { st.finalEstimate = e.finalEstimate; st.adjustments = e.adjustments ?? []; }
    else if (e.t === "extend") st.extends++;
    else if (e.t === "close") st.closed = { status: e.status, actual: e.actual, at: e.at };
  }
  return out;
}

interface ChunkSpan { idx: number; start: number; end: number; kind: string | null }

const sessionChunks = (store: Store, sessionId: string) =>
  store.db.query<ChunkSpan, [string]>("SELECT idx, start, end, kind FROM chunks WHERE session_id = ? ORDER BY idx").all(sessionId);

/** Issue-time context for a new receipt in `sessionId` at `at`: opener and current model. */
export function issueContext(store: Store, sessionId: string, at: number): { opener: "first" | "later"; model: string | null } {
  const chunks = sessionChunks(store, sessionId);
  const current = [...chunks].reverse().find((c) => c.start <= at) ?? null;
  const firstTask = chunks.find((c) => c.kind !== null) ?? null;
  const opener = !firstTask || !current || current.idx <= firstTask.idx ? "first" : "later";
  const model = store.db.query<{ model: string }, [string, number]>(
    "SELECT model FROM messages WHERE session_id = ? AND agent_id IS NULL AND ts <= ? ORDER BY ts DESC LIMIT 1").get(sessionId, at)?.model ?? null;
  return { opener, model };
}

export function currentBaseline(store: Store, ruleVersion: string, clock: Clock): { lookup: (q: Pick<Unit, "kind" | "opener" | "model">) => BaselineRef | null; cutoff: number } {
  const { units } = loadUnits(store, { clock });
  const b = buildBaseline(units, { ruleVersion });
  return { lookup: (q) => lookup(b, q), cutoff: Number.isFinite(b.cutoff) ? b.cutoff : 0 };
}

export interface Provisional {
  state: ReceiptState;
  actual: Actual | null;
  /** The window has ended (idle gap, branch switch or next receipt); the receipt waits for an answer. */
  settled: boolean;
}

/** Sum of a receipt's windows: earlier (paused) segments plus the current one. */
export function combineActuals(parts: (Actual | null)[]): Actual | null {
  const xs = parts.filter((a): a is Actual => a !== null);
  if (xs.length <= 1) return xs[0] ?? null;
  const sum = (k: "wallEngaged" | "agentWork" | "externalWait" | "humanInLoop" | "unobserved" | "humanPrompts" | "turns") => xs.reduce((n, a) => n + a[k], 0);
  const del = xs.reduce((n, a) => n + (a.delegatedWait ?? 0), 0);
  return {
    start: Math.min(...xs.map((a) => a.start)), end: Math.max(...xs.map((a) => a.end)),
    wallEngaged: sum("wallEngaged"), agentWork: sum("agentWork"), externalWait: sum("externalWait"), humanInLoop: sum("humanInLoop"), unobserved: sum("unobserved"),
    ...(del > 0 ? { delegatedWait: del } : {}),
    humanPrompts: sum("humanPrompts"), turns: sum("turns"),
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
 * Provisional actuals. The window runs from issue time (claim time for a sub-task) to the end of the chunk it
 * was issued in (plus one chunk per `extend`), or to the next unrelated receipt in the same session, whichever
 * comes first. While sub-tasks are open, the gaps they cover don't end the window: it runs on through later
 * chunks and the waiting counts as `delegatedWait`. `context` holds every receipt (for parents and children).
 */
export function provisional(store: Store, cfg: Config, states: Iterable<ReceiptState>, now = Date.now(), context?: Iterable<ReceiptState>): Provisional[] {
  const targets = [...states];
  const all = context ? [...context] : targets;
  return targets.map((state) => {
    const r = state.receipt;
    if (!state.claimed) return { state, actual: null, settled: false };
    // Base chunk: the last one starting at or before issue time. It may end just before the issue time (the
    // transcript lags the CLI call); it still counts while that gap is within the idle cap.
    const all_ = sessionChunks(store, r.sessionId);
    let base = all_.findLastIndex((c) => c.start <= r.issuedAt);
    if (base < 0 || all_[base]!.end < r.issuedAt - cfg.idleCapMs) base = all_.findIndex((c) => c.start > r.issuedAt);
    const chunks = base < 0 ? [] : all_.slice(base);
    const related = (o: ReceiptState) => o.receipt.parent === r.id || r.parent === o.receipt.id;
    const next = all.filter((o) => o !== state && o.claimed && o.receipt.sessionId === r.sessionId && o.receipt.issuedAt > r.issuedAt && !related(o))
      .reduce((m, o) => Math.min(m, o.receipt.issuedAt), Infinity);
    // Sub-task windows as measured in their own sessions (frozen once closed): idle workers don't count.
    const spans = all.filter((c) => c.receipt.parent === r.id && c.claimed).flatMap((c): [number, number][] => {
      const a = c.closed ? c.closed.actual : provisional(store, cfg, [c], now, all)[0]!.actual;
      return a ? [[a.start, a.end]] : [];
    });
    const delegated = bridgeSpans(spans, cfg.idleCapMs);
    const childOpen = all.some((c) => c.receipt.parent === r.id && !c.closed);
    if (chunks.length === 0) return { state, actual: combineActuals(state.segments), settled: (Number.isFinite(next) || state.windowTo !== null) && !childOpen };
    // Last chunk in the window: manual merges, then any chunk reached across a gap covered by delegated work.
    const covered = (from: number, to: number) => delegated.some(([s, e]) => s <= from + cfg.idleCapMs && e >= to - cfg.idleCapMs);
    let li = Math.min(state.extends, chunks.length - 1);
    while (li + 1 < chunks.length && covered(chunks[li]!.end, chunks[li + 1]!.start)) li++;
    let end = chunks[li]!.end;
    // Sub-tasks still running (or finished) after this session's last activity extend the window to their end.
    for (const [s, e] of delegated) if (s <= end + cfg.idleCapMs && e > end) end = e;
    if (state.windowTo !== null) end = state.windowTo; // amended end overrides the chunk rule
    end = Math.min(end, next);
    const m = measureWindow(loadSession(store, r.sessionId), cfg, r.issuedAt, end, delegated);
    const actual: Actual | null = m && {
      start: r.issuedAt, end,
      wallEngaged: m.wallEngaged, agentWork: m.agentWork, externalWait: m.externalWait, humanInLoop: m.humanInLoop, unobserved: m.unobserved,
      ...(m.delegatedWait > 0 ? { delegatedWait: m.delegatedWait } : {}),
      humanPrompts: m.humanPrompts, turns: m.turns,
    };
    const chunkOver = chunks.length > li + 1 || now - end > cfg.idleCapMs || (state.windowTo !== null && now > state.windowTo);
    return { state, actual: combineActuals([...state.segments, actual]), settled: !childOpen && (Number.isFinite(next) || chunkOver) };
  });
}

/** Measure a receipt's window as if it were open (for `amend` on a closed receipt). */
export function remeasure(store: Store, cfg: Config, state: ReceiptState, context: Iterable<ReceiptState>, now = Date.now()): Actual | null {
  return provisional(store, cfg, [{ ...state, closed: null }], now, context)[0]!.actual;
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

/**
 * Closed receipts whose measurement looks wrong: a near-zero actual, or a close within two minutes of a resume
 * (the work was likely done before resuming). Each comes with the correction to propose.
 */
export function suspicious(cfg: Pick<Config, "home">, states: Iterable<ReceiptState>): Suspect[] {
  const out: Suspect[] = [];
  for (const s of states) {
    if (!s.closed || s.excluded || s.closed.status === "abandoned") continue;
    const id = s.receipt.id;
    const a = s.closed.actual;
    const v = a ? clockValue(s.receipt.clock, a) : 0;
    if (s.claimed && v < 60_000) out.push({ id, problem: `measured ${Math.round(v / 1000)} s`, fix: `wallpace amend ${id} --from <start>, or wallpace exclude ${id} --reason mismeasured` });
    const hist = readHistory(cfg, id);
    const lastResume = hist.findLast((e) => e.t === "resume");
    const lastClose = hist.findLast((e) => e.t === "close");
    if (lastResume && lastClose && lastClose.at > lastResume.at && lastClose.at - lastResume.at < 120_000)
      out.push({ id, problem: "closed within 2 min of resuming (work likely done before the resume)", fix: `wallpace amend ${id} --from <when the work started>` });
  }
  return out;
}

/**
 * The final estimate from a basis plus adjustments, and the worst case to quote with it (the baseline P80 moved
 * by the same adjustments, never below the final). Without a baseline the basis is the unaided guess.
 */
export function composeFinal(r: Pick<Receipt, "baseline" | "unaidedGuess">, basis: "p50" | "p80", adjustments: Adjustment[]): { basis: FinalBasis; final: number; worst: number } {
  const delta = adjustments.reduce((n, a) => n + a.ms, 0);
  const b = r.baseline;
  const used: FinalBasis = b ? basis : "guess";
  const start = b ? (basis === "p80" ? b.p80 : b.p50) : r.unaidedGuess;
  const final = Math.max(60_000, Math.round(start + delta));
  return { basis: used, final, worst: Math.max(final, Math.round((b?.p80 ?? final) + delta)) };
}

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

/** How the agent's own estimates have fared on closed `done` receipts (own clock), for the model when it has enough. */
export function trackRecord(states: Iterable<ReceiptState>, model: string | null): TrackRecord {
  const done = [...states].filter((s) => !s.excluded && !s.receipt.parent && s.closed?.status === "done" && s.closed.actual && clockValue(s.receipt.clock, s.closed.actual) > 0);
  const own = done.filter((s) => s.receipt.model === model);
  const rows = own.length >= MIN_OWN_RECORD ? own : done;
  const act = (s: ReceiptState) => clockValue(s.receipt.clock, s.closed!.actual!);
  const logs = rows.map((s) => Math.log(s.receipt.unaidedGuess / act(s))).sort((a, b) => a - b);
  const moved = rows.filter((s) => s.receipt.baseline && s.finalEstimate && s.finalEstimate !== s.receipt.baseline.p50);
  const err = (est: number, s: ReceiptState) => Math.abs(Math.log(act(s) / est));
  return {
    n: rows.length, model: own.length >= MIN_OWN_RECORD ? model : null,
    guessFactor: rows.length ? Math.exp(quantile(logs, 0.5)) : NaN,
    adjusted: moved.length, worse: moved.filter((s) => err(s.finalEstimate!, s) > err(s.receipt.baseline!.p50, s)).length,
  };
}

/** Per adjustment code: how often it was used and how the final compared with the plain baseline P50 on those receipts. */
export function scoreAdjustments(states: Iterable<ReceiptState>): { code: AdjustCode; n: number; final: number; baseline: number }[] {
  const done = [...states].filter((s) => !s.excluded && s.closed?.status === "done" && s.closed.actual && s.receipt.baseline && s.finalEstimate && clockValue(s.receipt.clock, s.closed.actual) > 0);
  const med = (xs: number[]) => quantile(xs.sort((a, b) => a - b), 0.5);
  return (Object.keys(ADJUSTMENTS) as AdjustCode[]).flatMap((code) => {
    const rows = done.filter((s) => s.adjustments.some((a) => a.code === code));
    if (rows.length === 0) return [];
    const err = (est: number, s: ReceiptState) => Math.abs(Math.log(clockValue(s.receipt.clock, s.closed!.actual!) / est));
    return [{ code, n: rows.length, final: med(rows.map((s) => err(s.finalEstimate!, s))), baseline: med(rows.map((s) => err(s.receipt.baseline!.p50, s))) }];
  });
}

export interface Effort { elapsed: number; own: number; subtasks: number; total: number; parallelism: number }

/**
 * Team roll-up on `clock`: the parent's elapsed time (its own window, delegated waits included), its own work
 * (elapsed minus delegated waits), and the sub-tasks' measured time. Parallelism = total effort / elapsed.
 */
export function rollUp(parent: Actual, children: (Actual | null)[], clock: Clock): Effort {
  const elapsed = clockValue(clock, parent);
  const own = Math.max(0, elapsed - (parent.delegatedWait ?? 0));
  const subtasks = children.reduce((sum, a) => sum + (a ? clockValue(clock, a) : 0), 0);
  const total = own + subtasks;
  return { elapsed, own, subtasks, total, parallelism: elapsed > 0 ? total / elapsed : 0 };
}

export interface PairedScore { n: number; guess: number; baseline: number; final: number; baselineCover80: number; prompts: number }

/**
 * Paired scoring over closed `done` receipts: median |log(actual / estimate)| for the unaided guess, the
 * baseline P50 and the final estimate; P80 coverage of the baseline; median |log| of predicted human prompts.
 * Each receipt is scored on its own clock unless `clock` overrides it (the estimates stay as issued).
 */
export function scoreReceipts(states: Iterable<ReceiptState>, clock?: Clock): PairedScore {
  const act = (s: ReceiptState) => clockValue(clock ?? s.receipt.clock, s.closed!.actual!);
  const done = [...states].filter((s) => !s.excluded && s.closed?.status === "done" && s.closed.actual && act(s) > 0);
  const med = (xs: number[]) => quantile(xs.sort((a, b) => a - b), 0.5);
  const err = (est: number | null | undefined, act: number) => (est && est > 0 ? Math.abs(Math.log(act / est)) : NaN);
  const rows = done.map((s) => ({ s, a: s.closed!.actual!, t: act(s) }));
  const finite = (xs: number[]) => xs.filter(Number.isFinite);
  return {
    n: rows.length,
    guess: med(finite(rows.map(({ s, t }) => err(s.receipt.unaidedGuess, t)))),
    baseline: med(finite(rows.map(({ s, t }) => err(s.receipt.baseline?.p50, t)))),
    final: med(finite(rows.map(({ s, t }) => err(s.finalEstimate, t)))),
    baselineCover80: (() => {
      const xs = rows.filter(({ s }) => s.receipt.baseline);
      return xs.length ? xs.filter(({ s, t }) => t <= s.receipt.baseline!.p80).length / xs.length : NaN;
    })(),
    prompts: med(finite(rows.map(({ s, a }) => err(s.receipt.predictedHumanPrompts, Math.max(1, a.humanPrompts))))),
  };
}
