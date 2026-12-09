import type { Category } from "../config.ts";
import type { Label } from "../rules/engine.ts";

/**
 * Facts are the only thing extracted from transcripts. They hold timestamps, ids, enums, hashes and counts:
 * never prompt text, tool inputs/outputs or raw paths. See store/schema.ts for the persisted allowlist.
 */
export type Origin = "human" | "notification" | "peer" | "system";

/** A timestamped record in one stream (main conversation when agentId is null, else a sub-agent). */
export interface RecordFact {
  t: "record";
  sessionId: string;
  agentId: string | null;
  /** Used to drop duplicate records within one read pass; not persisted. */
  uuid: string;
  ts: number;
  /** "prompt" starts a turn; "activity" is any other assistant/user/system record. */
  kind: "prompt" | "activity";
  origin: Origin | null;
  /** Set on prompts only (turn boundaries are where branch and project matter). */
  branchHash: string | null;
  projectHash: string | null;
  /** Issue-time label from the prompt text (human and peer prompts only); the text itself is dropped. */
  label: Label | null;
}

export interface StepFact {
  t: "step";
  sessionId: string;
  agentId: string | null;
  toolUseId: string;
  ts: number;
  name: string;
  category: Category;
  background: boolean;
}

export interface StepEndFact {
  t: "step_end";
  sessionId: string;
  toolUseId: string;
  ts: number;
  /** "result" = tool_result record; "notify" = task-notification for a background task. */
  kind: "result" | "notify";
  isError: boolean;
  /** The user approved this call interactively (waited on a person). */
  approval: boolean;
  /** The result only acknowledges a background launch; the real end comes with a notification. */
  async: boolean;
}

export interface MessageFact {
  t: "message";
  sessionId: string;
  agentId: string | null;
  messageId: string;
  ts: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

export interface CostFact {
  t: "cost";
  sessionId: string;
  totalDurationMs: number;
  models: { model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreateTokens: number }[];
}

export type Fact = RecordFact | StepFact | StepEndFact | MessageFact | CostFact;
