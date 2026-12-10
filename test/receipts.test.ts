import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { ingest } from "../src/ingest.ts";
import { appendEvent, composeFinal, issueContext, scoreAdjustments, trackRecord, provisional, readHistory, readReceipts, remeasure, scoreReceipts, suspicious, type Receipt } from "../src/receipts.ts";
import { parseRules } from "../src/rules/engine.ts";
import { Store } from "../src/store/db.ts";
import { min, sec, T0, Trace } from "./helpers.ts";

let dir: string;
let cfg: ReturnType<typeof defaultConfig>;
let store: Store;
const rules = parseRules(`rules:\n  - { id: fix, kind: bugfix, any: ['\\bfix\\b'] }`);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wallpace-receipts-"));
  cfg = defaultConfig({ WALLPACE_HOME: join(dir, "home"), WALLPACE_TRANSCRIPTS: join(dir, "projects") });
  mkdirSync(join(cfg.transcripts, "-work-project"), { recursive: true });
  store = new Store(cfg.home);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const receipt = (id: string, at: number, over: Partial<Receipt> = {}): Receipt => ({
  t: "receipt", v: 1, id, issuedAt: T0 + at, sessionId: "s1", scope: "fix the parser", kind: "bugfix", kindSource: "rules",
  size: "M", opener: "first", model: "claude-opus-5-5", clock: "wall_engaged", unaidedGuess: min(20), predictedHumanPrompts: 2,
  baseline: { p50: min(10), p80: min(30), n: 50, key: "kind=bugfix", path: ["kind=bugfix"] }, ruleVersion: rules.version, dataCutoff: T0,
  ...over,
});

/** Chunk 1: 0 → 10 min (two human prompts). Idle 1 h. Chunk 2: 70 → 75 min. */
function writeSession(second = true) {
  const t = new Trace("s1").prompt(0, "fix the parser").say(min(2)).prompt(min(5), "also the lexer").say(min(10));
  if (second) t.prompt(min(70), "fix the tests").say(min(75));
  writeFileSync(join(cfg.transcripts, "-work-project", "s1.jsonl"), t.jsonl());
  ingest(store, cfg, undefined, rules);
}

