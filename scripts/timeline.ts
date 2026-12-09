#!/usr/bin/env bun
/** Print a fixture trace as a millisecond timeline for hand verification: bun scripts/timeline.ts test/fixtures/traces/<name> */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2]!;
const files: [string, string][] = [["main", join(dir, "session.jsonl")], ...(existsSync(join(dir, "subagents")) ? readdirSync(join(dir, "subagents")).map((f): [string, string] => [f.replace(/\.jsonl$/, ""), join(dir, "subagents", f)]) : [])];
const rows: [number, string][] = [];
let t0 = Infinity;
for (const [stream, p] of files) for (const l of readFileSync(p!, "utf8").split("\n").filter(Boolean)) { const r = JSON.parse(l); const ts = Date.parse(r.timestamp); if (Number.isFinite(ts)) t0 = Math.min(t0, ts); }
for (const [stream, p] of files) for (const l of readFileSync(p!, "utf8").split("\n").filter(Boolean)) {
  const r = JSON.parse(l); const ts = Date.parse(r.timestamp); if (!Number.isFinite(ts)) continue;
  let d = r.type;
  if (r.type === "assistant") d = "asst " + r.message.content.map((c: any) => c.type === "tool_use" ? `TOOL ${c.id} ${c.name}${c.input.command ? `(${c.input.command})` : ""}${c.input.run_in_background ? " BG" : ""}` : c.type).join(",");
  if (r.type === "user") { const c = r.message.content; d = Array.isArray(c) ? "RESULT " + c.map((x: any) => x.tool_use_id).join(",") + (r.toolUseResult?.backgroundTaskId || r.toolUseResult?.isAsync ? " ASYNC" : "") + (r.permissionDecision ? ` perm=${r.permissionDecision.source}${r.permissionDecision.ruleSource ? "+rule" : ""}` : "") : `PROMPT origin=${r.origin?.kind ?? "-"} src=${r.promptSource ?? "-"} meta=${!!r.isMeta} branch=${r.gitBranch} ${c}`; }
  if (r.type === "system") d = `system ${r.subtype}`;
  rows.push([ts, `${stream.padEnd(6)} ${d}`]);
}
rows.sort((a, b) => a[0] - b[0]);
let prev = rows[0]![0];
for (const [ts, d] of rows) { const s = (ts - t0) / 1000; const gap = (ts - prev) / 1000; console.log(`${s.toFixed(3).padStart(11)}s ${gap > 60 ? `(+${gap.toFixed(0)}s)` : ""}`.padEnd(22) + d); prev = ts; }
