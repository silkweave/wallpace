import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, loadRules, originsPath } from "../src/config.ts";
import { ingest } from "../src/ingest.ts";
import {
  appendEvent, calibrate, combineActuals, composePathFinal, criticalPath, issueContext, provisional, readReceipts, remeasure, rollUp, scoreReceipts, suspicious,
  taskStart, trackRecord, windowFloor, deeperEffort, type Actual, type Receipt, type SubtaskDecl,
} from "../src/receipts.ts";
import { parseRules } from "../src/rules/engine.ts";
import { Store } from "../src/store/db.ts";
import { normalize } from "../src/transcript/normalize.ts";
import { min, sec, T0, Trace } from "./helpers.ts";

let dir: string;
let cfg: ReturnType<typeof defaultConfig>;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wallpace-fixes-"));
  cfg = defaultConfig({ WALLPACE_HOME: join(dir, "home"), WALLPACE_TRANSCRIPTS: join(dir, "projects") });
  mkdirSync(join(cfg.transcripts, "-work-project"), { recursive: true });
  store = new Store(cfg.home);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const write = (t: Trace) => writeFileSync(join(cfg.transcripts, "-work-project", `${t.sessionId}.jsonl`), t.jsonl());

const receipt = (id: string, at: number, over: Partial<Receipt> = {}): Receipt => ({
  t: "receipt", v: 1, id, issuedAt: T0 + at, sessionId: "s1", scope: "do the thing", kind: "feature", kindSource: "explicit",
  size: "M", opener: "first", model: "claude-opus-5-5", clock: "task_time", unaidedGuess: min(20), predictedHumanPrompts: 1,
  baseline: { p50: min(10), p80: min(30), n: 50, key: "kind=feature", path: ["kind=feature"] }, ruleVersion: "x", dataCutoff: T0,
  ...over,
});

const done = (id: string, actualMs: number, over: Partial<Receipt> = {}, final?: number): void => {
  appendEvent(cfg, receipt(id, 0, over));
  if (final) appendEvent(cfg, { t: "final", id, at: T0, finalEstimate: final, basis: "p50", adjustments: [] });
  const a: Actual = { start: T0, end: T0 + actualMs, wallEngaged: actualMs, agentWork: actualMs, externalWait: 0, humanInLoop: 0, unobserved: 0, humanPrompts: 1, turns: 1 };
  appendEvent(cfg, { t: "close", id, at: T0 + actualMs, status: "done", actual: a });
};

describe("peer messages without a structured origin", () => {
  const rec = (content: string, extra: Record<string, unknown> = {}) =>
    ({ type: "user", uuid: "u1", timestamp: new Date(T0).toISOString(), sessionId: "s1", message: { role: "user", content }, ...extra });
  const originOf = (r: unknown, rules = parseRules("rules: []", { peer_prompts: ["^\\s*<agent-msg\\b"] })) =>
    (normalize(r, { agentId: null, rules }).find((f) => f.t === "record") as { origin: string }).origin;

  test("local patterns mark them as peer; plain prompts stay human; a structured origin wins", () => {
    expect(originOf(rec('<agent-msg from="lead">take part B</agent-msg>'))).toBe("peer");
    expect(originOf(rec("please fix the parser"))).toBe("human");
    expect(originOf(rec("<agent-msg>x</agent-msg>", { origin: { kind: "human" } }))).toBe("human");
    expect(originOf(rec("<agent-msg>x</agent-msg>"), parseRules("rules: []"))).toBe("human"); // no patterns: no guessing
  });

  test("patterns come from <home>/origins.yaml and change the rules version (the index is rebuilt)", () => {
    const plain = loadRules(cfg);
    mkdirSync(cfg.home, { recursive: true });
    writeFileSync(originsPath(cfg), "peer_prompts:\n  - '^<agent-msg\\b'\n");
    const local = loadRules(cfg);
    expect(local.peerPrompts.length).toBe(1);
    expect(local.version).not.toBe(plain.version);
    writeFileSync(originsPath(cfg), "peer_prompts:\n  - '(a+)+'\n");
    expect(() => loadRules(cfg)).toThrow("peer_prompts[0]");
  });

  test("a peer reply is not the user's time: the wait before it stays in task time", () => {
    mkdirSync(cfg.home, { recursive: true });
    writeFileSync(originsPath(cfg), "peer_prompts:\n  - '^<agent-msg\\b'\n");
    write(new Trace("s1").prompt(0, "build it").say(min(2)).prompt(min(6), "<agent-msg>part B done</agent-msg>").say(min(8)));
    ingest(store, cfg);
    appendEvent(cfg, receipt("r-a", 0, { windowFrom: T0 }));
    const [p] = provisional(store, cfg, readReceipts(cfg).values(), T0 + min(30));
    expect(p!.actual).toMatchObject({ humanPrompts: 1, humanInLoop: 0, wallEngaged: min(8) });
  });
});

