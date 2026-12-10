import type { Kind, Size } from "./rules/engine.ts";
import type { Store } from "./store/db.ts";

/** One forecastable unit: a chunk with an issue-time label. */
export interface Unit {
  sessionId: string;
  start: number;
  end: number;
  /** Value of the target clock (see `Clock`), ms. */
  actual: number;
  kind: Kind;
  size: Size;
  model: string;
  /** All prompts in the chunk (human, peer, notification). Known only after the work. */
  turns: number;
  /** Human prompts in the chunk. Known only after the work. */
  humanPrompts: number;
  /** Coarse kind group: chore / unclassified / work (every other kind). */
  kgroup: "chore" | "unclassified" | "work";
  /** Project hash ("none" when unknown). */
  project: string;
  /** "first" for a session's first chunk with a task prompt, else "later" (known at issue time). */
  opener: "first" | "later";
}

export type Dim = "kind" | "size" | "model" | "project" | "opener" | "kgroup";

/**
 * Hierarchical fallback: most specific first, pooled last. Chosen by the Gate 1 backtest
 * (`_docs/research/gate1-backtest.md`): prompt-derived size adds nothing on chunks ≥ 1 min.
 */
export const LEVELS: readonly (readonly Dim[])[] = [["kind", "opener", "model"], ["kind", "opener"], ["kind"], []];

export interface Group { key: string; n: number; sessions: number; projects: number; p50: number; p80: number }

export interface Baseline {
  version: 1;
  builtAt: string;
  ruleVersion: string | null;
  /** Data window and cutoff (end of the latest unit used). */
  from: number;
  cutoff: number;
  minN: number;
  minSessions: number;
  levels: readonly (readonly Dim[])[];
  groups: Record<string, Group>;
}

export interface Estimate { p50: number; p80: number; n: number; key: string; path: string[] }

/**
 * What an estimate is measured in. `task_time` (default) is engaged wall time minus `human_in_loop` and
 * `peer_wait`: agent work, external waits (tests, CI, deploys), delegated waits and unattributed gaps, without
 * the user's reading, approving and replying or waits on other agents' messages. `wall_engaged` keeps both in. Idle gaps over the cap are excluded from both.
 */
export type Clock = "task_time" | "wall_engaged";
export const CLOCKS: readonly Clock[] = ["task_time", "wall_engaged"];
export const DEFAULT_CLOCK: Clock = "task_time";

export function clockValue(clock: Clock, m: { wallEngaged: number; humanInLoop: number; peerWait?: number }): number {
  return clock === "task_time" ? Math.max(0, m.wallEngaged - m.humanInLoop - (m.peerWait ?? 0)) : m.wallEngaged;
}

/** Minimum target-clock time for a chunk to count as a task (drops lone prompts and one-shot replies). */
export const MIN_UNIT_MS = 60_000;

/** Linear-interpolated quantile of an ascending array. */
export function quantile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export const keyOf = (dims: readonly Dim[], u: Partial<Pick<Unit, Dim>>): string =>
  dims.length === 0 ? "*" : dims.map((d) => `${d}=${u[d]}`).join("|");

export function loadUnits(store: Store, opts: { clock?: Clock; minMs?: number } = {}): { units: Unit[]; skipped: { unlabelled: number; short: number } } {
  const clock = opts.clock ?? DEFAULT_CLOCK, minMs = opts.minMs ?? MIN_UNIT_MS;
  const rows = store.db.query<any, []>("SELECT session_id, idx, start, end, wall_engaged, human_in_loop, peer_wait, kind, size, model, turns, human_prompts, project_hash FROM chunks ORDER BY start").all();
  const units: Unit[] = [];
  const skipped = { unlabelled: 0, short: 0 };
  const opened = new Set<string>();
  for (const r of rows) {
    if (!r.kind || !r.size) { skipped.unlabelled++; continue; }
    // Opener is decided before the outcome filter: the first task chunk of a session, whatever its length.
    const opener = opened.has(r.session_id) ? "later" : "first";
    opened.add(r.session_id);
    const actual = clockValue(clock, { wallEngaged: r.wall_engaged, humanInLoop: r.human_in_loop, peerWait: r.peer_wait });
    if (actual < minMs) { skipped.short++; continue; }
    const kgroup = r.kind === "chore" || r.kind === "unclassified" ? r.kind : "work";
    units.push({ sessionId: r.session_id, start: r.start, end: r.end, actual, kind: r.kind, size: r.size, model: r.model ?? "unknown", turns: r.turns, humanPrompts: r.human_prompts, kgroup, project: r.project_hash ?? "none", opener });
  }
  return { units, skipped };
}

export function buildBaseline(units: readonly Unit[], opts: { levels?: readonly (readonly Dim[])[]; minN?: number; minSessions?: number; ruleVersion?: string | null } = {}): Baseline {
  const levels = opts.levels ?? LEVELS;
  const buckets = new Map<string, Unit[]>();
  for (const u of units) {
    for (const dims of levels) {
      const k = keyOf(dims, u);
      let b = buckets.get(k);
      if (!b) buckets.set(k, (b = []));
      b.push(u);
    }
  }
  const groups: Record<string, Group> = {};
  for (const [key, us] of buckets) {
    const walls = us.map((u) => u.actual).sort((a, b) => a - b);
    groups[key] = {
      key, n: us.length,
      sessions: new Set(us.map((u) => u.sessionId)).size,
      projects: new Set(us.map((u) => u.project)).size,
      p50: quantile(walls, 0.5), p80: quantile(walls, 0.8),
    };
  }
  return {
    version: 1, builtAt: new Date().toISOString(), ruleVersion: opts.ruleVersion ?? null,
    from: units.reduce((m, u) => Math.min(m, u.start), Infinity),
    cutoff: units.reduce((m, u) => Math.max(m, u.end), -Infinity),
    minN: opts.minN ?? 8, minSessions: opts.minSessions ?? 3, levels, groups,
  };
}

/** First level with enough support, else the pooled group (whatever its size). */
export function lookup(b: Baseline, q: Partial<Pick<Unit, Dim>>): Estimate | null {
  const path: string[] = [];
  let last: Group | undefined;
  for (const dims of b.levels) {
    const key = keyOf(dims, q);
    path.push(key);
    const g = b.groups[key];
    if (!g) continue;
    last = g;
    if (g.n >= b.minN && g.sessions >= b.minSessions) return { p50: g.p50, p80: g.p80, n: g.n, key, path };
  }
  return last ? { p50: last.p50, p80: last.p80, n: last.n, key: last.key, path } : null;
}
