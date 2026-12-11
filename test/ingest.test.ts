import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { ingest, listTranscripts } from "../src/ingest.ts";
import { parseRules } from "../src/rules/engine.ts";
import { Store } from "../src/store/db.ts";
import { checkRow } from "../src/store/schema.ts";
import { min, sec, Trace } from "./helpers.ts";

let dir: string;
let cfg: ReturnType<typeof defaultConfig>;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wallpace-test-"));
  cfg = defaultConfig({ WALLPACE_HOME: join(dir, "home"), WALLPACE_TRANSCRIPTS: join(dir, "projects") });
  mkdirSync(join(cfg.transcripts, "-work-project"), { recursive: true });
  store = new Store(cfg.home);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const chunkRows = () => store.db.query<any, []>("SELECT * FROM chunks ORDER BY session_id, idx").all();

describe("ingest", () => {
  test("reads main and sub-agent transcripts and chunks the session", () => {
    const main = new Trace("s1").prompt(0).tool(sec(2), "ag1", "Agent", {}).result(sec(100), "ag1").say(sec(110));
    const sub = new Trace("s1", {}, "sub1").prompt(sec(3), "task").say(sec(90));
    const proj = join(cfg.transcripts, "-work-project");
    writeFileSync(join(proj, "s1.jsonl"), main.jsonl());
    mkdirSync(join(proj, "s1", "subagents"), { recursive: true });
    writeFileSync(join(proj, "s1", "subagents", "agent-sub1.jsonl"), sub.jsonl());

    const stats = ingest(store, cfg);
    expect(stats).toMatchObject({ files: 2, changed: 2, badLines: 0, sessions: 1, chunks: 1 });
    const [c] = chunkRows();
    expect(c).toMatchObject({ session_id: "s1", wall_engaged: sec(110), subagents: 1 });
    // main is blocked on the foreground Agent call from 2 s to 100 s: its own work is 12 s, plus 87 s of sub-agent
    expect(c.agent_summed).toBe(sec(12) + sec(87));
  });

  test("incremental: skips unchanged files, holds back a partial line, resumes at the cursor", () => {
    const path = join(cfg.transcripts, "-work-project", "s1.jsonl");
    const t = new Trace("s1").prompt(0).say(sec(10));
    writeFileSync(path, t.jsonl());
    ingest(store, cfg);
    expect(ingest(store, cfg).changed).toBe(0);

    const more = new Trace("s1").prompt(sec(60), "next").say(sec(70)).jsonl().replaceAll("s1-main-", "x-");
    const cut = more.indexOf("\n") + 20; // first new record complete, second one half-written
    appendFileSync(path, more.slice(0, cut));
    const partial = ingest(store, cfg);
    expect(partial).toMatchObject({ changed: 1, badLines: 0 });
    expect(chunkRows()[0].wall_engaged).toBe(sec(60));

    appendFileSync(path, more.slice(cut));
    ingest(store, cfg);
    expect(chunkRows()[0]).toMatchObject({ wall_engaged: sec(70), turns: 2 });
    expect(store.db.query<any, []>("SELECT count(*) n FROM records").get().n).toBe(4);
  });

  test("a truncated or rewritten file is dropped and re-read", () => {
    const path = join(cfg.transcripts, "-work-project", "s1.jsonl");
    writeFileSync(path, new Trace("s1").prompt(0).say(sec(10)).prompt(sec(20)).say(sec(300)).jsonl());
    ingest(store, cfg);
    expect(chunkRows()[0].wall_engaged).toBe(sec(300));
    writeFileSync(path, new Trace("s1").prompt(0).say(sec(5)).jsonl());
    expect(ingest(store, cfg).reset).toBe(1);
    expect(chunkRows()).toHaveLength(1);
    expect(chunkRows()[0].wall_engaged).toBe(sec(5));
  });
});

describe("issue-time labels", () => {
  const rulesA = parseRules(`ignore: ['^/clear$']\nrules:\n  - { id: fix, kind: bugfix, any: ['\\bfix\\b'] }\n  - { id: add, kind: feature, any: ['\\badd\\b'] }`);
  const rulesB = parseRules(`rules:\n  - { id: fix2, kind: refactor, any: ['\\bfix\\b'] }`);

  test("a chunk takes the label of its first task prompt, and its first main model", () => {
    const path = join(cfg.transcripts, "-work-project", "s1.jsonl");
    writeFileSync(path, new Trace("s1").prompt(0, "/clear").prompt(sec(1), "fix the parser").say(sec(10)).prompt(sec(20), "now add a flag").say(sec(30))
      .notification(min(60), "t9").say(min(61)).jsonl());
    ingest(store, cfg, undefined, rulesA);
    const [first, second] = chunkRows();
    expect(first).toMatchObject({ kind: "bugfix", size: "S", model: "claude-opus-5-5" });
    expect(JSON.parse(first.features)).toEqual({ fix: 1, "len.S": 1 });
    // started by a notification: no task prompt, no forecast key
    expect(second).toMatchObject({ kind: null, size: null, features: null });
  });

  test("changing the rules rebuilds the index from transcripts", () => {
    writeFileSync(join(cfg.transcripts, "-work-project", "s1.jsonl"), new Trace("s1").prompt(0, "fix it").say(sec(10)).jsonl());
    ingest(store, cfg, undefined, rulesA);
    expect(chunkRows()[0].kind).toBe("bugfix");
    expect(ingest(store, cfg, undefined, rulesA).changed).toBe(0);
    expect(ingest(store, cfg, undefined, rulesB).changed).toBe(1);
    expect(chunkRows()[0].kind).toBe("refactor");
    expect(store.getMeta("rule_version")).toBe(rulesB.version);
  });
});

