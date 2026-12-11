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

/** Local origin settings (`<home>/origins.yaml`): `peer_prompts`, patterns for agent messages delivered as plain prompts. */
export const originsPath = (cfg: Pick<Config, "home">) => join(cfg.home, "origins.yaml");

export function loadRules(cfg: Pick<Config, "rulesPath"> & Partial<Pick<Config, "home">>): Ruleset {
  const local = cfg.home && existsSync(originsPath({ home: cfg.home })) ? (Bun.YAML.parse(readFileSync(originsPath({ home: cfg.home }), "utf8")) as any) ?? {} : {};
  return parseRules(readFileSync(cfg.rulesPath, "utf8"), { peer_prompts: local.peer_prompts });
}

export function defaultConfig(env: Record<string, string | undefined> = process.env): Config {
  const home = env.WALLPACE_HOME ?? join(homedir(), ".wallpace");
  return {
    home,
    transcripts: env.WALLPACE_TRANSCRIPTS ?? join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects"),
    idleCapMs: 15 * 60_000,
    waitCategories: new Set<Category>(["test", "build", "deploy", "ci", "sleep", "install"]),
    rulesPath: env.WALLPACE_RULES ?? (existsSync(join(home, "rules.yaml")) ? join(home, "rules.yaml") : DEFAULT_RULES),
  };
}
