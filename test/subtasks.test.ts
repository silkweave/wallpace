import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { ingest } from "../src/ingest.ts";
import { appendEvent, isSelfClaimed, provisional, readReceipts, rollUp, scoreReceipts, teamEffort, type Receipt, type SubtaskDecl } from "../src/receipts.ts";
import { categorizeTool, isShellTool } from "../src/transcript/categorize.ts";
import { Store } from "../src/store/db.ts";
import { min, sec, T0, Trace } from "./helpers.ts";

let dir: string;
let cfg: ReturnType<typeof defaultConfig>;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wallpace-subtasks-"));
  cfg = defaultConfig({ WALLPACE_HOME: join(dir, "home"), WALLPACE_TRANSCRIPTS: join(dir, "projects") });
  mkdirSync(join(cfg.transcripts, "-work-project"), { recursive: true });
  store = new Store(cfg.home);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const peer = { origin: { kind: "peer" } };

/**
 * Lead s1: works 0 → 2 min, hands off, then idles until the worker's result arrives (peer prompt at 32 min) and
 * wraps up by 37 min. Worker s2: gets the hand-off at 5 min and works until 30 min.
 */
function writeTeam() {
  const lead = new Trace("s1").prompt(0, "build the feature").say(min(1)).say(min(2)).prompt(min(32), "worker done", peer).say(min(37));
  const worker = new Trace("s2").prompt(min(5), "take this part", peer).say(min(6)).say(min(15)).say(min(24)).say(min(30));
  writeFileSync(join(cfg.transcripts, "-work-project", "s1.jsonl"), lead.jsonl());
  writeFileSync(join(cfg.transcripts, "-work-project", "s2.jsonl"), worker.jsonl());
  ingest(store, cfg);
}

const receipt = (over: Partial<Receipt> = {}): Receipt => ({
  t: "receipt", v: 1, id: "r-lead", issuedAt: T0 + min(1), sessionId: "s1", scope: "build the feature", kind: "feature", kindSource: "explicit",
  size: "L", opener: "first", model: "claude-opus-5-5", clock: "task_time", unaidedGuess: min(60), predictedHumanPrompts: 1,
  baseline: { p50: min(20), p80: min(45), n: 50, key: "kind=feature", path: ["kind=feature"] }, ruleVersion: "x", dataCutoff: T0,
  ...over,
});

const subtask = (over: Partial<SubtaskDecl> = {}): SubtaskDecl => ({
  t: "subtask", v: 1, id: "r-sub", parent: "r-lead", at: T0 + min(2), scope: "build the worker part", kind: "feature", kindSource: "explicit",
  size: "M", clock: "task_time", unaidedGuess: min(20), predictedHumanPrompts: 1, ...over,
});

const claim = (at: number) => ({
  t: "claim" as const, id: "r-sub", at: T0 + at, sessionId: "s2", opener: "first" as const, model: "claude-opus-5-5",
  baseline: { p50: min(15), p80: min(30), n: 40, key: "kind=feature", path: ["kind=feature"] }, ruleVersion: "x", dataCutoff: T0,
});

