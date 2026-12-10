import type { Category, Config } from "../config.ts";
import type { Kind, Size } from "../rules/engine.ts";
import type { MessageFact, RecordFact, StepEndFact, StepFact } from "../transcript/facts.ts";
import { bridge, intersect, type Interval, type IntervalSet, normalize, subtract, total, union } from "../util/intervals.ts";

export interface SessionData {
  sessionId: string;
  records: RecordFact[];
  steps: StepFact[];
  stepEnds: StepEndFact[];
  messages: MessageFact[];
}

export interface TokenTotals { input: number; output: number; cacheRead: number; cacheCreate: number }

export interface Chunk {
  sessionId: string;
  index: number;
  start: number;
  end: number;
  projectHash: string | null;
  branchHash: string | null;
  /** First → last event, idle gaps excluded. Chunks are contiguous by construction, so this equals end - start. */
  wallEngaged: number;
  agentWork: number;
  externalWait: number;
  humanInLoop: number;
  /** Gaps ending in a peer prompt (another agent's message): this session waited on someone else, not on the user. */
  peerWait: number;
  unobserved: number;
  /** Sum of every agent's active time (main + sub-agents) without overlap removal. */
  agentSummed: number;
  /** agentSummed / union of agent activity (≥ 1 when sub-agents overlap). */
  parallelism: number;
  turns: number;
  humanPrompts: number;
  subagents: number;
  steps: Partial<Record<Category, number>>;
  stepTime: Partial<Record<Category, number>>;
  tokens: Record<string, TokenTotals>;
  /**
   * Issue-time forecast key: label of the chunk's first labelled prompt (human or peer; harness commands
   * are unlabelled) and the model of the chunk's first main-stream message. Null when no prompt carries a task.
   */
  kind: Kind | null;
  size: Size | null;
  features: string[] | null;
  model: string | null;
  /** Filled in globally after all sessions are chunked. */
  concurrentSessions: number;
  concurrencyAvg: number;
}

export interface ResolvedStep {
  step: StepFact;
  start: number;
  end: number;
  approval: boolean;
  /** Launched in the background (by input flag or because the result only acknowledged the launch). */
  background: boolean;
  /** No end was ever recorded (crash, kill, missing Stop). */
  open: boolean;
}

/** Pair each tool_use with its end: the notification for background launches, else the tool_result. */
export function resolveSteps(data: SessionData): ResolvedStep[] {
  const results = new Map<string, StepEndFact>();
  const notifies = new Map<string, StepEndFact>();
  for (const e of data.stepEnds) {
    const map = e.kind === "notify" ? notifies : results;
    const prev = map.get(e.toolUseId);
    if (!prev || e.ts < prev.ts) map.set(e.toolUseId, e);
  }
  return data.steps.map((step) => {
    const result = results.get(step.toolUseId);
    const notify = notifies.get(step.toolUseId);
    const isBackground = step.background || result?.async === true;
    const endFact = isBackground ? (notify ?? result) : (result ?? notify);
    const end = endFact ? Math.max(step.ts, endFact.ts) : step.ts;
    return { step, start: step.ts, end, approval: result?.approval === true, background: isBackground, open: !endFact };
  });
}

interface Turn { start: number; end: number; origin: RecordFact["origin"] }

/** Main-stream turns: a prompt and every main record up to the next prompt. */
function mainTurns(main: RecordFact[]): Turn[] {
  const turns: Turn[] = [];
  for (const r of main) {
    const cur = turns[turns.length - 1];
    if (r.kind === "prompt" || !cur) turns.push({ start: r.ts, end: r.ts, origin: r.kind === "prompt" ? r.origin : null });
    else cur.end = Math.max(cur.end, r.ts);
  }
  return turns;
}

