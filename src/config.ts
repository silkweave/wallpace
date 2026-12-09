import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseRules, type Ruleset } from "./rules/engine.ts";

export type Category =
  | "test" | "build" | "deploy" | "ci" | "sleep" | "install" | "git" | "shell"
  | "ask_user" | "agent" | "browser" | "web" | "read" | "edit" | "tool";

export interface Config {
  /** Root of the wallpace store. */
  home: string;
  /** Claude Code transcript root. */
  transcripts: string;
  /** Gaps longer than this end engaged time (and split chunks). */
  idleCapMs: number;
  /** Step categories counted as external waits. */
  waitCategories: ReadonlySet<Category>;
  /** Rules file: `<home>/rules.yaml` if present, else the shipped default. */
  rulesPath: string;
}

export const DEFAULT_RULES = new URL("../rules/default.yaml", import.meta.url).pathname;

export function loadRules(cfg: Pick<Config, "rulesPath">): Ruleset {
  return parseRules(readFileSync(cfg.rulesPath, "utf8"));
}

export function defaultConfig(env: Record<string, string | undefined> = process.env): Config {
  const home = env.WALLPACE_HOME ?? join(homedir(), ".wallpace");
  return {
    home,
    transcripts: env.WALLPACE_TRANSCRIPTS ?? join(homedir(), ".claude", "projects"),
    idleCapMs: 15 * 60_000,
    waitCategories: new Set<Category>(["test", "build", "deploy", "ci", "sleep", "install"]),
    rulesPath: env.WALLPACE_RULES ?? (existsSync(join(home, "rules.yaml")) ? join(home, "rules.yaml") : DEFAULT_RULES),
  };
}
