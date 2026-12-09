import { homedir } from "node:os";
import { join } from "node:path";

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
}

export function defaultConfig(env: Record<string, string | undefined> = process.env): Config {
  const home = env.WALLPACE_HOME ?? join(homedir(), ".wallpace");
  return {
    home,
    transcripts: env.WALLPACE_TRANSCRIPTS ?? join(homedir(), ".claude", "projects"),
    idleCapMs: 15 * 60_000,
    waitCategories: new Set<Category>(["test", "build", "deploy", "ci", "sleep", "install"]),
  };
}
