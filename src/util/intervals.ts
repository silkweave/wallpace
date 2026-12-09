/** Half-open-agnostic closed intervals in epoch ms. All set operations return normalized (sorted, merged) lists. */
export type Interval = readonly [start: number, end: number];
export type IntervalSet = Interval[];

export function normalize(list: Iterable<Interval>): IntervalSet {
  const sorted = [...list].filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

export const union = (...sets: Iterable<Interval>[]): IntervalSet => normalize(sets.flatMap((s) => [...s]));

export function intersect(a: IntervalSet, b: IntervalSet): IntervalSet {
  const out: Interval[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const [as, ae] = a[i]!, [bs, be] = b[j]!;
    const s = Math.max(as, bs), e = Math.min(ae, be);
    if (e > s) out.push([s, e]);
    if (ae < be) i++; else j++;
  }
  return out;
}

export function subtract(a: IntervalSet, b: IntervalSet): IntervalSet {
  const out: Interval[] = [];
  let j = 0;
  for (const [as, ae] of a) {
    let s = as;
    while (j < b.length && b[j]![1] <= s) j++;
    let k = j;
    while (k < b.length && b[k]![0] < ae) {
      const [bs, be] = b[k]!;
      if (bs > s) out.push([s, bs]);
      s = Math.max(s, be);
      if (s >= ae) break;
      k++;
    }
    if (s < ae) out.push([s, ae]);
  }
  return out;
}

export const total = (set: IntervalSet): number => set.reduce((n, [s, e]) => n + (e - s), 0);
export const clip = (set: IntervalSet, s: number, e: number): IntervalSet => intersect(set, [[s, e]]);

/** Join sorted timestamps into intervals wherever consecutive points are at most `maxGap` apart. */
export function bridge(points: number[], maxGap: number): IntervalSet {
  const ts = [...points].sort((a, b) => a - b);
  const out: Interval[] = [];
  for (let i = 1; i < ts.length; i++) if (ts[i]! - ts[i - 1]! <= maxGap) out.push([ts[i - 1]!, ts[i]!]);
  return normalize(out);
}