describe("privacy", () => {
  test("allowlist rejects unknown columns and free text", () => {
    expect(() => checkRow("records", { prompt: "hello" })).toThrow("not in allowlist");
    expect(() => checkRow("steps", { name: "rm -rf / please" })).toThrow("not an id");
    expect(() => checkRow("records", { project_hash: "/Users/me/secret" })).toThrow("not a hash");
    expect(() => checkRow("chunks", { tokens: { "a b": 1 } })).toThrow("key not id-like");
  });

  test("leak test: a planted marker never reaches the store", () => {
    const M = "WPLEAKMARKER7f3a";
    const proj = join(cfg.transcripts, `-Users-me-${M}`);
    mkdirSync(join(proj, "s1", "subagents"), { recursive: true });
    const base = { cwd: `/Users/me/${M}`, gitBranch: `feature/${M}` };
    const t = new Trace("s1", base)
      .prompt(0, `please fix ${M}`)
      .say(sec(1), `thinking about ${M}`)
      .tool(sec(2), "t1", "Bash", { command: `bun test ${M}`, description: M })
      .result(sec(9), "t1", { toolUseResult: { stdout: M, stderr: M } }, `output ${M}`)
      .tool(sec(10), "t2", "Edit", { file_path: `/Users/me/${M}/a.ts`, old_string: M, new_string: M })
      .result(sec(11), "t2", {}, M)
      .notification(sec(20), "t1")
      .prompt(sec(30), `peer says ${M}`, { origin: { kind: "peer" }, isMeta: true });
    const extras = [
      { type: "ai-title", aiTitle: M, sessionId: "s1" },
      { type: "custom-title", customTitle: M, sessionId: "s1" },
      { type: "last-prompt", lastPrompt: M, sessionId: "s1" },
      { type: "queue-operation", operation: "enqueue", content: M, timestamp: new Date().toISOString(), sessionId: "s1" },
      { type: "attachment", attachment: { type: "file", content: M }, uuid: "att", timestamp: new Date().toISOString(), sessionId: "s1", cwd: base.cwd },
      { type: "system", subtype: "local_command", content: M, uuid: "sys", timestamp: new Date().toISOString(), sessionId: "s1", cwd: base.cwd, gitBranch: base.gitBranch },
      { type: "summary", summary: M, leafUuid: "x" },
    ];
    writeFileSync(join(proj, "s1.jsonl"), t.jsonl() + extras.map((e) => JSON.stringify(e)).join("\n") + "\n");
    writeFileSync(join(proj, "s1", "subagents", "agent-sub1.jsonl"), new Trace("s1", base, "sub1").prompt(sec(3), M).say(sec(4), M).jsonl());

    const stats = ingest(store, cfg);
    expect(stats.chunks).toBeGreaterThan(0);
    // the prompt was classified (so its text went through the rules engine) and only the label was kept
    expect(chunkRows()[0].kind).toBe("bugfix");
    store.close();
    for (const f of readdirSync(cfg.home)) {
      const bytes = readFileSync(join(cfg.home, f));
      expect({ file: f, leaked: bytes.includes(M) || bytes.includes(Buffer.from(M, "utf16le")) }).toEqual({ file: f, leaked: false });
    }
    store = new Store(cfg.home);
  });
});

describe("unreadable transcript root", () => {
  test("a root the sandbox hides yields no files and no throw", () => {
    const root = mkdtempSync(join(tmpdir(), "wp-noread-"));
    mkdirSync(join(root, "p"));
    writeFileSync(join(root, "p", "s.jsonl"), "{}\n");
    chmodSync(root, 0o000);
    try {
      expect(listTranscripts(root)).toEqual([]);
    } finally {
      chmodSync(root, 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("defaultConfig reads transcripts from CLAUDE_CONFIG_DIR when set", () => {
    expect(defaultConfig({ CLAUDE_CONFIG_DIR: "/x/cfg" }).transcripts).toBe("/x/cfg/projects");
    expect(defaultConfig({ WALLPACE_TRANSCRIPTS: "/t", CLAUDE_CONFIG_DIR: "/x/cfg" }).transcripts).toBe("/t");
  });
});