describe("window anchoring", () => {
  test("the window starts at the prompt that started the task, so it counts that prompt and the work before the call", () => {
    write(new Trace("s1").prompt(0, "fix the parser").say(min(3)).prompt(min(5), "also the lexer").say(min(10)));
    ingest(store, cfg);
    const start = taskStart(store, cfg, "s1", T0 + min(1));
    expect(start).toBe(T0);
    appendEvent(cfg, receipt("r-a", min(1), { windowFrom: start }));
    const [p] = provisional(store, cfg, readReceipts(cfg).values(), T0 + min(40));
    expect(p!.actual).toMatchObject({ start: T0, humanPrompts: 2 });
  });

  test("a second task in the same stretch starts after the first one's start, and is 'later'", () => {
    write(new Trace("s1").prompt(0, "fix the parser").say(min(3)).prompt(min(5), "next: the lexer").say(min(10)));
    ingest(store, cfg);
    appendEvent(cfg, receipt("r-a", min(1), { windowFrom: T0 }));
    const states = readReceipts(cfg);
    const floor = windowFloor(states.values(), "s1", T0 + min(6));
    expect(taskStart(store, cfg, "s1", T0 + min(6), floor)).toBe(T0 + min(5));
    expect(issueContext(store, "s1", T0 + min(6), states.values()).opener).toBe("later");
    // The prompt at 0 already belongs to r-a: a receipt issued before the next prompt starts now.
    expect(taskStart(store, cfg, "s1", T0 + min(4), floor)).toBe(T0 + min(4));
  });

  test("no anchoring across an idle gap", () => {
    write(new Trace("s1").prompt(0, "fix the parser").say(min(3)));
    ingest(store, cfg);
    expect(taskStart(store, cfg, "s1", T0 + min(40))).toBe(T0 + min(40));
  });
});

describe("issued forecasts are frozen", () => {
  test("the first final is the forecast; later ones are replans; a final after close is never scored", () => {
    appendEvent(cfg, receipt("r-a", 0));
    appendEvent(cfg, { t: "final", id: "r-a", at: T0, finalEstimate: min(10), basis: "p50", adjustments: [] });
    appendEvent(cfg, { t: "final", id: "r-a", at: T0 + min(1), finalEstimate: min(25), basis: "p50", adjustments: [], replan: true });
    appendEvent(cfg, { t: "final", id: "r-a", at: T0 + min(2), finalEstimate: min(40) }); // a stray second final
    const st = readReceipts(cfg).get("r-a")!;
    expect(st.finalEstimate).toBe(min(10));
    expect(st.finalBasis).toBe("p50");
    expect(st.replans.map((r) => r.finalEstimate)).toEqual([min(25), min(40)]);
  });

  test("retired adjustment codes can't be issued any more but old events still read", () => {
    appendEvent(cfg, receipt("r-a", 0));
    expect(() => appendEvent(cfg, { t: "final", id: "r-a", at: T0, finalEstimate: min(15), adjustments: [{ code: "browser", ms: min(5) }] })).toThrow("unknown adjustment");
    writeFileSync(join(cfg.home, "receipts.jsonl"), JSON.stringify(receipt("r-b", 0)) + "\n" + JSON.stringify({ t: "final", id: "r-b", at: T0, finalEstimate: min(15), basis: "p50", adjustments: [{ code: "browser", ms: min(5) }] }) + "\n", { flag: "a" });
    expect(readReceipts(cfg).get("r-b")!.adjustments[0]!.code).toBe("browser");
  });
});