/** Merge intervals of a normalized set whose gaps are ≤ `cap`. */
function mergeWithin(set: IntervalSet, cap: number): IntervalSet {
  const out: [number, number][] = [];
  for (const [s, e] of set) {
    const last = out.at(-1);
    if (last && s - last[1] <= cap) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

const add = <K extends string>(o: Partial<Record<K, number>>, k: K, v: number) => { o[k] = (o[k] ?? 0) + v; };

export type ClockConfig = Pick<Config, "idleCapMs" | "waitCategories">;

export function chunkSession(data: SessionData, cfg: ClockConfig): Chunk[] {
  const a = analyzeSession(data, cfg);
  if (!a) return [];
  // Each timestamp belongs to the last window starting at or before it (stragglers in idle gaps attach backwards).
  const windowOf = (ts: number): number => {
    let lo = 0, hi = a.windows.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (a.windows[mid]![0] <= ts) lo = mid; else hi = mid - 1; }
    return lo;
  };
  return a.windows.map(([s, e], index) => ({ ...a.measure(s, e, (ts) => windowOf(ts) === index), index }));
}

/** Window clocks: a chunk's clocks plus time spent waiting on delegated work. */
export type WindowClocks = Chunk & {
  /** Time inside `delegated` spans with no agent work or external wait of this session's own (counted as engaged). */
  delegatedWait: number;
};

/**
 * Clocks for an arbitrary window [s, e] of one session (e.g. a receipt), counting only engaged time inside it.
 * Events are attributed by timestamp within [s, e]. `delegated` spans (work handed to other sessions) count as
 * engaged even where this session is idle. Returns null for a session without records.
 */
export function measureWindow(data: SessionData, cfg: ClockConfig, s: number, e: number, delegated: Interval[] = []): WindowClocks | null {
  const a = analyzeSession(data, cfg);
  return a ? a.measure(s, e, (ts) => ts >= s && ts <= e, normalize(delegated)) : null;
}

interface Analysis {
  /** Chunk windows: contiguous engaged spans split at branch changes, plus lone prompts. */
  windows: Interval[];
  measure(s: number, e: number, inWindow: (ts: number) => boolean, delegated?: IntervalSet): WindowClocks;
}

function analyzeSession(data: SessionData, cfg: ClockConfig): Analysis | null {
  const cap = cfg.idleCapMs;
  const records = [...data.records].sort((a, b) => a.ts - b.ts);
  if (records.length === 0) return null;
  const main = records.filter((r) => r.agentId === null);
  const byAgent = new Map<string, number[]>();
  for (const r of records) if (r.agentId !== null) byAgent.set(r.agentId, [...(byAgent.get(r.agentId) ?? []), r.ts]);

  const steps = resolveSteps(data);
  const isWait = (s: ResolvedStep) => cfg.waitCategories.has(s.step.category) && !s.approval;
  const isHuman = (s: ResolvedStep) => s.step.category === "ask_user" || s.approval;
  // A long non-wait step (an unanswered question, an approval left overnight) is idle time, not engagement.
  const counted = steps.filter((s) => isWait(s) || s.end - s.start <= cap);
  const waitSet = normalize(counted.filter(isWait).map((s): Interval => [s.start, s.end]));
  const humanStepSet = normalize(counted.filter(isHuman).map((s): Interval => [s.start, s.end]));

  const subActive = new Map<string, IntervalSet>();
  for (const [agentId, ts] of byAgent) subActive.set(agentId, bridge(ts, cap));
  const turns = mainTurns(main);
  const mainActive = subtract(normalize(turns.map((t): Interval => [t.start, t.end])), humanStepSet);
  // While a foreground Agent call runs, main is blocked: its own work excludes that span (for agentSummed only;
  // the union keeps it, so time is not lost when an old sub-agent transcript is missing).
  const foregroundAgent = normalize(steps.filter((s) => s.step.category === "agent" && !s.background).map((s): Interval => [s.start, s.end]));
  const mainOwn = subtract(mainActive, foregroundAgent);
  // Gaps that end in a human prompt are the person's time; gaps ending in a peer prompt are waits on another
  // agent; gaps before notifications are neither.
  const humanGaps: Interval[] = [], peerGaps: Interval[] = [];
  for (let i = 1; i < turns.length; i++) {
    const prev = turns[i - 1]!, next = turns[i]!;
    if (next.start - prev.end > cap) continue;
    if (next.origin === "human") humanGaps.push([prev.end, next.start]);
    else if (next.origin === "peer") peerGaps.push([prev.end, next.start]);
  }
  const peerGapSet = normalize(peerGaps);

  // Engaged time: every stream's activity bridged over gaps ≤ cap, plus counted steps of any length.
  const engaged = union(
    bridge(main.map((r) => r.ts), cap),
    ...subActive.values(),
    counted.map((s): Interval => [s.start, s.end]),
  );

  // Segment: contiguous engaged spans, further split where the main stream changes branch at a prompt.
  const splits: number[] = [];
  let branch: string | null = null;
  for (const r of main) {
    if (r.kind === "prompt" && branch !== null && r.branchHash !== null && r.branchHash !== branch) splits.push(r.ts);
    if (r.branchHash !== null) branch = r.branchHash;
  }
  const windows: Interval[] = [];
  for (const [s, e] of engaged) {
    let cur = s;
    for (const at of splits) if (at > cur && at < e) { windows.push([cur, at]); cur = at; }
    windows.push([cur, e]);
  }
  // Records that sit alone (no neighbour within the cap) produce zero-length spans; keep them only if they hold a prompt.
  const lone = main.filter((r) => r.kind === "prompt" && !engaged.some(([s, e]) => r.ts >= s && r.ts <= e));
  for (const r of lone) windows.push([r.ts, r.ts]);
  windows.sort((a, b) => a[0] - b[0]);

  const lastMessage = new Map<string, MessageFact>();
  for (const m of data.messages) lastMessage.set(m.messageId, m);
  const allSub = union(...subActive.values());
  const firstPrompt = main.find((r) => r.kind === "prompt");

  const measure = (s: number, e: number, inWindow: (ts: number) => boolean, delegated: IntervalSet = []): WindowClocks => {
    // Only engaged time inside the window counts. For a chunk window that is the whole window.
    // Delegated spans join this session's activity across gaps ≤ cap (hand-off and pick-up latency).
    const span = intersect(delegated.length ? mergeWithin(union(engaged, delegated), cap) : engaged, [[s, e]]);
    const within = (set: IntervalSet) => intersect(set, span);
    const ext = within(waitSet);
    const mainA = within(mainActive);
    const subA = within(allSub);
    const agentAll = union(mainA, subA);
    const agentA = subtract(agentAll, ext);
    // Delegated work outranks the user's gaps: the task was progressing elsewhere while this session waited.
    const del = subtract(within(delegated), union(ext, agentA));
    const human = subtract(within(union(humanStepSet, humanGaps)), union(ext, agentA, del));
    // A wait on a peer that no sub-task window covers: excluded from task time like the user's time.
    const peer = subtract(within(peerGapSet), union(ext, agentA, del, human));
    const wall = total(span);
    const externalWait = total(ext), agentWork = total(agentA), humanInLoop = total(human), delegatedWait = total(del), peerWait = total(peer);
    let agentSummed = total(within(mainOwn));
    let subagents = 0;
    for (const set of subActive.values()) {
      const part = total(within(set));
      if (part > 0) { agentSummed += part; subagents++; }
    }
    const stepCounts: Chunk["steps"] = {}, stepTime: Chunk["stepTime"] = {};
    for (const st of steps) {
      if (!inWindow(st.start)) continue;
      add(stepCounts, st.step.category, 1);
      add(stepTime, st.step.category, Math.min(st.end, e) - st.start);
    }
    const tokens: Record<string, TokenTotals> = {};
    for (const m of lastMessage.values()) {
      if (!inWindow(m.ts)) continue;
      const t = (tokens[m.model] ??= { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
      t.input += m.inputTokens; t.output += m.outputTokens; t.cacheRead += m.cacheReadTokens; t.cacheCreate += m.cacheCreateTokens;
    }
    const prompts = main.filter((r) => r.kind === "prompt" && inWindow(r.ts));
    const agentUnion = total(agentAll);
    const label = prompts.find((r) => r.label)?.label ?? null;
    let firstMain: MessageFact | null = null;
    for (const m of lastMessage.values()) if (m.agentId === null && inWindow(m.ts) && (!firstMain || m.ts < firstMain.ts)) firstMain = m;
    return {
      sessionId: data.sessionId, index: 0, start: s, end: e,
      projectHash: prompts[0]?.projectHash ?? firstPrompt?.projectHash ?? null,
      branchHash: prompts[0]?.branchHash ?? firstPrompt?.branchHash ?? null,
      wallEngaged: wall, agentWork, externalWait, humanInLoop, peerWait,
      unobserved: Math.max(0, wall - externalWait - agentWork - humanInLoop - peerWait - delegatedWait),
      agentSummed,
      parallelism: agentUnion > 0 ? agentSummed / agentUnion : 0,
      turns: prompts.length,
      humanPrompts: prompts.filter((r) => r.origin === "human").length,
      subagents, steps: stepCounts, stepTime, tokens,
      kind: label?.kind ?? null, size: label?.size ?? null, features: label?.features ?? null, model: firstMain?.model ?? null,
      concurrentSessions: 0, concurrencyAvg: 0, delegatedWait,
    };
  };
  return { windows, measure };
}

export type ConcurrencySpan = Pick<Chunk, "sessionId" | "start" | "end" | "wallEngaged" | "concurrentSessions" | "concurrencyAvg">;

/** Mark each chunk with how many other sessions were engaged at the same time. Mutates chunks. */
export function markConcurrency(chunks: ConcurrencySpan[]): void {
  const sorted = [...chunks].sort((a, b) => a.start - b.start);
  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i]!;
    const others = new Set<string>();
    let overlap = 0;
    for (let j = i - 1; j >= 0; j--) {
      const o = sorted[j]!;
      if (o.start < c.start - 3 * 86_400_000) break; // bounded lookback: an engaged span never lasts days
      if (o.sessionId !== c.sessionId && o.end > c.start) { others.add(o.sessionId); overlap += Math.min(o.end, c.end) - c.start; }
    }
    for (let j = i + 1; j < sorted.length && sorted[j]!.start < c.end; j++) {
      const o = sorted[j]!;
      if (o.sessionId !== c.sessionId) { others.add(o.sessionId); overlap += Math.min(o.end, c.end) - o.start; }
    }
    c.concurrentSessions = others.size;
    c.concurrencyAvg = c.wallEngaged > 0 ? overlap / c.wallEngaged : 0;
  }
}
