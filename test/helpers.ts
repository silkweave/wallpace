import { chunkSession, type Chunk, type SessionData } from "../src/clocks/chunks.ts";
import { defaultConfig } from "../src/config.ts";
import type { Fact, MessageFact, RecordFact, StepEndFact, StepFact } from "../src/transcript/facts.ts";
import { normalize } from "../src/transcript/normalize.ts";

export const T0 = Date.parse("2026-12-01T09:00:00.000Z");
export const sec = (n: number) => n * 1000;
export const min = (n: number) => n * 60_000;
export const cfg = defaultConfig({ WALLPACE_HOME: "/nonexistent", WALLPACE_TRANSCRIPTS: "/nonexistent" });

/**
 * Builds raw records in Claude Code's transcript shape (only the fields wallpace reads, plus content
 * so leak tests have something to leak). Times are offsets in ms from T0.
 */
export class Trace {
  readonly lines: Record<string, unknown>[] = [];
  private n = 0;
  constructor(
    readonly sessionId = "sess-1",
    private readonly base: Record<string, unknown> = { cwd: "/work/project", gitBranch: "main" },
    private readonly agentId: string | null = null,
  ) {}

  private rec(at: number, type: string, extra: Record<string, unknown>) {
    const r = {
      type, uuid: `${this.sessionId}-${this.agentId ?? "main"}-${this.n++}`, timestamp: new Date(T0 + at).toISOString(),
      sessionId: this.sessionId, isSidechain: this.agentId !== null, ...(this.agentId ? { agentId: this.agentId } : {}),
      ...this.base, ...extra,
    };
    this.lines.push(r);
    return this;
  }

  prompt(at: number, text = "please do the thing", extra: Record<string, unknown> = {}) {
    return this.rec(at, "user", { promptSource: "sdk", message: { role: "user", content: text }, ...extra });
  }
  notification(at: number, toolUseId: string) {
    const content = `<task-notification>\n<task-id>x</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>`;
    return this.rec(at, "user", { promptSource: "system", origin: { kind: "task-notification" }, message: { role: "user", content } });
  }
  say(at: number, text = "working on it", usage = { input_tokens: 10, output_tokens: 5 }, messageId = `msg-${this.n}`) {
    return this.rec(at, "assistant", { message: { id: messageId, model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text }], usage } });
  }
  tool(at: number, toolUseId: string, name: string, input: Record<string, unknown> = {}, messageId = `msg-${this.n}`) {
    return this.rec(at, "assistant", {
      message: { id: messageId, model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id: toolUseId, name, input }], usage: { input_tokens: 10, output_tokens: 5 } },
    });
  }
  tools(at: number, calls: [toolUseId: string, name: string, input: Record<string, unknown>][]) {
    return this.rec(at, "assistant", {
      message: { id: `msg-${this.n}`, model: "claude-opus-5-5", role: "assistant", content: calls.map(([id, name, input]) => ({ type: "tool_use", id, name, input })), usage: { input_tokens: 10, output_tokens: 5 } },
    });
  }
  result(at: number, toolUseId: string, extra: Record<string, unknown> = {}, output = "ok") {
    return this.rec(at, "user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: output }] }, ...extra });
  }
  jsonl(): string {
    return this.lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  }
  facts(): Fact[] {
    return this.lines.flatMap((l) => normalize(l, { agentId: this.agentId }));
  }
}

export function session(...traces: Trace[]): SessionData {
  const facts = traces.flatMap((t) => t.facts());
  return {
    sessionId: traces[0]!.sessionId,
    records: facts.filter((f): f is RecordFact => f.t === "record"),
    steps: facts.filter((f): f is StepFact => f.t === "step"),
    stepEnds: facts.filter((f): f is StepEndFact => f.t === "step_end"),
    messages: facts.filter((f): f is MessageFact => f.t === "message"),
  };
}

export const chunksOf = (...traces: Trace[]): Chunk[] => chunkSession(session(...traces), cfg);

/** The clock breakdown in seconds, for readable assertions. */
export const clocks = (c: Chunk) => ({
  wall: c.wallEngaged / 1000, agent: c.agentWork / 1000, wait: c.externalWait / 1000, human: c.humanInLoop / 1000, unobserved: c.unobserved / 1000,
});