describe("scoring", () => {
  test("pairs are scored on common rows, with bias, wins and status counts; prompts count exactly", () => {
    done("r-a", min(5), {}, min(10));
    done("r-b", min(20)); // no final: in the guess pair, not in the final pair
    appendEvent(cfg, receipt("r-c", 0)); // open
    appendEvent(cfg, { t: "exclude", id: "r-b", at: T0, reason: "test" });
    let s = scoreReceipts(readReceipts(cfg).values());
    expect(s.n).toBe(1);
    expect(s.status).toMatchObject({ issued: 3, open: 1, done: 2, excluded: { test: 1 } });
    appendEvent(cfg, { t: "include", id: "r-b", at: T0 });
    s = scoreReceipts(readReceipts(cfg).values());
    expect(s.guess.n).toBe(2);
    expect(s.final.n).toBe(1);
    expect(s.final.a.bias).toBeCloseTo(Math.log(10 / 5), 6); // too high
    expect(s.prompts).toEqual({ n: 2, medAbsErr: 0, exact: 2 });
    expect(s.p80.width).toBeCloseTo((30 / 5 + 30 / 20) / 2, 6);
  });

  test("track record ignores minute rounding and computes the calibrated guess from ≥ 3 receipts", () => {
    done("r-a", min(2), {}, min(10) - sec(30)); // typed 9.5 vs P50 10: not moved
    done("r-b", min(4), { unaidedGuess: min(40) });
    let t = trackRecord(readReceipts(cfg).values(), "claude-opus-5-5");
    expect(t.adjusted).toBe(0);
    expect(calibrate(min(30), t)).toBeUndefined(); // only 2 receipts
    done("r-c", min(10), { unaidedGuess: min(50) });
    t = trackRecord(readReceipts(cfg).values(), "claude-opus-5-5");
    expect(t.guessFactor).toBeCloseTo(10, 6); // guess/actual 10, 10, 5: median 10
    expect(calibrate(min(30), t)).toBe(Math.round(min(30) / t.guessFactor));
  });
});