describe("sub-tasks", () => {
  test("without sub-tasks the lead's window ends at its first idle gap", () => {
    writeTeam();
    appendEvent(cfg, receipt());
    const [p] = provisional(store, cfg, readReceipts(cfg).values(), T0 + min(60));
    expect(p!.actual?.end).toBe(T0 + min(2));
    expect(p!.settled).toBe(true);
  });

  test("an unclaimed sub-task keeps the parent open and has no window", () => {
    writeTeam();
    appendEvent(cfg, receipt());
    appendEvent(cfg, subtask());
    const states = readReceipts(cfg);
    expect(states.get("r-sub")!.claimed).toBe(false);
    const ps = provisional(store, cfg, states.values(), T0 + min(60));
    expect(ps.find((p) => p.state.receipt.id === "r-sub")).toMatchObject({ actual: null, settled: false });
    expect(ps.find((p) => p.state.receipt.id === "r-lead")!.settled).toBe(false);
  });

  test("a claimed sub-task bridges the parent's window; waiting counts as delegated, not idle", () => {
    writeTeam();
    appendEvent(cfg, receipt());
    appendEvent(cfg, subtask());
    appendEvent(cfg, claim(min(5) + sec(5)));
    appendEvent(cfg, { ...claim(min(6)), sessionId: "s3" }); // a second claim is ignored
    let states = readReceipts(cfg);
    const sub = states.get("r-sub")!;
    expect(sub.receipt.sessionId).toBe("s2");
    expect(sub.receipt.issuedAt).toBe(T0 + min(5) + sec(5));

    // The worker closes its sub-task right after finishing.
    const [c] = provisional(store, cfg, [sub], T0 + min(31), states.values());
    expect(c!.actual).toMatchObject({ start: T0 + min(5) + sec(5), end: T0 + min(30) });
    appendEvent(cfg, { t: "close", id: "r-sub", at: T0 + min(31), status: "done", actual: c!.actual });
    states = readReceipts(cfg);

    const [p] = provisional(store, cfg, [states.get("r-lead")!], T0 + min(60), states.values());
    const a = p!.actual!;
    expect(a.end).toBe(T0 + min(37));
    expect(a.wallEngaged).toBe(min(36)); // 1 → 37 min, hand-off gaps ≤ cap included
    expect(a.agentWork).toBe(min(6));
    expect(a.delegatedWait).toBe(min(30) - (min(5) + sec(5)));
    expect(a.humanInLoop).toBe(0); // the gap before the worker's message is not the user's
    expect(p!.settled).toBe(true);

    const e = rollUp(a, [states.get("r-sub")!.closed!.actual], "task_time");
    expect(e.elapsed).toBe(min(36));
    expect(e.subtasks).toBe(min(30) - (min(5) + sec(5)));
    expect(e.own + e.subtasks).toBe(e.total);
    // A strict hand-off: nobody works in parallel, and the pick-up latency is elapsed but not effort, so < 1.
    expect(e.own).toBe(e.elapsed - (a.delegatedWait ?? 0) - a.unobserved);
    expect(e.parallelism).toBeLessThan(1);

    // Sub-tasks score against the declarer's guess.
    const s = scoreReceipts([states.get("r-sub")!]);
    expect(s.n).toBe(1);
    expect(s.guess.a.medAbsLog).toBeCloseTo(Math.abs(Math.log((min(30) - min(5) - sec(5)) / min(20))), 6);
  });

  test("a self-claimed part: nested window ending at its close, no delegated credit, effort counted once", () => {
    // Lead s1 works 0 → 20 min with a 3 min wait on the user (6 → 9); worker s2 works 10 → 15 (after the wait,
    // so only the own part's span could have turned the user's wait into delegated time).
    let lead = new Trace("s1").prompt(0, "build the feature");
    for (let m = 1; m <= 6; m++) lead = lead.say(min(m));
    lead = lead.prompt(min(9), "yes, go on");
    for (let m = 10; m <= 20; m++) lead = lead.say(min(m));
    const worker = new Trace("s2").prompt(min(10), "take this part", peer).say(min(11)).say(min(15));
    writeFileSync(join(cfg.transcripts, "-work-project", "s1.jsonl"), lead.jsonl());
    writeFileSync(join(cfg.transcripts, "-work-project", "s2.jsonl"), worker.jsonl());
    ingest(store, cfg);
    appendEvent(cfg, receipt({ issuedAt: T0, windowFrom: T0 }));
    appendEvent(cfg, subtask());
    appendEvent(cfg, subtask({ id: "r-own", scope: "the lead's own part" }));
    appendEvent(cfg, claim(min(10)));
    appendEvent(cfg, { ...claim(min(4)), id: "r-own", sessionId: "s1", windowFrom: T0 + min(4) });
    let states = readReceipts(cfg);
    const own = states.get("r-own")!;
    expect(isSelfClaimed(own, states.values())).toBe(true);
    expect(isSelfClaimed(states.get("r-sub")!, states.values())).toBe(false);

    // Closing the own part ends its window at the close (the CLI sets windowTo), not at the chunk end.
    const [o] = provisional(store, cfg, [{ ...own, windowTo: T0 + min(12) }], T0 + min(12), states.values());
    expect(o!.actual).toMatchObject({ start: T0 + min(4), end: T0 + min(12) });
    expect(o!.actual!.humanInLoop).toBe(min(3));
    appendEvent(cfg, { t: "close", id: "r-own", at: T0 + min(12), status: "done", actual: o!.actual });
    const [w] = provisional(store, cfg, [states.get("r-sub")!], T0 + min(16), states.values());
    appendEvent(cfg, { t: "close", id: "r-sub", at: T0 + min(16), status: "done", actual: w!.actual });
    states = readReceipts(cfg);

    // The parent isn't cut by its own part's start, and the user's wait stays human, not delegated.
    const [p] = provisional(store, cfg, [states.get("r-lead")!], T0 + min(60), states.values());
    const a = p!.actual!;
    expect(a.end).toBe(T0 + min(20));
    expect(a.humanInLoop).toBe(min(3));
    expect(a.delegatedWait ?? 0).toBe(0);

    const all = [...states.values()];
    const kids = all.filter((c) => c.receipt.parent === "r-lead");
    const e = teamEffort(a, kids, all, (x) => x.closed?.actual ?? null, "task_time");
    const ownPart = states.get("r-own")!.closed!.actual!, part = states.get("r-sub")!.closed!.actual!;
    expect(e.selfWork).toBe(ownPart.wallEngaged - ownPart.humanInLoop);
    expect(e.subtasks).toBe(part.wallEngaged - part.humanInLoop); // the worker only
    expect(e.total).toBe(e.own + e.subtasks); // the own part is inside `own`, not added again
    expect(e.own).toBe(a.wallEngaged - a.humanInLoop);
  });

  test("events are validated", () => {
    expect(() => appendEvent(cfg, subtask({ parent: "not an id!" }))).toThrow("parent id");
    expect(() => appendEvent(cfg, subtask({ scope: "" }))).toThrow("scope");
    expect(() => appendEvent(cfg, { ...claim(0), sessionId: "bad id" })).toThrow("session id");
  });
});

test("shell tools: Bash and MCP shell runners from any server", () => {
  expect(isShellTool("Bash")).toBe(true);
  expect(isShellTool("mcp__host__shell_run")).toBe(true);
  expect(isShellTool("mcp__any_server__terminal_exec")).toBe(true);
  expect(isShellTool("mcp__host__shell_read")).toBe(false);
  expect(isShellTool("mcp__host__run")).toBe(false);
  expect(categorizeTool("mcp__host__shell_write", { command: "bun test" })).toBe("test");
});
