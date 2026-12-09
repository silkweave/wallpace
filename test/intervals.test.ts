import { expect, test } from "bun:test";
import { bridge, intersect, normalize, subtract, total, union } from "../src/util/intervals.ts";

test("normalize merges overlaps and drops empty intervals", () => {
  expect(normalize([[5, 7], [1, 3], [2, 4], [8, 8]])).toEqual([[1, 4], [5, 7]]);
});

test("union, intersect, subtract", () => {
  const a = normalize([[0, 10], [20, 30]]);
  const b = normalize([[5, 25]]);
  expect(union(a, b)).toEqual([[0, 30]]);
  expect(intersect(a, b)).toEqual([[5, 10], [20, 25]]);
  expect(subtract(a, b)).toEqual([[0, 5], [25, 30]]);
  expect(subtract(b, a)).toEqual([[10, 20]]);
  expect(subtract(a, normalize([[2, 3], [4, 6], [22, 40]]))).toEqual([[0, 2], [3, 4], [6, 10], [20, 22]]);
  expect(total(a)).toBe(20);
});

test("bridge joins points within the gap", () => {
  expect(bridge([0, 5, 30, 32, 100], 10)).toEqual([[0, 5], [30, 32]]);
});
