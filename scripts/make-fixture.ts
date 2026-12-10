#!/usr/bin/env bun
/**
 * Turn a real session (main transcript + sub-agents) into a sanitized fixture: same timing and structure,
 * no content. Text is dropped, ids are renumbered, paths/branches replaced, commands reduced to a
 * representative of their category, timestamps shifted to a fixed epoch.
 *
 *   bun scripts/make-fixture.ts <session-id> <fixture-name>
 */
import { Glob } from "bun";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { categorizeTool, isShellTool } from "../src/transcript/categorize.ts";

const [sessionId, name] = process.argv.slice(2);
if (!sessionId || !name) throw new Error("usage: make-fixture <session-id> <name>");
const root = defaultConfig().transcripts;
const mainRel = [...new Glob(`*/${sessionId}*.jsonl`).scanSync(root)][0];
if (!mainRel) throw new Error(`session ${sessionId} not found`);
const mainPath = join(root, mainRel);
const fullId = basename(mainPath, ".jsonl");
const subPaths = [...new Glob(`${fullId}/subagents/agent-*.jsonl`).scanSync(dirname(mainPath))].map((p) => join(dirname(mainPath), p));

const EPOCH = Date.parse("2026-01-05T08:00:00.000Z");
const REPRESENTATIVE: Record<string, string> = {
  test: "bun test", build: "tsc --noEmit", deploy: "wrangler deploy", ci: "gh run watch 1", sleep: "sleep 5",
  install: "bun install", git: "git status", shell: "ls",
};
const maps = new Map<string, Map<string, string>>();
const remap = (kind: string, value: unknown): string | undefined => {
  if (typeof value !== "string" || !value) return undefined;
  let m = maps.get(kind);
  if (!m) maps.set(kind, (m = new Map()));
  if (!m.has(value)) m.set(value, `${kind}-${m.size + 1}`);
  return m.get(value);
};

const lines = [mainPath, ...subPaths].flatMap((p) => readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
const firstTs = Math.min(...lines.map((r) => Date.parse(r.timestamp)).filter(Number.isFinite));
const shift = (ts: string) => new Date(Date.parse(ts) - firstTs + EPOCH).toISOString();

function sanitizeTool(c: any): any {
  const category = categorizeTool(c.name, c.input);
  const name = isShellTool(c.name) ? (c.name.startsWith("mcp__") ? `mcp__host__${c.name.split("__")[2]}` : c.name) : !c.name.startsWith("mcp__") ? c.name : category === "browser" ? "mcp__shuttle__click" : "mcp__tool__call";
  const input: Record<string, unknown> = {};
  if (REPRESENTATIVE[category]) input.command = REPRESENTATIVE[category];
  if (c.input?.run_in_background === true) input.run_in_background = true;
  return { type: "tool_use", id: remap("tu", c.id), name, input };
}

function sanitize(r: any): any | null {
  const common = {
    type: r.type, uuid: remap("u", r.uuid), timestamp: r.timestamp ? shift(r.timestamp) : undefined,
    sessionId: `fx-${name}`, isSidechain: r.isSidechain, agentId: remap("a", r.agentId),
    cwd: r.cwd ? "/project" : undefined, gitBranch: remap("branch", r.gitBranch), isMeta: r.isMeta,
  };
  if (r.type === "cost-state") return { type: r.type, sessionId: common.sessionId, totalDuration: r.totalDuration, modelUsage: r.modelUsage };
  if (r.type === "system") return { ...common, subtype: r.subtype };
  if (r.type === "assistant") {
    const m = r.message ?? {};
    const content = (Array.isArray(m.content) ? m.content : []).map((c: any) => (c?.type === "tool_use" ? sanitizeTool(c) : { type: c?.type ?? "text", text: "" }));
    return { ...common, message: { id: remap("m", m.id), model: m.model, role: "assistant", content, usage: m.usage } };
  }
  if (r.type === "user") {
    const content = r.message?.content;
    const out: any = { ...common, promptSource: r.promptSource, origin: r.origin?.kind ? { kind: r.origin.kind } : undefined };
    if (Array.isArray(content) && content.some((c: any) => c?.type === "tool_result")) {
      out.message = { role: "user", content: content.filter((c: any) => c?.type === "tool_result").map((c: any) => ({ type: "tool_result", tool_use_id: remap("tu", c.tool_use_id), is_error: c.is_error === true, content: "" })) };
      const tur = r.toolUseResult;
      if (tur && typeof tur === "object") out.toolUseResult = { backgroundTaskId: remap("bg", tur.backgroundTaskId), isAsync: tur.isAsync, status: typeof tur.status === "string" ? tur.status : undefined };
      if (r.permissionDecision) out.permissionDecision = { decision: r.permissionDecision.decision, source: r.permissionDecision.source, ruleSource: r.permissionDecision.ruleSource ? "localSettings" : undefined };
      return out;
    }
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((c: any) => c?.text ?? "").join("\n") : "";
    const tu = /<tool-use-id>([\w-]+)<\/tool-use-id>/.exec(text)?.[1];
    out.message = { role: "user", content: tu ? `<task-notification><tool-use-id>${remap("tu", tu)}</tool-use-id></task-notification>` : "" };
    return out;
  }
  return null;
}

const outDir = join(import.meta.dir, "..", "test", "fixtures", "traces", name);
mkdirSync(join(outDir, "subagents"), { recursive: true });
const write = (path: string, src: string) => {
  const recs = readFileSync(src, "utf8").split("\n").filter(Boolean).map((l) => sanitize(JSON.parse(l))).filter(Boolean);
  writeFileSync(path, recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return recs.length;
};
let n = write(join(outDir, "session.jsonl"), mainPath);
for (const p of subPaths) n += write(join(outDir, "subagents", `agent-${remap("a", basename(p, ".jsonl").replace(/^agent-/, ""))}.jsonl`), p);
console.log(`${name}: ${n} records, ${subPaths.length} sub-agents`);
