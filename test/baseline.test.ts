import { describe, expect, test } from "bun:test";
import { backtest, makeFolds } from "../src/backtest.ts";
import { buildBaseline, clockValue, lookup, quantile, type Unit } from "../src/baseline.ts";

const MIN = 60_000;
const unit = (i: number, over: Partial<Unit> = {}): Unit => ({
  sessionId: `s${Math.floor(i / 2)}`, start: i * 3_600_000, end: i * 3_600_000 + 10 * MIN, actual: 10 * MIN,
  kind: "feature", size: "M", model: "m", turns: 3, humanPrompts: 2, kgroup: "work", project: "p", opener: i % 2 === 0 ? "first" : "later", ...over,
});

describe("baseline", () => {
  test("quantile interpolates", () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([10], 0.8)).toBe(10);
    expect(quantile([0, 10], 0.8)).toBe(8);
  });

  test("lookup falls back to the first level with enough support", () => {
    const units = [
      ...Array.from({ length: 10 }, (_, i) => unit(2 * i, { kind: "bugfix", opener: "first", actual: 5 * MIN })),
      ...Array.from({ length: 3 }, (_, i) => unit(2 * (100 + i), { kind: "bugfix", opener: "first", model: "h", actual: 60 * MIN })),
      ...Array.from({ length: 10 }, (_, i) => unit(2 * (200 + i) + 1, { kind: "bugfix", opener: "later", model: "h", actual: 30 * MIN })),
      ...Array.from({ length: 10 }, (_, i) => unit(2 * (300 + i), { kind: "docs", actual: 20 * MIN })),
    ];
    const b = buildBaseline(units, { minN: 8, minSessions: 3 });
    expect(lookup(b, { kind: "bugfix", opener: "first", model: "m" })).toMatchObject({ key: "kind=bugfix|opener=first|model=m", p50: 5 * MIN });
    const thin = lookup(b, { kind: "bugfix", opener: "first", model: "h" })!;
    expect(thin.key).toBe("kind=bugfix|opener=first");
    expect(thin.path).toEqual(["kind=bugfix|opener=first|model=h", "kind=bugfix|opener=first"]);
    expect(lookup(b, { kind: "docs", opener: "later", model: "x" })!.key).toBe("kind=docs");
    expect(lookup(b, { kind: "test", opener: "first", model: "m" })!.key).toBe("*");
  });
});

describe("backtest", () => {
  const units = Array.from({ length: 200 }, (_, i) => unit(i, { actual: (5 + (i % 7) * 5) * MIN, kind: i % 3 === 0 ? "chore" : "feature" }));

  test("folds are chronological and grouped by session", () => {
    const folds = makeFolds(units, 4);
    expect(folds).toHaveLength(4);
    for (const f of folds) {
      const testSessions = new Set(f.test.map((u) => u.sessionId));
      expect(f.train.some((u) => testSessions.has(u.sessionId))).toBe(false);
      expect(Math.max(...f.train.map((u) => u.end))).toBeLessThan(Math.min(...f.test.map((u) => u.start)));
      expect(f.test.every((u) => u.start >= f.from && u.start < f.to)).toBe(true);
    }
  });

  test("a predictive key beats pooled", () => {
    const keyed = units.map((u) => ({ ...u, actual: (u.kind === "chore" ? 3 : 40) * MIN + (u.start % 7) * MIN }));
    const r = backtest(keyed);
    expect(r.overall.kind!.pinball50).toBeLessThan(r.overall.pooled!.pinball50);
    expect(r.overall.kind!.n).toBe(r.overall.pooled!.n);
  });
});

test("clockValue: task_time drops human-in-loop time, never below zero", () => {
  expect(clockValue("task_time", { wallEngaged: 600, humanInLoop: 240 })).toBe(360);
  expect(clockValue("wall_engaged", { wallEngaged: 600, humanInLoop: 240 })).toBe(600);
  expect(clockValue("task_time", { wallEngaged: 100, humanInLoop: 150 })).toBe(0);
});
