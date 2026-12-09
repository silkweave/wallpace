import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyRules, digest, projectDir, rulesDiff } from "../src/calibrate.ts";
import { defaultConfig } from "../src/config.ts";
import { ingest } from "../src/ingest.ts";
import { parseRules } from "../src/rules/engine.ts";
import { Store } from "../src/store/db.ts";
import { min, Trace } from "./helpers.ts";

let dir: string;
let cfg: ReturnType<typeof defaultConfig>;
let store: Store;
const CWD = "/work/my.project";
const RULES = `rules:\n  - { id: fix, kind: bugfix, any: ['\\bfix\\b'] }\n`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wallpace-calibrate-"));
  cfg = defaultConfig({ WALLPACE_HOME: join(dir, "home"), WALLPACE_TRANSCRIPTS: join(dir, "projects") });
  const proj = join(cfg.transcripts, projectDir(CWD));
  mkdirSync(proj, { recursive: true });
  mkdirSync(join(cfg.transcripts, "-other"), { recursive: true });
  writeFileSync(join(proj, "s1.jsonl"), new Trace("s1").prompt(0, "fix the parser").say(min(2)).prompt(min(30), "write the WPDIGEST docs").say(min(40)).jsonl());
  writeFileSync(join(cfg.transcripts, "-other", "s2.jsonl"), new Trace("s2").prompt(0, "unrelated OTHERPROJECT task").say(min(2)).jsonl());
  store = new Store(cfg.home);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("calibrate", () => {
  test("project dir matches Claude Code's naming", () => {
    expect(projectDir("/Users/me/projects/ai/wallpace")).toBe("-Users-me-projects-ai-wallpace");
    expect(projectDir(CWD)).toBe("-work-my-project");
  });

  test("digest is project-scoped, samples unclassified prompts and writes nothing", () => {
    const d = digest(cfg, parseRules(RULES), CWD);
    expect(d).toMatchObject({ files: 1, prompts: 2, byKind: { bugfix: 1, unclassified: 1 } });
    expect(d.samples).toEqual(["write the WPDIGEST docs"]);
    expect(digest(cfg, parseRules(RULES), CWD, { all: true }).samples).toContain("unrelated OTHERPROJECT task");
    expect(existsSync(join(cfg.home, "receipts.jsonl"))).toBe(false);
    for (const f of readdirSync(cfg.home)) expect(readFileSync(join(cfg.home, f)).includes("WPDIGEST")).toBe(false);
  });

  test("rules diff reports coverage and label changes; apply installs with a backup", () => {
    const candidate = join(dir, "candidate.yaml");
    writeFileSync(candidate, RULES + `  - { id: docs, kind: docs, any: ['\\bdocs\\b'] }\n`);
    const d = rulesDiff(cfg, store, parseRules(RULES), candidate);
    expect(d.chunks).toBe(3);
    expect(d.unclassified).toEqual({ current: 2, candidate: 1 });
    expect(d.transitions).toEqual([{ from: "unclassified", to: "docs", n: 1 }]);

    expect(applyRules(cfg, candidate)).toBeNull();
    writeFileSync(join(dir, "bad.yaml"), "rules:\n  - { id: x, kind: nope, any: ['x'] }\n");
    expect(() => applyRules(cfg, join(dir, "bad.yaml"))).toThrow("unknown kind");
    const backup = applyRules(cfg, candidate);
    expect(backup && existsSync(backup)).toBe(true);
    const next = defaultConfig({ WALLPACE_HOME: cfg.home, WALLPACE_TRANSCRIPTS: cfg.transcripts });
    expect(next.rulesPath).toBe(join(cfg.home, "rules.yaml"));
    ingest(store, next);
    expect(store.db.query<{ n: number }, []>("SELECT count(*) n FROM chunks WHERE kind = 'docs'").get()!.n).toBe(1);
  });
});