describe("receipts", () => {
  test("window runs from issue time to the end of its chunk; settles after the idle cap", () => {
    writeSession();
    appendEvent(cfg, receipt("r-a", min(1)));
    const states = readReceipts(cfg);
    const [p] = provisional(store, cfg, states.values(), T0 + min(80));
    expect(p!.actual).toMatchObject({ start: T0 + min(1), end: T0 + min(10), wallEngaged: min(9), humanPrompts: 1 });
    expect(p!.settled).toBe(true);
  });

  test("a receipt stays running while its chunk may continue", () => {
    writeSession(false);
    appendEvent(cfg, receipt("r-a", min(1)));
    expect(provisional(store, cfg, readReceipts(cfg).values(), T0 + min(12))[0]!.settled).toBe(false);
    expect(provisional(store, cfg, readReceipts(cfg).values(), T0 + min(26))[0]!.settled).toBe(true);
  });

  test("the next receipt in the session cuts the window", () => {
    writeSession(false);
    appendEvent(cfg, receipt("r-a", min(1)));
    appendEvent(cfg, receipt("r-b", min(4)));
    const [a, b] = provisional(store, cfg, readReceipts(cfg).values(), T0 + min(12));
    expect(a!.actual).toMatchObject({ end: T0 + min(4), wallEngaged: min(3) });
    expect(a!.settled).toBe(true);
    expect(b!.settled).toBe(false);
  });

  test("merge extends to the next chunk without counting the idle gap", () => {
    writeSession();
    appendEvent(cfg, receipt("r-a", min(1)));
    appendEvent(cfg, { t: "extend", id: "r-a", at: T0 + min(80) });
    const [p] = provisional(store, cfg, readReceipts(cfg).values(), T0 + min(100));
    expect(p!.actual).toMatchObject({ end: T0 + min(75), wallEngaged: min(9) + min(5), humanPrompts: 2 });
  });

  test("a receipt issued just after its chunk's last record still belongs to it", () => {
    writeSession(false);
    appendEvent(cfg, receipt("r-a", min(10) + sec(5)));
    const [p] = provisional(store, cfg, readReceipts(cfg).values(), T0 + min(11));
    expect(p!.actual?.end).toBe(T0 + min(10));
    expect(p!.settled).toBe(false);
  });

  test("close freezes the receipt; later events are ignored; paired scoring", () => {
    writeSession();
    appendEvent(cfg, receipt("r-a", min(1)));
    appendEvent(cfg, { t: "final", id: "r-a", at: T0 + min(1), finalEstimate: min(9) });
    const [p] = provisional(store, cfg, readReceipts(cfg).values(), T0 + min(80));
    appendEvent(cfg, { t: "close", id: "r-a", at: T0 + min(80), status: "done", actual: p!.actual });
    appendEvent(cfg, { t: "final", id: "r-a", at: T0 + min(81), finalEstimate: min(99) });
    const st = readReceipts(cfg).get("r-a")!;
    expect(st.finalEstimate).toBe(min(9));
    expect(st.closed?.status).toBe("done");
    const s = scoreReceipts([st]);
    expect(s.n).toBe(1);
    expect(s.final.a.medAbsLog).toBeCloseTo(0, 6); // 9m actual vs 9m final
    expect(s.final.p50Wins).toBe(0);
    expect(s.guess.a.medAbsLog).toBeCloseTo(Math.log(20 / 9), 6);
    expect(s.guess.a.bias).toBeCloseTo(Math.log(20 / 9), 6); // too high
    expect(s.guess.p50.medAbsLog).toBeCloseTo(Math.log(10 / 9), 6);
    expect(s.guess.p50Wins).toBe(1);
    expect(s.p80.coverage).toBe(1);
    expect(s.prompts).toEqual({ n: 1, medAbsErr: 1, exact: 0 }); // predicted 2, actual 1
    expect(s.typedFinals).toBe(1);
    expect(st.replans.length).toBe(1); // the final after the close is kept as a replan, not scored
  });

  test("task_time excludes the user's gaps; score uses each receipt's clock unless overridden", () => {
    writeSession();
    appendEvent(cfg, receipt("r-a", min(1), { clock: "task_time" }));
    appendEvent(cfg, { t: "final", id: "r-a", at: T0 + min(1), finalEstimate: min(6) });
    const [p] = provisional(store, cfg, readReceipts(cfg).values(), T0 + min(80));
    expect(p!.actual?.wallEngaged).toBe(min(9));
    expect(p!.actual?.humanInLoop).toBe(min(3)); // reply gap 2 → 5 min
    appendEvent(cfg, { t: "close", id: "r-a", at: T0 + min(80), status: "done", actual: p!.actual });
    const st = readReceipts(cfg).get("r-a")!;
    expect(scoreReceipts([st]).final.a.medAbsLog).toBeCloseTo(0, 6); // 6m task time vs 6m final
    expect(scoreReceipts([st], "wall_engaged").final.a.medAbsLog).toBeCloseTo(Math.log(9 / 6), 6);
    expect(() => appendEvent(cfg, receipt("r-b", min(2), { clock: "cpu" as never }))).toThrow("unknown clock");
  });

  test("a paused receipt resumes in another session; its windows add up", () => {
    writeSession(false);
    writeFileSync(join(cfg.transcripts, "-work-project", "s2.jsonl"), new Trace("s2").prompt(min(100), "continue").say(min(110)).jsonl());
    appendEvent(cfg, receipt("r-a", min(1)));
    let [p] = provisional(store, cfg, readReceipts(cfg).values(), T0 + min(30));
    appendEvent(cfg, { t: "close", id: "r-a", at: T0 + min(30), status: "paused", actual: p!.actual });
    appendEvent(cfg, { t: "resume", id: "r-a", at: T0 + min(100) + sec(5), sessionId: "s2" });
    appendEvent(cfg, { t: "resume", id: "r-a", at: T0 + min(101), sessionId: "s3" }); // not paused any more: ignored
    let st = readReceipts(cfg).get("r-a")!;
    expect(st.closed).toBeNull();
    expect(st.segments.length).toBe(1);
    expect(st.receipt.sessionId).toBe("s2");
    ingest(store, cfg);
    [p] = provisional(store, cfg, [st], T0 + min(200));
    expect(p!.actual?.wallEngaged).toBe(min(9) + min(10) - sec(5)); // 1 → 10 min in s1, 100:05 → 110 min in s2
    expect(p!.actual?.humanPrompts).toBe(1); // the reply at 5 min; the "continue" prompt in s2 precedes the resume
    appendEvent(cfg, { t: "close", id: "r-a", at: T0 + min(200), status: "done", actual: p!.actual });
    appendEvent(cfg, { t: "resume", id: "r-a", at: T0 + min(201), sessionId: "s3" }); // done is final
    st = readReceipts(cfg).get("r-a")!;
    expect(st.closed?.status).toBe("done");
    expect(scoreReceipts([st]).n).toBe(1);
  });

  test("issue context: opener and model from the session", () => {
    writeSession();
    expect(issueContext(store, "s1", T0 + min(3))).toEqual({ opener: "first", model: "claude-opus-5-5" });
    expect(issueContext(store, "s1", T0 + min(72)).opener).toBe("later");
    expect(issueContext(store, "nope", T0).opener).toBe("first");
  });

  test("events are validated before they are written", () => {
    expect(() => appendEvent(cfg, receipt("r-x", 0, { scope: "two\nlines" }))).toThrow("one line");
    expect(() => appendEvent(cfg, receipt("r-x", 0, { scope: "x".repeat(121) }))).toThrow("one line");
    expect(() => appendEvent(cfg, receipt("r-x", 0, { predictedHumanPrompts: -1 }))).toThrow("predicted human prompts");
    expect(() => appendEvent(cfg, receipt("r-y", 0, { predictedHumanPrompts: 0 }))).not.toThrow(); // agent hand-offs
    expect(() => appendEvent(cfg, receipt("bad id", 0))).toThrow("id-like");
  });

  describe("corrections", () => {
    const closeAt = (id: string, at: number, status: "done" | "paused" = "done") => {
      const states = readReceipts(cfg);
      const [p] = provisional(store, cfg, [states.get(id)!], T0 + at, states.values());
      appendEvent(cfg, { t: "close", id, at: T0 + at, status, actual: p!.actual });
    };

    test("reopen undoes a close; the window is measured again and can be closed anew", () => {
      writeSession();
      appendEvent(cfg, receipt("r-a", min(1)));
      closeAt("r-a", min(3)); // premature close: frozen while the chunk was still running
      appendEvent(cfg, { t: "reopen", id: "r-a", at: T0 + min(80) });
      appendEvent(cfg, { t: "reopen", id: "r-a", at: T0 + min(81) }); // open already: ignored
      const st = readReceipts(cfg).get("r-a")!;
      expect(st.closed).toBeNull();
      const [p] = provisional(store, cfg, [st], T0 + min(80));
      expect(p!.actual?.end).toBe(T0 + min(10));
      closeAt("r-a", min(82));
      expect(readReceipts(cfg).get("r-a")!.closed?.actual?.wallEngaged).toBe(min(9));
    });

    test("amend --from on a closed receipt re-measures it; estimates stay as issued", () => {
      writeSession(false);
      appendEvent(cfg, receipt("r-a", min(6)));
      appendEvent(cfg, { t: "final", id: "r-a", at: T0 + min(6), finalEstimate: min(8) });
      closeAt("r-a", min(30));
      let states = readReceipts(cfg);
      expect(states.get("r-a")!.closed?.actual?.wallEngaged).toBe(min(4));
      const st = states.get("r-a")!;
      const next = { ...st, windowStart: T0 + min(1) };
      const actual = remeasure(store, cfg, next, [next], T0 + min(40));
      appendEvent(cfg, { t: "amend", id: "r-a", at: T0 + min(40), from: T0 + min(1), actual });
      states = readReceipts(cfg);
      const a = states.get("r-a")!;
      expect(a.closed?.status).toBe("done");
      expect(a.closed?.actual).toMatchObject({ start: T0 + min(1), wallEngaged: min(9), humanPrompts: 1 });
      expect(a.finalEstimate).toBe(min(8));
      expect(a.receipt.unaidedGuess).toBe(min(20));
      expect(readHistory(cfg, "r-a").map((e) => e.t)).toEqual(["receipt", "final", "close", "amend"]);
    });

    test("amend --to cuts an open window; validation rejects bad amends", () => {
      writeSession(false);
      appendEvent(cfg, receipt("r-a", min(1)));
      appendEvent(cfg, { t: "amend", id: "r-a", at: T0 + min(12), to: T0 + min(4) });
      const st = readReceipts(cfg).get("r-a")!;
      expect(st.windowTo).toBe(T0 + min(4));
      const [p] = provisional(store, cfg, [st], T0 + min(12));
      expect(p!.actual).toMatchObject({ end: T0 + min(4), wallEngaged: min(3) });
      expect(p!.settled).toBe(true);
      expect(() => appendEvent(cfg, { t: "amend", id: "r-a", at: 0 })).toThrow("from and/or to");
      expect(() => appendEvent(cfg, { t: "amend", id: "r-a", at: 0, from: 5, to: 4 })).toThrow("before");
    });

    test("exclude drops a receipt from scoring with a fixed reason code; include restores it", () => {
      writeSession();
      appendEvent(cfg, receipt("r-a", min(1)));
      closeAt("r-a", min(80));
      appendEvent(cfg, { t: "exclude", id: "r-a", at: T0 + min(81), reason: "test" });
      expect(readReceipts(cfg).get("r-a")!.excluded).toBe("test");
      expect(scoreReceipts(readReceipts(cfg).values()).n).toBe(0);
      appendEvent(cfg, { t: "include", id: "r-a", at: T0 + min(82) });
      expect(scoreReceipts(readReceipts(cfg).values()).n).toBe(1);
      expect(() => appendEvent(cfg, { t: "exclude", id: "r-a", at: 0, reason: "felt wrong" as never })).toThrow("reason must be");
    });

    test("a second resume doesn't count the first window twice", () => {
      writeSession(false);
      writeFileSync(join(cfg.transcripts, "-work-project", "s2.jsonl"), new Trace("s2").prompt(min(100), "continue").say(min(110)).prompt(min(200), "go on").say(min(205)).jsonl());
      ingest(store, cfg);
      appendEvent(cfg, receipt("r-a", min(1)));
      closeAt("r-a", min(30), "paused"); // 9 min
      appendEvent(cfg, { t: "resume", id: "r-a", at: T0 + min(101), sessionId: "s2" });
      closeAt("r-a", min(130), "paused"); // + 9 min
      appendEvent(cfg, { t: "resume", id: "r-a", at: T0 + min(201), sessionId: "s2" });
      closeAt("r-a", min(230)); // + 4 min
      expect(readReceipts(cfg).get("r-a")!.closed?.actual?.wallEngaged).toBe(min(22));
    });

    test("suspicious: a close right after a resume is flagged with the fix", () => {
      writeSession(false);
      writeFileSync(join(cfg.transcripts, "-work-project", "s2.jsonl"), new Trace("s2").prompt(min(100), "continue").say(min(110)).jsonl());
      ingest(store, cfg);
      appendEvent(cfg, receipt("r-a", min(1)));
      closeAt("r-a", min(30), "paused");
      appendEvent(cfg, { t: "resume", id: "r-a", at: T0 + min(110), sessionId: "s2" });
      closeAt("r-a", min(110) + sec(30));
      const sus = suspicious(store, cfg, readReceipts(cfg).values());
      expect(sus.map((x) => x.problem)).toEqual([expect.stringContaining("resuming")]);
      expect(sus[0]!.fix).toContain("amend r-a --from");
    });
  });

  describe("final estimate", () => {
    const base = receipt("r-a", 0); // baseline P50 10m, P80 30m, guess 20m

    test("composed from the baseline and coded adjustments, never typed", () => {
      expect(composeFinal(base, "p50", [])).toEqual({ basis: "p50", final: min(10), bound: min(30) });
      expect(composeFinal(base, "p50", [{ code: "build", ms: min(15) }])).toEqual({ basis: "p50", final: min(25), bound: min(45) });
      expect(composeFinal(base, "p80", [])).toEqual({ basis: "p80", final: min(30), bound: min(30) });
      expect(composeFinal(base, "p50", [{ code: "small-change", ms: -min(30) }]).final).toBe(min(1)); // floor
      expect(composeFinal({ ...base, baseline: null }, "p50", []).basis).toBe("guess");
    });

    test("adjustments are validated: known code, allowed direction", () => {
      appendEvent(cfg, base);
      expect(() => appendEvent(cfg, { t: "final", id: "r-a", at: T0, finalEstimate: min(25), basis: "p50", adjustments: [{ code: "build", ms: min(15) }] })).not.toThrow();
      expect(() => appendEvent(cfg, { t: "final", id: "r-a", at: T0, finalEstimate: min(5), basis: "p50", adjustments: [{ code: "build", ms: -min(5) }] })).toThrow("must be +");
      expect(() => appendEvent(cfg, { t: "final", id: "r-a", at: T0, finalEstimate: min(5), basis: "p50", adjustments: [{ code: "vibes" as never, ms: min(5) }] })).toThrow("unknown adjustment");
      expect(readReceipts(cfg).get("r-a")!.adjustments).toEqual([{ code: "build", ms: min(15) }]);
    });

    test("track record: guess factor and whether moving off the baseline helped; per-code score", () => {
      writeSession();
      // Actual 9 min engaged for each; guesses 20 min (×2.2 high); finals 30 (off baseline, worse) and 10 (= P50).
      for (const [id, at, fin, adj] of [["r-a", 1, 30, [{ code: "ci", ms: min(20) }]], ["r-b", 71, 10, []]] as const) {
        appendEvent(cfg, receipt(id, min(at)));
        appendEvent(cfg, { t: "final", id, at: T0 + min(at), finalEstimate: min(fin), basis: "p50", adjustments: [...adj] });
      }
      let states = readReceipts(cfg);
      for (const id of ["r-a", "r-b"]) {
        const [p] = provisional(store, cfg, [states.get(id)!], T0 + min(200), states.values());
        appendEvent(cfg, { t: "close", id, at: T0 + min(200), status: "done", actual: p!.actual });
      }
      states = readReceipts(cfg);
      const t = trackRecord(states.values(), "claude-opus-5-5");
      expect(t.n).toBe(2);
      expect(t.model).toBeNull(); // fewer than 3 for the model: pooled
      expect(t.adjusted).toBe(1);
      expect(t.worse).toBe(1);
      expect(t.guessFactor).toBeGreaterThan(1);
      const [ci] = scoreAdjustments(states.values());
      expect(ci).toEqual({ code: "ci", n: 1 }); // counted, not scored below MIN_CODE_N uses
    });
  });
});
