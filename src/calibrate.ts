import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { backtest, ESTIMATORS } from "./backtest.ts";
import { loadUnits } from "./baseline.ts";
import { ingest, listTranscripts } from "./ingest.ts";
import { classify, parseRules, type Ruleset } from "./rules/engine.ts";
import { loadRules, type Config } from "./config.ts";
import { Store } from "./store/db.ts";
import { promptText, skipLine } from "./transcript/normalize.ts";

/** Claude Code's transcript directory name for a working directory. */
export const projectDir = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

export interface Digest { files: number; prompts: number; byKind: Record<string, number>; samples: string[] }

/**
 * Calibration digest: how the current rules label human/peer prompts, plus a sample of unclassified prompts
 * (first 160 chars) for the agent to write rules from. Project-scoped unless `all`. Printed, never stored.
 */
export function digest(cfg: Config, rules: Ruleset, cwd: string, opts: { all?: boolean; limit?: number } = {}): Digest {
  const dir = projectDir(cwd);
  const files = listTranscripts(cfg.transcripts).filter((f) => f.agentId === null && (opts.all || basename(dirname(f.path)) === dir));
  const byKind: Record<string, number> = {};
  const pool: string[] = [];
  const seen = new Set<string>();
  let prompts = 0;
  for (const f of files) {
    let text: string;
    try { text = readFileSync(f.path, "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line || skipLine(line) || !line.includes('"user"')) continue;
      let r: unknown;
      try { r = JSON.parse(line); } catch { continue; }
      const prompt = promptText(r);
      if (prompt === null) continue;
      const label = classify(prompt, rules);
      const kind = label?.kind ?? "(ignored)";
      byKind[kind] = (byKind[kind] ?? 0) + 1;
      prompts++;
      if (kind !== "unclassified") continue;
      const short = prompt.replace(/\s+/g, " ").trim().slice(0, 160);
      const key = short.slice(0, 60).toLowerCase();
      if (!seen.has(key)) { seen.add(key); pool.push(short); }
    }
  }
  // Even spread over the pool (files are in directory order, roughly chronological per project).
  const limit = opts.limit ?? 40;
  const step = Math.max(1, pool.length / limit);
  const samples: string[] = [];
  for (let i = 0; i < pool.length && samples.length < limit; i += step) samples.push(pool[Math.floor(i)]!);
  return { files: files.length, prompts, byKind, samples };
}

export interface RulesDiff {
  current: string; candidate: string;
  chunks: number;
  unclassified: { current: number; candidate: number };
  transitions: { from: string; to: string; n: number }[];
  score: Record<"current" | "candidate", { pinball50: number; pinball80: number }>;
}

const SCORED = "kind+opener+model";

function scoreStore(store: Store) {
  const est = ESTIMATORS.filter((e) => e.name === SCORED);
  const r = backtest(loadUnits(store).units, est);
  const o = r.overall[SCORED]!;
  return { pinball50: o.pinball50, pinball80: o.pinball80 };
}

/**
 * Compare a candidate rules file with the current one on all history: label coverage, label changes
 * (counts only) and the backtest score of the baseline key. Relabelling needs a full re-read (~30 s) into
 * `<home>/candidate/`.
 */
export function rulesDiff(cfg: Config, store: Store, current: Ruleset, candidatePath: string): RulesDiff {
  const candidate = loadRules({ rulesPath: candidatePath, home: cfg.home }); // keeps the local peer patterns
  ingest(store, cfg, undefined, current);
  const candHome = join(cfg.home, "candidate");
  const cand = new Store(candHome);
  try {
    ingest(cand, { ...cfg, home: candHome }, undefined, candidate);
    const db = store.db;
    db.run(`ATTACH DATABASE '${join(candHome, "index.sqlite").replaceAll("'", "''")}' AS cand`);
    try {
      const transitions = db.query<{ from: string; to: string; n: number }, []>(
        `SELECT ifnull(a.kind, '(no task)') AS "from", ifnull(b.kind, '(no task)') AS "to", count(*) AS n
         FROM main.chunks a JOIN cand.chunks b USING (session_id, idx)
         WHERE ifnull(a.kind, '') != ifnull(b.kind, '') GROUP BY 1, 2 ORDER BY n DESC`).all();
      const count = (schema: string) => db.query<{ n: number; u: number }, []>(
        `SELECT count(*) n, sum(kind = 'unclassified') u FROM ${schema}.chunks`).get()!;
      const a = count("main"), b = count("cand");
      return {
        current: current.version, candidate: candidate.version, chunks: a.n,
        unclassified: { current: a.u, candidate: b.u }, transitions,
        score: { current: scoreStore(store), candidate: scoreStore(cand) },
      };
    } finally {
      db.run("DETACH DATABASE cand");
    }
  } finally {
    cand.close();
  }
}

/** Install a candidate as `<home>/rules.yaml`, keeping the previous file as a backup. Returns the backup path. */
export function applyRules(cfg: Config, candidatePath: string): string | null {
  parseRules(readFileSync(candidatePath, "utf8")); // validate first
  const target = join(cfg.home, "rules.yaml");
  let backup: string | null = null;
  if (existsSync(target)) {
    backup = `${target}.${Date.now().toString(36)}.bak`;
    copyFileSync(target, backup);
  }
  copyFileSync(candidatePath, target);
  return backup;
}
