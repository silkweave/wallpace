import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { ingest } from "../src/ingest.ts";
import { Store } from "../src/store/db.ts";
import expected from "./fixtures/traces/expected.json";

/** Ten sanitized real sessions (scripts/make-fixture.ts), each checked by hand against its timeline. */
const FIXTURES = join(import.meta.dir, "fixtures", "traces");
const names = readdirSync(FIXTURES).filter((n) => existsSync(join(FIXTURES, n, "session.jsonl")));

let dir: string;
let store: Store;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "wallpace-traces-"));
  const cfg = defaultConfig({ WALLPACE_HOME: join(dir, "home"), WALLPACE_TRANSCRIPTS: join(dir, "projects") });
  const proj = join(cfg.transcripts, "-fixtures");
  mkdirSync(proj, { recursive: true });
  for (const name of names) {
    cpSync(join(FIXTURES, name, "session.jsonl"), join(proj, `fx-${name}.jsonl`));
    const subs = join(FIXTURES, name, "subagents");
    if (existsSync(subs) && readdirSync(subs).length > 0) cpSync(subs, join(proj, `fx-${name}`, "subagents"), { recursive: true });
  }
  store = new Store(cfg.home);
  ingest(store, cfg);
});

afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("ten hand-verified traces are present", () => {
  expect(names.sort()).toEqual(Object.keys(expected).filter((k) => !k.startsWith("_")).sort());
});

const s = (ms: number) => ms / 1000;
const want = expected as unknown as Record<string, any[]>;

for (const name of names) {
  test(`trace ${name} matches hand-computed clocks`, () => {
    const rows = store.db.query<any, [string]>("SELECT * FROM chunks WHERE session_id = ? ORDER BY idx").all(`fx-${name}`);
    const chunks = want[name]!;
    expect(rows).toHaveLength(chunks.length);
    rows.forEach((c, i) => {
      const w = chunks[i];
      const got = { wall: s(c.wall_engaged), agent: s(c.agent_work), wait: s(c.external_wait), human: s(c.human_in_loop), unobserved: s(c.unobserved), turns: c.turns };
      for (const k of ["wall", "agent", "wait", "human", "unobserved"] as const) expect({ [k]: got[k] }).toEqual({ [k]: expect.closeTo(w[k], 3) });
      expect(got.turns).toBe(w.turns);
      if (w.parallelism !== undefined) expect(c.parallelism).toBeCloseTo(w.parallelism, 2);
      if (w.subagents !== undefined) expect(c.subagents).toBe(w.subagents);
    });
  });
}

test("cost-state reconciliation: chunk tokens match the harness totals for every model that writes a transcript", () => {
  // A session resumed in a process that made no API calls writes cost-state with empty usage: not comparable.
  const costs = store.db.query<{ session_id: string; models: string }, []>("SELECT session_id, models FROM costs WHERE models != '{}'").all();
  expect(costs.length).toBeGreaterThanOrEqual(5);
  for (const { session_id, models } of costs) {
    const harness: Record<string, { input: number; output: number; cacheRead: number; cacheCreate: number }> = JSON.parse(models);
    const ours: Record<string, { input: number; output: number; cacheRead: number; cacheCreate: number }> = {};
    for (const c of store.db.query<{ tokens: string }, [string]>("SELECT tokens FROM chunks WHERE session_id = ?").all(session_id)) {
      for (const [model, t] of Object.entries<any>(JSON.parse(c.tokens))) {
        const o = (ours[model] ??= { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
        o.input += t.input; o.output += t.output; o.cacheRead += t.cacheRead; o.cacheCreate += t.cacheCreate;
      }
    }
    expect(Object.keys(ours).length).toBeGreaterThan(0);
    // The harness runs title/classifier side-calls on Haiku; they never reach the transcript. So Haiku buckets are
    // a lower bound, every other model must match exactly.
    for (const [model, o] of Object.entries(ours)) {
      const h = harness[model]!;
      if (model.includes("haiku")) for (const k of ["input", "output", "cacheRead", "cacheCreate"] as const) expect(o[k]).toBeLessThanOrEqual(h[k]);
      else expect({ session_id, model, ...o }).toEqual({ session_id, model, ...h });
    }
  }
});
