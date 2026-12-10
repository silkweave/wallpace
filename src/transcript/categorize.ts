import type { Category } from "../config.ts";

/** Ordered: first match wins. Inputs are truncated to 500 chars; patterns avoid nested quantifiers. */
const SHELL_RULES: [Category, RegExp][] = [
  ["ci", /\bgh\s+(run|pr)\s+(watch|checks|view)\b/],
  ["deploy", /\b(wrangler\s+(deploy|publish|pages\s+deploy)|vercel(\s+deploy)?\s|fly\s+deploy|kubectl\s+apply|terraform\s+apply|gh\s+workflow\s+run|npm\s+publish|bun\s+publish)\b|\bdeploy\b/],
  ["test", /\b(bun\s+test|vitest|jest|pytest|go\s+test|cargo\s+test|playwright\s+test|swift\s+test|(npm|pnpm|yarn|bun)\s+(run\s+)?test(:\w+)?)\b/],
  ["build", /\b(tsc|tsgo|eslint|biome|oxlint|prettier|cargo\s+(build|check|clippy)|go\s+(build|vet)|xcodebuild|swift\s+build|vite\s+build|next\s+build|make|(npm|pnpm|yarn|bun)\s+run\s+(build|check|lint|typecheck|format)\w*)\b/],
  ["install", /\b((npm|pnpm|yarn|bun)\s+(install|add|i|ci)|pip3?\s+install|brew\s+(install|upgrade)|uv\s+(sync|add|pip))\b/],
  ["sleep", /(^|[;&|]\s*)sleep\s+\d/],
  ["git", /(^|[;&|]\s*)git\s/],
];

export function categorizeShell(command: string): Category {
  const cmd = command.slice(0, 500);
  for (const [cat, re] of SHELL_RULES) if (re.test(cmd)) return cat;
  return "shell";
}

/**
 * Shell tools: Claude Code's Bash, plus any MCP tool named like a shell runner (`mcp__<server>__shell_run`,
 * `…__terminal_exec`, …), so harnesses that route shell commands through an MCP server are categorized too.
 */
export const isShellTool = (name: string): boolean => name === "Bash" || /^mcp__\w+__(shell|bash|terminal)_(run|write|exec)$/.test(name);

/** Category from tool name and (transiently) its input. The input is never stored. */
export function categorizeTool(name: string, input: unknown): Category {
  const command = typeof input === "object" && input !== null && "command" in input && typeof input.command === "string" ? input.command : undefined;
  if (isShellTool(name)) return command ? categorizeShell(command) : "shell";
  if (name === "AskUserQuestion") return "ask_user";
  if (name === "Agent" || name === "Task" || name === "SubagentHandback") return "agent";
  if (name === "Monitor") return "sleep";
  if (name.startsWith("mcp__shuttle__") || name.startsWith("mcp__playwright") || name.startsWith("mcp__chrome")) return "browser";
  if (name === "WebFetch" || name === "WebSearch") return "web";
  if (name === "Read" || name === "Grep" || name === "Glob" || name === "LS") return "read";
  if (name === "Edit" || name === "Write" || name === "MultiEdit" || name === "NotebookEdit") return "edit";
  return "tool";
}