describe("team accounting", () => {
  const sub = (id: string, over: Partial<SubtaskDecl> = {}): SubtaskDecl => ({
    t: "subtask", v: 1, id, parent: "r-lead", at: T0 + min(2), scope: "a part", kind: "feature", kindSource: "explicit",
    size: "M", clock: "task_time", unaidedGuess: min(20), predictedHumanPrompts: 0, ...over,
  });

  test("critical path follows `after`; roll-up counts unmeasured sub-tasks", () => {
    appendEvent(cfg, receipt("r-lead", min(1)));
    appendEvent(cfg, sub("r-s1", { finalEstimate: min(8) }));
    appendEvent(cfg, sub("r-s2", { finalEstimate: min(5) }));
    appendEvent(cfg, sub("r-s3", { finalEstimate: min(6), after: "r-s1" }));
    expect(criticalPath("r-lead", readReceipts(cfg).values())).toBe(min(14));
    const a: Actual = { start: 0, end: min(10), wallEngaged: min(10), agentWork: min(10), externalWait: 0, humanInLoop: 0, unobserved: 0, humanPrompts: 0, turns: 0 };
    expect(rollUp(a, [a, null], "task_time")).toMatchObject({ unmeasured: 1, total: min(20) });
  });

  test("serial slots queue for the shared resource in the order parts become ready", () => {
    appendEvent(cfg, receipt("r-lead", min(1)));
    appendEvent(cfg, sub("r-a", { finalEstimate: min(12), serial: min(2) })); // ready for the slot at 10
    appendEvent(cfg, sub("r-b", { finalEstimate: min(12), serial: min(2) })); // ready at 10, slot 12-14
    appendEvent(cfg, sub("r-c", { finalEstimate: min(5), serial: min(1) })); // ready at 4, slot 4-5
    expect(criticalPath("r-lead", readReceipts(cfg).values())).toBe(min(14));
    // A part after r-c, with its own slot: ready at 5 + 6 = 11, queues behind r-a and r-b (until 14), done at 16.
    appendEvent(cfg, sub("r-d", { finalEstimate: min(8), serial: min(2), after: "r-c" }));
    expect(criticalPath("r-lead", readReceipts(cfg).values())).toBe(min(16));
  });

  test("a team final from the critical path: bound over the sub-tasks' P80s, not counted as moving off the baseline", () => {
    appendEvent(cfg, receipt("r-lead", min(1)));
    expect(composePathFinal("r-lead", readReceipts(cfg).values(), [])).toBeNull();
    const bl = (p50: number, p80: number) => ({ p50, p80, n: 10, key: "k", path: ["k"] });
    appendEvent(cfg, sub("r-a", { finalEstimate: min(10), baseline: bl(min(10), min(25)) }));
    appendEvent(cfg, sub("r-b", { finalEstimate: min(6), baseline: bl(min(6), min(12)), after: "r-a" }));
    const c = composePathFinal("r-lead", readReceipts(cfg).values(), [{ code: "ci", ms: min(4) }])!;
    expect(c).toEqual({ basis: "path", final: min(20), bound: min(41) });
  });

  test("a serial slot longer than the estimate is refused", () => {
    expect(() => appendEvent(cfg, sub("r-x", { finalEstimate: min(5), serial: min(6) }))).toThrow();
  });

  test("a paused sub-task's pause is not delegated credit: only its windows count", () => {
    // Lead s1 active 0-3 and 40-45; worker s2 works 4-10, pauses, resumes 30-38.
    write(new Trace("s1").prompt(0, "lead").say(min(3)).prompt(min(40), "wrap up").say(min(45)));
    write(new Trace("s2").prompt(min(4), "part").say(min(10)).prompt(min(30), "continue part").say(min(38)));
    ingest(store, cfg);
    appendEvent(cfg, receipt("r-lead", min(1), { windowFrom: T0 }));
    appendEvent(cfg, sub("r-s1"));
    appendEvent(cfg, { t: "claim", id: "r-s1", at: T0 + min(4), sessionId: "s2", opener: "first", model: null, baseline: null, ruleVersion: "x", dataCutoff: T0 });
    let states = readReceipts(cfg);
    const [w1] = provisional(store, cfg, [states.get("r-s1")!], T0 + min(29), states.values());
    appendEvent(cfg, { t: "close", id: "r-s1", at: T0 + min(29), status: "paused", actual: w1!.actual });
    appendEvent(cfg, { t: "resume", id: "r-s1", at: T0 + min(30), sessionId: "s2" });
    states = readReceipts(cfg);
    const [w2] = provisional(store, cfg, [states.get("r-s1")!], T0 + min(60), states.values());
    expect(w2!.actual!.windows!.map((w) => [w.start - T0, w.end - T0])).toEqual([[min(4), min(10)], [min(30), min(38)]]);
    appendEvent(cfg, { t: "close", id: "r-s1", at: T0 + min(60), status: "done", actual: w2!.actual });
    states = readReceipts(cfg);
    const [lead] = provisional(store, cfg, [states.get("r-lead")!], T0 + min(60), states.values());
    // The worker's 20-min pause breaks the team's work: the lead's window takes the first worker window (4-10)
    // as delegated and ends there; before, the envelope 4-38 credited the pause too.
    expect(lead!.actual!.delegatedWait).toBe(min(6));
    expect(lead!.actual!.end).toBe(T0 + min(10));
  });

  test("a closed parent is re-measured when a sub-task changes", () => {
    write(new Trace("s1").prompt(0, "lead").say(min(3)).prompt(min(20), "wrap").say(min(22)));
    write(new Trace("s2").prompt(min(4), "part").say(min(18)));
    ingest(store, cfg);
    appendEvent(cfg, receipt("r-lead", min(1), { windowFrom: T0 }));
    appendEvent(cfg, sub("r-s1"));
    appendEvent(cfg, { t: "claim", id: "r-s1", at: T0 + min(10), sessionId: "s2", opener: "first", model: null, baseline: null, ruleVersion: "x", dataCutoff: T0 });
    let states = readReceipts(cfg);
    const [w] = provisional(store, cfg, [states.get("r-s1")!], T0 + min(19), states.values());
    appendEvent(cfg, { t: "close", id: "r-s1", at: T0 + min(19), status: "done", actual: w!.actual });
    states = readReceipts(cfg);
    const [p] = provisional(store, cfg, [states.get("r-lead")!], T0 + min(60), states.values());
    appendEvent(cfg, { t: "close", id: "r-lead", at: T0 + min(60), status: "done", actual: p!.actual });
    const before = readReceipts(cfg).get("r-lead")!.closed!.actual!.delegatedWait ?? 0;
    // The worker's claim was late: amend it back to the hand-off, then refresh the parent.
    states = readReceipts(cfg);
    const child = { ...states.get("r-s1")!, windowStart: T0 + min(4) };
    appendEvent(cfg, { t: "amend", id: "r-s1", at: T0 + min(61), from: T0 + min(4), actual: remeasure(store, cfg, child, [...states.values()].map((s) => (s.receipt.id === "r-s1" ? child : s))) });
    states = readReceipts(cfg);
    const parent = states.get("r-lead")!;
    const actual = remeasure(store, cfg, { ...parent, windowTo: parent.closed!.actual!.end }, states.values());
    appendEvent(cfg, { t: "remeasure", id: "r-lead", at: T0 + min(62), actual });
    const after = readReceipts(cfg).get("r-lead")!.closed!.actual!.delegatedWait ?? 0;
    expect(after).toBeGreaterThan(before);
  });

  test("combined actuals keep their windows apart", () => {
    const a = (s: number, e: number, id: string): Actual => ({ start: s, end: e, wallEngaged: e - s, agentWork: e - s, externalWait: 0, humanInLoop: 0, unobserved: 0, humanPrompts: 0, turns: 0, windows: [{ sessionId: id, start: s, end: e }] });
    expect(combineActuals([a(0, 10, "x"), a(100, 110, "y")])!.windows).toEqual([{ sessionId: "x", start: 0, end: 10 }, { sessionId: "y", start: 100, end: 110 }]);
  });
});

