import { describe, expect, test } from "bun:test";
import { clockValue } from "../src/baseline.ts";
import { markConcurrency, measureWindow } from "../src/clocks/chunks.ts";
import { cfg, chunksOf, clocks, min, sec, session, T0, Trace } from "./helpers.ts";

const h = (n: number) => n * 3_600_000;

describe("clocks", () => {
  test("human gap before a typed prompt counts as human_in_loop", () => {
    const t = new Trace().prompt(0).say(sec(10)).prompt(sec(100)).say(sec(110));
    const [c] = chunksOf(t);
    expect(clocks(c!)).toEqual({ wall: 110, agent: 20, wait: 0, human: 90, unobserved: 0 });
    expect(c!.turns).toBe(2);
    expect(c!.humanPrompts).toBe(2);
  });

  test("trap: parallel tool calls are unioned, not summed", () => {
    const t = new Trace().prompt(0)
      .tools(sec(5), [["a", "Bash", { command: "bun test" }], ["b", "Bash", { command: "sleep 30" }]])
      .result(sec(35), "b").result(sec(65), "a").say(sec(70));
    const [c] = chunksOf(t);
    expect(clocks(c!)).toEqual({ wall: 70, agent: 10, wait: 60, human: 0, unobserved: 0 });
    expect(c!.stepTime).toEqual({ test: 60_000, sleep: 30_000 });
  });

  test("trap: background shell ends at its notification, not its launch ack", () => {
    const t = new Trace().prompt(0)
      .tool(sec(10), "t1", "Bash", { command: "bun test", run_in_background: true })
      .result(sec(11), "t1", { toolUseResult: { backgroundTaskId: "b1" } })
      .say(sec(20)).notification(sec(600), "t1").say(sec(610));
    const [c] = chunksOf(t);
    expect(clocks(c!)).toEqual({ wall: 610, agent: 20, wait: 590, human: 0, unobserved: 0 });
  });

  test("trap: a background wait longer than the idle cap keeps the chunk engaged", () => {
    const t = new Trace().prompt(0)
      .tool(sec(10), "t1", "Bash", { command: "gh run watch 123", run_in_background: true })
      .result(sec(11), "t1", { toolUseResult: { backgroundTaskId: "b1" } })
      .say(sec(20)).notification(min(20), "t1").say(min(20) + sec(10));
    const chunks = chunksOf(t);
    expect(chunks).toHaveLength(1);
    expect(clocks(chunks[0]!)).toEqual({ wall: 1210, agent: 20, wait: 1190, human: 0, unobserved: 0 });
  });

  test("trap: background sub-agent span comes from its own transcript; parallelism > 1", () => {
    const main = new Trace("s").prompt(0)
      .tool(sec(2), "ag1", "Agent", { run_in_background: true, prompt: "go" })
      .result(sec(3), "ag1", { toolUseResult: { isAsync: true, status: "async_launched", agentId: "sub1" } })
      .say(sec(10)).notification(sec(305), "ag1").say(sec(315));
    const sub = new Trace("s", { cwd: "/work/project", gitBranch: "main" }, "sub1")
      .prompt(sec(4), "sub task").say(sec(60)).tool(sec(100), "r1", "Read", { file_path: "/x" }).result(sec(101), "r1").say(sec(300));
    const [c] = chunksOf(main, sub);
    expect(clocks(c!)).toEqual({ wall: 315, agent: 310, wait: 0, human: 0, unobserved: 5 });
    expect(c!.agentSummed).toBe(sec(316));
    expect(c!.parallelism).toBeCloseTo(316 / 310, 6);
    expect(c!.subagents).toBe(1);
    expect(c!.turns).toBe(2);
    expect(c!.humanPrompts).toBe(1);
  });

  test("trap: interactive approval is human time, even for a wait-category command", () => {
    const approved = { permissionDecision: { decision: "accept", source: "user_temporary" } };
    const t = new Trace().prompt(0)
      .tool(sec(5), "t1", "Bash", { command: "rm -rf build" }).result(sec(125), "t1", approved)
      .tool(sec(130), "t2", "Bash", { command: "bun test" }).result(sec(190), "t2", approved)
      .say(sec(200));
    const [c] = chunksOf(t);
    expect(clocks(c!)).toEqual({ wall: 200, agent: 20, wait: 0, human: 180, unobserved: 0 });
  });

  test("auto-approved rules are not human time", () => {
    const rule = { permissionDecision: { decision: "accept", source: "user_permanent", reasonType: "rule", ruleSource: "localSettings" } };
    const t = new Trace().prompt(0).tool(sec(5), "t1", "Bash", { command: "ls" }).result(sec(25), "t1", rule).say(sec(30));
    expect(clocks(chunksOf(t)[0]!)).toEqual({ wall: 30, agent: 30, wait: 0, human: 0, unobserved: 0 });
  });

  test("AskUserQuestion time is human time", () => {
    const t = new Trace().prompt(0).tool(sec(30), "q1", "AskUserQuestion", { questions: [] }).result(sec(330), "q1").say(sec(340));
    expect(clocks(chunksOf(t)[0]!)).toEqual({ wall: 340, agent: 40, wait: 0, human: 300, unobserved: 0 });
  });

  test("trap: overnight pause splits chunks and is not counted", () => {
    const t = new Trace().prompt(0).say(sec(60)).prompt(h(10)).say(h(10) + sec(30));
    const chunks = chunksOf(t);
    expect(chunks.map(clocks)).toEqual([
      { wall: 60, agent: 60, wait: 0, human: 0, unobserved: 0 },
      { wall: 30, agent: 30, wait: 0, human: 0, unobserved: 0 },
    ]);
  });

  test("trap: unanswered question left overnight is idle, not human time", () => {
    const t = new Trace().prompt(0).tool(sec(10), "q1", "AskUserQuestion", {}).result(h(10), "q1").say(h(10) + sec(5));
    const chunks = chunksOf(t);
    expect(chunks).toHaveLength(2);
    expect(clocks(chunks[0]!)).toEqual({ wall: 10, agent: 10, wait: 0, human: 0, unobserved: 0 });
    expect(chunks[1]!.wallEngaged).toBe(sec(5));
  });

  test("trap: missing Stop (session killed mid tool call) closes at the last event", () => {
    const t = new Trace().prompt(0).say(sec(10)).tool(sec(20), "t1", "Bash", { command: "bun test" });
    const [c] = chunksOf(t);
    expect(clocks(c!)).toEqual({ wall: 20, agent: 20, wait: 0, human: 0, unobserved: 0 });
    expect(c!.steps).toEqual({ test: 1 });
  });

  test("long foreground test run with no other events stays engaged as external wait", () => {
    const t = new Trace().prompt(0).tool(sec(10), "t1", "Bash", { command: "cd app && bun test" }).result(min(40), "t1").say(min(40) + sec(10));
    const chunks = chunksOf(t);
    expect(chunks).toHaveLength(1);
    expect(clocks(chunks[0]!)).toEqual({ wall: 2410, agent: 20, wait: 2390, human: 0, unobserved: 0 });
  });

  test("gap before a notification with no wait behind it is unobserved", () => {
    const t = new Trace().prompt(0)
      .tool(sec(5), "t1", "Bash", { command: "ls -la", run_in_background: true })
      .result(sec(6), "t1", { toolUseResult: { backgroundTaskId: "b1" } })
      .say(sec(10)).notification(sec(200), "t1").say(sec(210));
    expect(clocks(chunksOf(t)[0]!)).toEqual({ wall: 210, agent: 20, wait: 0, human: 0, unobserved: 190 });
  });

  test("gap before a peer message is peer wait: neither human time nor task time", () => {
    const t = new Trace().prompt(0).say(sec(10)).prompt(sec(70), "<peer msg>", { origin: { kind: "peer" }, isMeta: true }).say(sec(80));
    const [c] = chunksOf(t);
    expect(clocks(c!)).toEqual({ wall: 80, agent: 20, wait: 0, human: 0, unobserved: 0 });
    expect(c!.peerWait).toBe(sec(60));
    expect(clockValue("task_time", c!)).toBe(sec(20));
    expect(clockValue("wall_engaged", c!)).toBe(sec(80));
  });

  test("a peer gap covered by a sub-task window is delegated wait, not peer wait", () => {
    const t = new Trace().prompt(0).say(sec(10)).prompt(sec(70), "<peer msg>", { origin: { kind: "peer" }, isMeta: true }).say(sec(80));
    const w = measureWindow(session(t), cfg, T0, T0 + sec(80), [[T0 + sec(20), T0 + sec(60)]])!;
    expect(w.delegatedWait).toBe(sec(40));
    expect(w.peerWait).toBe(sec(20)); // 10-20 and 60-70: the parts no sub-task window covers
    expect(clockValue("task_time", w)).toBe(sec(60));
  });

  test("branch change at a prompt starts a new chunk", () => {
    const t = new Trace().prompt(0).say(sec(30));
    const t2 = new Trace("sess-1", { cwd: "/work/project", gitBranch: "feature" });
    t.lines.push(...t2.prompt(sec(60)).say(sec(90)).lines.map((l, i) => ({ ...l, uuid: `b-${i}` })));
    const chunks = chunksOf(t);
    expect(chunks.map(clocks)).toEqual([
      { wall: 60, agent: 30, wait: 0, human: 30, unobserved: 0 },
      { wall: 30, agent: 30, wait: 0, human: 0, unobserved: 0 },
    ]);
    expect(chunks[0]!.branchHash).not.toBe(chunks[1]!.branchHash);
  });

  test("streamed usage updates for one message count once (last wins)", () => {
    const t = new Trace().prompt(0)
      .say(sec(1), "a", { input_tokens: 100, output_tokens: 5 }, "m1")
      .say(sec(2), "b", { input_tokens: 100, output_tokens: 50 }, "m1")
      .say(sec(3), "c", { input_tokens: 7, output_tokens: 3 }, "m2");
    expect(chunksOf(t)[0]!.tokens).toEqual({ "claude-opus-5-5": { input: 107, output: 53, cacheRead: 0, cacheCreate: 0 } });
  });
});

describe("concurrency", () => {
  test("counts other sessions overlapping each chunk", () => {
    const a = chunksOf(new Trace("a").prompt(0).say(sec(600)))[0]!;
    const b = chunksOf(new Trace("b").prompt(sec(300)).say(sec(900)))[0]!;
    const c = chunksOf(new Trace("c").prompt(h(2)).say(h(2) + sec(60)))[0]!;
    markConcurrency([a, b, c]);
    expect([a.concurrentSessions, b.concurrentSessions, c.concurrentSessions]).toEqual([1, 1, 0]);
    expect(a.concurrencyAvg).toBeCloseTo(0.5);
    expect(b.concurrencyAvg).toBeCloseTo(0.5);
  });
});
