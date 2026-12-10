import { buildBaseline, type Dim, lookup, quantile, type Unit } from "./baseline.ts";

export interface Prediction { p50: number; p80: number }
export interface Estimator {
  name: string;
  /** Uses information that is only known after the work (e.g. actual rounds): a ceiling, not a contender. */
  oracle?: boolean;
  fit(train: readonly Unit[]): (u: Unit) => Prediction;
}

const hierarchy = (name: string, levels: readonly (readonly Dim[])[]): Estimator => ({
  name,
  fit(train) {
    const b = buildBaseline(train, { levels });
    return (u) => lookup(b, u) ?? { p50: NaN, p80: NaN };
  },
});

const ROUND_MS = 3 * 60_000;

export const ESTIMATORS: Estimator[] = [
  hierarchy("pooled", [[]]),
  hierarchy("kind", [["kind"], []]),
  hierarchy("size", [["size"], []]),
  hierarchy("kind+size", [["kind", "size"], ["kind"], ["size"], []]),
  hierarchy("kind+size+model", [["kind", "size", "model"], ["kind", "model"], ["size", "model"], ["model"], []]),
  hierarchy("project", [["project"], []]),
  hierarchy("kind+project", [["kind", "project"], ["project"], ["kind"], []]),
  hierarchy("opener", [["opener"], []]),
  hierarchy("kind+opener", [["kind", "opener"], ["kind"], []]),
  hierarchy("kind+opener+proj", [["kind", "opener", "project"], ["kind", "project"], ["project"], ["kind", "opener"], ["kind"], []]),
  hierarchy("kind+opener+model", [["kind", "opener", "model"], ["kind", "opener"], ["kind"], []]),
  hierarchy("kind+size+opener", [["kind", "size", "opener"], ["kind", "opener"], ["kind"], []]),
  hierarchy("kgroup", [["kgroup"], []]),
  hierarchy("kgroup+opener", [["kgroup", "opener"], ["kgroup"], []]),
  roundsFixed("prompts×3m", (u) => u.turns),
  roundsFit("prompts×fit", (u) => u.turns),
  roundsFixed("human×3m", (u) => u.humanPrompts),
  roundsFit("human×fit", (u) => u.humanPrompts),
];

/** P50 = rounds × 3 min; P80 scales that by the training set's pooled P80/P50 ratio of actual / (rounds × 3 min). */
function roundsFixed(name: string, rounds: (u: Unit) => number): Estimator {
  return {
    name, oracle: true,
    fit(train) {
      const ratio = train.map((u) => u.actual / (Math.max(1, rounds(u)) * ROUND_MS)).sort((a, b) => a - b);
      const k = quantile(ratio, 0.8) / quantile(ratio, 0.5);
      return (u) => ({ p50: Math.max(1, rounds(u)) * ROUND_MS, p80: Math.max(1, rounds(u)) * ROUND_MS * k });
    },
  };
}

/** Rounds × fitted minutes per round (training P50 / P80). */
function roundsFit(name: string, rounds: (u: Unit) => number): Estimator {
  return {
    name, oracle: true,
    fit(train) {
      const per = train.map((u) => u.actual / Math.max(1, rounds(u))).sort((a, b) => a - b);
      const q50 = quantile(per, 0.5), q80 = quantile(per, 0.8);
      return (u) => ({ p50: Math.max(1, rounds(u)) * q50, p80: Math.max(1, rounds(u)) * q80 });
    },
  };
}

export interface Score {
  n: number; pinball50: number; pinball80: number; medAbsLog50: number; cover80: number;
  /** Median log(actual / P50): < 0 means the estimator over-predicts. */
  bias50: number;
}

/** Pinball (quantile) loss on log durations: scale-free, so a 2× miss costs the same at 5 min and 5 h. */
export function logPinball(actual: number, pred: number, tau: number): number {
  const r = Math.log(actual) - Math.log(pred);
  return r >= 0 ? tau * r : (tau - 1) * r;
}

export function score(pairs: readonly { actual: number; pred: Prediction }[]): Score {
  const ok = pairs.filter((p) => p.actual > 0 && p.pred.p50 > 0 && p.pred.p80 > 0);
  const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / Math.max(1, xs.length);
  const logs = ok.map((p) => Math.log(p.actual / p.pred.p50)).sort((a, b) => a - b);
  const abs = logs.map(Math.abs).sort((a, b) => a - b);
  return {
    n: ok.length,
    pinball50: mean(ok.map((p) => logPinball(p.actual, p.pred.p50, 0.5))),
    pinball80: mean(ok.map((p) => logPinball(p.actual, p.pred.p80, 0.8))),
    medAbsLog50: quantile(abs, 0.5),
    bias50: quantile(logs, 0.5),
    cover80: mean(ok.map((p) => (p.actual <= p.pred.p80 ? 1 : 0))),
  };
}

export interface Fold { index: number; from: number; to: number; train: Unit[]; test: Unit[] }

/**
 * Chronological, unit-grouped expanding-window folds. Sessions are ordered by their first chunk; the first
 * `warmup` share only trains. Each fold tests every unit of the sessions that start in it, and trains on
 * units that ended before the fold starts. No session is on both sides, and no training unit ends after a
 * test unit begins.
 */
export function makeFolds(units: readonly Unit[], k = 4, warmup = 0.4): Fold[] {
  const firstStart = new Map<string, number>();
  for (const u of units) firstStart.set(u.sessionId, Math.min(firstStart.get(u.sessionId) ?? Infinity, u.start));
  const sessions = [...firstStart].sort((a, b) => a[1] - b[1]);
  const w = Math.floor(sessions.length * warmup);
  const per = Math.floor((sessions.length - w) / k);
  const folds: Fold[] = [];
  for (let i = 0; i < k && per > 0; i++) {
    const lo = w + i * per, hi = i === k - 1 ? sessions.length : lo + per;
    const from = sessions[lo]![1];
    const to = hi < sessions.length ? sessions[hi]![1] : Infinity;
    const testSessions = new Set(sessions.slice(lo, hi).map(([s]) => s));
    folds.push({
      index: i, from, to,
      train: units.filter((u) => u.end < from && !testSessions.has(u.sessionId)),
      test: units.filter((u) => testSessions.has(u.sessionId)),
    });
  }
  return folds;
}

export interface BacktestResult {
  folds: { index: number; from: number; to: number; train: number; test: number; scores: Record<string, Score> }[];
  overall: Record<string, Score>;
}

export function backtest(units: readonly Unit[], estimators = ESTIMATORS, k = 4): BacktestResult {
  const all: Record<string, { actual: number; pred: Prediction }[]> = {};
  const folds = makeFolds(units, k).map((f) => {
    const scores: Record<string, Score> = {};
    for (const e of estimators) {
      const predict = e.fit(f.train);
      const pairs = f.test.map((u) => ({ actual: u.actual, pred: predict(u) }));
      (all[e.name] ??= []).push(...pairs);
      scores[e.name] = score(pairs);
    }
    return { index: f.index, from: f.from, to: f.to, train: f.train.length, test: f.test.length, scores };
  });
  const overall: Record<string, Score> = {};
  for (const e of estimators) overall[e.name] = score(all[e.name] ?? []);
  return { folds, overall };
}