describe("suspicious", () => {
  test("talk before the task's prompt is not flagged", () => {
    write(new Trace("s1").prompt(0, "what do you think?").say(min(6)).prompt(min(7), "ok, build it").say(min(9)));
    ingest(store, cfg);
    appendEvent(cfg, receipt("r-a", min(8)));
    const states = readReceipts(cfg);
    const [p] = provisional(store, cfg, states.values(), T0 + min(40));
    appendEvent(cfg, { t: "close", id: "r-a", at: T0 + min(40), status: "done", actual: p!.actual });
    expect(suspicious(store, cfg, readReceipts(cfg).values())).toEqual([]);
  });

  test("flags work in the same stretch before the window started", () => {
    write(new Trace("s1").prompt(0, "fix the parser").say(min(4)).say(min(8)).say(min(10)));
    ingest(store, cfg);
    appendEvent(cfg, receipt("r-a", min(8))); // opened late, no anchoring (old receipt)
    const states = readReceipts(cfg);
    const [p] = provisional(store, cfg, states.values(), T0 + min(40));
    appendEvent(cfg, { t: "close", id: "r-a", at: T0 + min(40), status: "done", actual: p!.actual });
    const sus = suspicious(store, cfg, readReceipts(cfg).values());
    expect(sus.map((x) => x.problem)).toEqual([expect.stringContaining("before the window started")]);
  });

  test("an earlier receipt's own window doesn't count as work before the next one", () => {
    write(new Trace("s1").prompt(0, "fix the parser").say(min(4)).say(min(8)).prompt(min(9), "next").say(min(12)));
    ingest(store, cfg);
    appendEvent(cfg, receipt("r-a", 0, { windowFrom: T0 }));
    let states = readReceipts(cfg);
    let [p] = provisional(store, cfg, [states.get("r-a")!], T0 + min(8) + sec(10), states.values());
    appendEvent(cfg, { t: "close", id: "r-a", at: T0 + min(8) + sec(10), status: "done", actual: { ...p!.actual!, end: T0 + min(8), windows: [{ sessionId: "s1", start: T0, end: T0 + min(8) }] } });
    appendEvent(cfg, receipt("r-b", min(9) + sec(30), { windowFrom: T0 + min(9) + sec(30) }));
    states = readReceipts(cfg);
    [p] = provisional(store, cfg, [states.get("r-b")!], T0 + min(40), states.values());
    appendEvent(cfg, { t: "close", id: "r-b", at: T0 + min(40), status: "done", actual: p!.actual });
    expect(suspicious(store, cfg, readReceipts(cfg).values())).toEqual([]);
  });

  test("a close right after a resume is not flagged again once amended", () => {
    write(new Trace("s1").prompt(0, "x").say(min(9)));
    write(new Trace("s2").prompt(min(100), "continue").say(min(110)));
    ingest(store, cfg);
    appendEvent(cfg, receipt("r-a", 0, { windowFrom: T0 }));
    let states = readReceipts(cfg);
    let [p] = provisional(store, cfg, states.values(), T0 + min(30));
    appendEvent(cfg, { t: "close", id: "r-a", at: T0 + min(30), status: "paused", actual: p!.actual });
    appendEvent(cfg, { t: "resume", id: "r-a", at: T0 + min(110), sessionId: "s2" });
    states = readReceipts(cfg);
    [p] = provisional(store, cfg, states.values(), T0 + min(110) + sec(30));
    appendEvent(cfg, { t: "close", id: "r-a", at: T0 + min(110) + sec(30), status: "done", actual: p!.actual });
    expect(suspicious(store, cfg, readReceipts(cfg).values()).some((x) => x.problem.includes("resuming"))).toBe(true);
    appendEvent(cfg, { t: "amend", id: "r-a", at: T0 + min(111), from: T0 + min(100), actual: null });
    expect(suspicious(store, cfg, readReceipts(cfg).values()).some((x) => x.problem.includes("resuming"))).toBe(false);
  });
});

