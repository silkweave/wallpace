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
}

export interface Actual {
  start: number; end: number;
  wallEngaged: number; agentWork: number; externalWait: number; humanInLoop: number; unobserved: number;
  humanPrompts: number; turns: number;
}

export type CloseStatus = "done" | "paused" | "abandoned";

export type ReceiptEvent =
  | Receipt
  | { t: "final"; id: string; at: number; finalEstimate: number }
  | { t: "extend"; id: string; at: number }
  | { t: "close"; id: string; at: number; status: CloseStatus; actual: Actual | null };

export interface ReceiptState {
  receipt: Receipt;
  finalEstimate: number | null;
  /** Number of following chunks merged into this receipt's window. */
  extends: number;
  closed: { status: CloseStatus; actual: Actual | null; at: number } | null;
}

export const receiptsPath = (cfg: Pick<Config, "home">) => join(cfg.home, "receipts.jsonl");

export function newId(now = Date.now()): string {
  return `r-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function checkEvent(e: ReceiptEvent): void {
  if (!ID_RE.test(e.id)) throw new Error("receipt id not id-like");
  if (e.t !== "receipt") return;
  if (!ID_RE.test(e.sessionId)) throw new Error("session id not id-like");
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
    if (e.t === "receipt") { out.set(e.id, { receipt: e, finalEstimate: null, extends: 0, closed: null }); continue; }
    const st = out.get(e.id);
    if (!st || st.closed) continue; // events after close are ignored: closed receipts are final
    if (e.t === "final") st.finalEstimate = e.finalEstimate;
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

/**
 * Provisional actuals. The window runs from issue time to the end of the chunk it was issued in (plus one
 * chunk per `extend`), or to the next receipt in the same session, whichever comes first.
 */
export function provisional(store: Store, cfg: Config, states: Iterable<ReceiptState>, now = Date.now()): Provisional[] {
  const all = [...states];
  return all.map((state) => {
    const r = state.receipt;
    // Base chunk: the last one starting at or before issue time. It may end just before the issue time (the
    // transcript lags the CLI call); it still counts while that gap is within the idle cap.
    const all_ = sessionChunks(store, r.sessionId);
    let base = all_.findLastIndex((c) => c.start <= r.issuedAt);
    if (base < 0 || all_[base]!.end < r.issuedAt - cfg.idleCapMs) base = all_.findIndex((c) => c.start > r.issuedAt);
    const chunks = base < 0 ? [] : all_.slice(base);
    const next = all.filter((o) => o.receipt.sessionId === r.sessionId && o.receipt.issuedAt > r.issuedAt)
      .reduce((m, o) => Math.min(m, o.receipt.issuedAt), Infinity);
    const last = chunks[Math.min(state.extends, chunks.length - 1)];
    if (!last) return { state, actual: null, settled: Number.isFinite(next) };
    const end = Math.min(last.end, next);
    const m = measureWindow(loadSession(store, r.sessionId), cfg, r.issuedAt, end);
    const actual: Actual | null = m && {
      start: r.issuedAt, end,
      wallEngaged: m.wallEngaged, agentWork: m.agentWork, externalWait: m.externalWait, humanInLoop: m.humanInLoop, unobserved: m.unobserved,
      humanPrompts: m.humanPrompts, turns: m.turns,
    };
    const chunkOver = chunks.length > state.extends + 1 || now - last.end > cfg.idleCapMs;
    return { state, actual, settled: Number.isFinite(next) || chunkOver };
  });
}

export interface PairedScore { n: number; guess: number; baseline: number; final: number; baselineCover80: number; prompts: number }

/**
 * Paired scoring over closed `done` receipts: median |log(actual / estimate)| for the unaided guess, the
 * baseline P50 and the final estimate; P80 coverage of the baseline; median |log| of predicted human prompts.
 * Each receipt is scored on its own clock unless `clock` overrides it (the estimates stay as issued).
 */
export function scoreReceipts(states: Iterable<ReceiptState>, clock?: Clock): PairedScore {
  const act = (s: ReceiptState) => clockValue(clock ?? s.receipt.clock, s.closed!.actual!);
  const done = [...states].filter((s) => s.closed?.status === "done" && s.closed.actual && act(s) > 0);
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
