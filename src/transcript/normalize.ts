import { ID_RE } from "../store/schema.ts";
import { shortHash } from "../util/hash.ts";
import { categorizeTool } from "./categorize.ts";
import type { Fact, Origin } from "./facts.ts";
import { classify, isPeerPrompt, type Ruleset } from "../rules/engine.ts";

/** Record types we read. Everything else (api-request*, latches, snapshots, ...) is skipped unparsed when possible. */
const WANTED = new Set(["user", "assistant", "system", "cost-state"]);
const TYPE_PREFIX = '{"type":"';

/** Cheap pre-filter: many unwanted (and huge) records start with their type. */
export function skipLine(line: string): boolean {
  if (!line.startsWith(TYPE_PREFIX)) return false;
  const end = line.indexOf('"', TYPE_PREFIX.length);
  return !WANTED.has(line.slice(TYPE_PREFIX.length, end));
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const id = (v: unknown): string | null => { const s = str(v); return s && ID_RE.test(s) ? s : null; };

function origin(r: any): Origin | null {
  const kind = r.origin?.kind;
  if (kind === "human") return "human";
  if (kind === "task-notification") return "notification";
  if (kind === "peer" || kind === "coordinator") return "peer";
  if (kind) return "system";
  return r.isMeta ? null : "human";
}

/** Model ids as baseline keys: drop the snapshot date and the context-window suffix ("claude-x-4-5-20251001", "claude-x[1m]"). */
export const canonicalModel = (model: string): string => model.replace(/\[\w+\]$/, "").replace(/-\d{8}$/, "");

type RecordLabel = Extract<Fact, { t: "record" }>["label"];

const NOTIFY_TOOL_USE = /<tool-use-id>([\w-]{1,128})<\/tool-use-id>/;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c: any) => (c?.type === "text" && typeof c.text === "string" ? c.text : "")).join("\n");
  return "";
}

export interface NormalizeContext {
  /** Overrides the record's agent id for sub-agent files. */
  agentId: string | null;
  /** Labels human and peer prompts from their text (transiently). Without rules, prompts carry no label. */
  rules?: Ruleset;
}

/**
 * The text of a main-stream human or peer prompt, else null. For calibration digests only: the caller shows
 * it to the user in-session and never stores it.
 */
export function promptText(r: any): string | null {
  if (!r || r.type !== "user" || r.isSidechain) return null;
  const content = r.message?.content;
  if (Array.isArray(content) && content.some((c: any) => c?.type === "tool_result")) return null;
  const o = origin(r);
  return o === "human" || o === "peer" ? textOf(content) : null;
}

/** Turn one parsed transcript record into zero or more facts. */
export function normalize(r: any, ctx: NormalizeContext): Fact[] {
  if (!r || typeof r !== "object") return [];
  const sessionId = id(r.sessionId);
  if (!sessionId) return [];

  if (r.type === "cost-state") {
    const models = Object.entries(r.modelUsage ?? {}).map(([model, u]: [string, any]) => ({
      model: canonicalModel(model),
      inputTokens: num(u?.inputTokens),
      outputTokens: num(u?.outputTokens),
      cacheReadTokens: num(u?.cacheReadInputTokens),
      cacheCreateTokens: num(u?.cacheCreationInputTokens),
    }));
    return [{ t: "cost", sessionId, totalDurationMs: num(r.totalDuration), models }];
  }

  const ts = Date.parse(r.timestamp);
  const uuid = id(r.uuid);
  if (!Number.isFinite(ts) || !uuid) return [];
  const agentId = ctx.agentId ?? (r.isSidechain ? id(r.agentId) : null);
  const facts: Fact[] = [];
  const record = (kind: "prompt" | "activity", o: Origin | null, label: RecordLabel = null) => {
    const prompt = kind === "prompt";
    const branchHash = prompt && str(r.gitBranch) ? shortHash(r.gitBranch) : null;
    const projectHash = prompt && str(r.cwd) ? shortHash(r.cwd) : null;
    facts.push({ t: "record", sessionId, agentId, uuid, ts, kind, origin: o, branchHash, projectHash, label });
  };

  if (r.type === "assistant") {
    record("activity", null);
    const m = r.message ?? {};
    const messageId = id(m.id);
    if (messageId && m.usage) {
      facts.push({
        t: "message", sessionId, agentId, messageId, ts,
        model: canonicalModel(id(m.model) ?? "unknown"),
        inputTokens: num(m.usage.input_tokens),
        outputTokens: num(m.usage.output_tokens),
        cacheReadTokens: num(m.usage.cache_read_input_tokens),
        cacheCreateTokens: num(m.usage.cache_creation_input_tokens),
      });
    }
    for (const c of Array.isArray(m.content) ? m.content : []) {
      if (c?.type !== "tool_use") continue;
      const toolUseId = id(c.id), name = id(c.name);
      if (!toolUseId || !name) continue;
      facts.push({
        t: "step", sessionId, agentId, toolUseId, ts, name,
        category: categorizeTool(name, c.input),
        background: c.input?.run_in_background === true,
      });
    }
    return facts;
  }

  if (r.type === "user") {
    const content = r.message?.content;
    const results = Array.isArray(content) ? content.filter((c: any) => c?.type === "tool_result") : [];
    if (results.length > 0) {
      record("activity", null);
      const tur = typeof r.toolUseResult === "object" && r.toolUseResult !== null ? r.toolUseResult : {};
      const src = r.permissionDecision?.source;
      const approval = src === "user_temporary" || (src === "user_permanent" && !r.permissionDecision?.ruleSource);
      const async = Boolean(tur.backgroundTaskId) || tur.isAsync === true || tur.status === "async_launched";
      for (const c of results) {
        const toolUseId = id(c.tool_use_id);
        if (toolUseId) facts.push({ t: "step_end", sessionId, toolUseId, ts, kind: "result", isError: c.is_error === true, approval, async });
      }
      return facts;
    }
    if (agentId) { record("activity", null); return facts; }
    let o = origin(r);
    // Agent messages some hosts deliver as plain prompts (no structured origin): recognized by local patterns only.
    if (o === "human" && !r.origin?.kind && ctx.rules?.peerPrompts.length && isPeerPrompt(textOf(content), ctx.rules)) o = "peer";
    const label = ctx.rules && (o === "human" || o === "peer") ? classify(textOf(content), ctx.rules) : null;
    record(o ? "prompt" : "activity", o, label);
    if (o === "notification") {
      const match = NOTIFY_TOOL_USE.exec(textOf(content));
      if (match?.[1]) facts.push({ t: "step_end", sessionId, toolUseId: match[1], ts, kind: "notify", isError: false, approval: false, async: false });
    }
    return facts;
  }

  if (r.type === "system") record("activity", null);
  return facts;
}