describe("planned receipts and delete", () => {
  test("a planned receipt runs no clock until start; start anchors to the go prompt", () => {
    write(new Trace("s1").prompt(0, "prepare four tasks").say(min(5)).prompt(min(8), "go").say(min(14)));
    ingest(store, cfg);
    appendEvent(cfg, receipt("r-p", min(2), { planned: true }));
    let states = readReceipts(cfg);
    expect(states.get("r-p")!.planned).toBe(true);
    const [p0] = provisional(store, cfg, states.values(), T0 + min(7));
    expect(p0).toMatchObject({ actual: null, settled: false });
    expect(issueContext(store, "s1", T0 + min(3), states.values()).opener).toBe("first"); // planned doesn't count
    expect(() => appendEvent(cfg, receipt("r-q", min(2), { planned: true, windowFrom: T0 }))).toThrow("planned");
    const from = taskStart(store, cfg, "s1", T0 + min(9), windowFloor(states.values(), "s1", T0 + min(9)));
    expect(from).toBe(T0 + min(8));
    appendEvent(cfg, { t: "start", id: "r-p", at: T0 + min(9), sessionId: "s1", windowFrom: from });
    states = readReceipts(cfg);
    const [p] = provisional(store, cfg, states.values(), T0 + min(40));
    expect(p!.actual).toMatchObject({ start: T0 + min(8), wallEngaged: min(6), humanPrompts: 1 });
  });

  test("delete removes a receipt and its sub-tasks from everything; later events are ignored", () => {
    appendEvent(cfg, receipt("r-a", 0));
    appendEvent(cfg, { t: "subtask", v: 1, id: "r-s", parent: "r-a", at: T0, scope: "part", kind: "feature", kindSource: "explicit", size: "M", clock: "task_time", unaidedGuess: min(5), predictedHumanPrompts: 0 });
    appendEvent(cfg, receipt("r-b", min(1)));
    appendEvent(cfg, { t: "delete", id: "r-a", at: T0 + min(2) });
    appendEvent(cfg, { t: "final", id: "r-a", at: T0 + min(3), finalEstimate: min(9) });
    const states = readReceipts(cfg);
    expect([...states.keys()]).toEqual(["r-b"]);
    expect(scoreReceipts(states.values()).status.issued).toBe(1);
  });
});

describe("nested teams", () => {
  test("a worker can split its part; effort counts each level's own time once", () => {
    // Lead s1: 0-2 hand-off, waits, 30-32 wrap-up. Worker s2: 3-6 own work, waits on s3, 25-28 integrates.
    // Helper s3: 7-24.
    write(new Trace("s1").prompt(0, "batch").say(min(2)).prompt(min(30), "A done", { origin: { kind: "peer" } }).say(min(32)));
    write(new Trace("s2").prompt(min(3), "part A", { origin: { kind: "peer" } }).say(min(6)).prompt(min(25), "A1 done", { origin: { kind: "peer" } }).say(min(28)));
    write(new Trace("s3").prompt(min(7), "part A1", { origin: { kind: "peer" } }).say(min(12)).say(min(18)).say(min(24)));
    ingest(store, cfg);
    const decl = (id: string, parent: string, at: number): SubtaskDecl => ({ t: "subtask", v: 1, id, parent, at: T0 + at, scope: id, kind: "feature", kindSource: "explicit", size: "M", clock: "task_time", unaidedGuess: min(10), predictedHumanPrompts: 0 });
    const claim = (id: string, sessionId: string, at: number) => ({ t: "claim" as const, id, at: T0 + at, sessionId, opener: "first" as const, model: null, baseline: null, ruleVersion: "x", dataCutoff: T0, windowFrom: T0 + at });
    appendEvent(cfg, receipt("r-m", min(1), { windowFrom: T0 }));
    appendEvent(cfg, decl("r-a", "r-m", min(1)));
    appendEvent(cfg, claim("r-a", "s2", min(3)));
    appendEvent(cfg, decl("r-a1", "r-a", min(6)));
    appendEvent(cfg, claim("r-a1", "s3", min(7)));
    const closeNow = (id: string, at: number) => {
      const states = readReceipts(cfg);
      const [p] = provisional(store, cfg, [states.get(id)!], T0 + at, states.values());
      appendEvent(cfg, { t: "close", id, at: T0 + at, status: "done", actual: p!.actual });
    };
    closeNow("r-a1", min(24) + sec(1));
    closeNow("r-a", min(28) + sec(1));
    closeNow("r-m", min(60));
    const states = [...readReceipts(cfg).values()];
    const act = (s: (typeof states)[number]) => s.closed?.actual ?? null;
    const m = states.find((s) => s.receipt.id === "r-m")!;
    const kids = states.filter((s) => s.receipt.parent === "r-m");
    const e = rollUp(act(m)!, kids.map(act), "task_time", deeperEffort("r-m", states, act, "task_time"));
    const a = act(states.find((s) => s.receipt.id === "r-a")!)!;
    expect(a.delegatedWait).toBeGreaterThan(min(15)); // the worker waited on its helper
    expect(e.elapsed).toBe(min(32));
    // Effort: lead 4m own (0-2, 30-32) + worker 6m own (3-6, 25-28) + helper 17m (7-24).
    expect(e.total).toBe(min(4) + min(6) + min(17));
    expect(e.unmeasured).toBe(0);
  });
});
