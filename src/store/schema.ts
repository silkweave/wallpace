/**
 * The persisted-field allowlist. Every column the store may write is declared here with a kind, and
 * `checkRow` rejects anything else. Kinds never admit free text: ids, hashes, enums, numbers, and JSON
 * maps of id-like keys to numbers. Prompt text, tool inputs/outputs and raw paths have no column to go to.
 */
import { KINDS, SIZES } from "../rules/engine.ts";

export type ColumnKind = "id" | "hash" | "int" | "real" | "bool" | "enum" | "counts";

export interface Column { kind: ColumnKind; values?: readonly string[]; nullable?: boolean }

const id = { kind: "id" } as const;
const idN = { kind: "id", nullable: true } as const;
const hash = { kind: "hash" } as const;
const hashN = { kind: "hash", nullable: true } as const;
const int = { kind: "int" } as const;
const real = { kind: "real" } as const;
const bool = { kind: "bool" } as const;
const counts = { kind: "counts" } as const;
const en = (...values: string[]): Column => ({ kind: "enum", values });
const enN = (...values: string[]): Column => ({ kind: "enum", values, nullable: true });
const countsN = { kind: "counts", nullable: true } as const;
const KIND_VALUES = [...KINDS, "unclassified"];

export const SCHEMA = {
  files: { path_hash: hash, dev: int, ino: int, size: int, offset: int, head_hash: hash, agent_id: idN },
  records: {
    file_id: int, session_id: id, agent_id: idN, ts: int, kind: en("prompt", "activity"),
    origin: { ...en("human", "notification", "peer", "system"), nullable: true }, branch_hash: hashN, project_hash: hashN,
    issue_kind: enN(...KIND_VALUES), issue_size: enN(...SIZES), issue_features: countsN,
  },
  steps: { file_id: int, session_id: id, agent_id: idN, tool_use_id: id, ts: int, name: id, category: id, background: bool },
  step_ends: { file_id: int, session_id: id, tool_use_id: id, ts: int, kind: en("result", "notify"), is_error: bool, approval: bool, async: bool },
  messages: {
    file_id: int, session_id: id, agent_id: idN, message_id: id, ts: int, model: id,
    input_tokens: int, output_tokens: int, cache_read_tokens: int, cache_create_tokens: int,
  },
  costs: { session_id: id, total_duration_ms: int, models: counts },
  chunks: {
    session_id: id, idx: int, start: int, end: int, project_hash: hashN, branch_hash: hashN,
    wall_engaged: int, agent_work: int, external_wait: int, human_in_loop: int, peer_wait: int, unobserved: int,
    agent_summed: int, parallelism: real, turns: int, human_prompts: int, subagents: int,
    steps: counts, step_time: counts, tokens: counts, concurrent_sessions: int, concurrency_avg: real,
    kind: enN(...KIND_VALUES), size: enN(...SIZES), features: countsN, model: idN,
  },
  meta: { key: id, value: id },
} as const satisfies Record<string, Record<string, Column>>;

export type Table = keyof typeof SCHEMA;

export const ID_RE = /^[\w.:@\-\[\]]{1,128}$/;
const HASH_RE = /^[0-9a-f]{16}$/;

function checkCounts(value: unknown, path: string): void {
  if (typeof value !== "object" || value === null) throw new Error(`${path}: expected object`);
  for (const [k, v] of Object.entries(value)) {
    if (!ID_RE.test(k)) throw new Error(`${path}: key not id-like`);
    if (typeof v === "number") continue;
    checkCounts(v, `${path}.${k}`);
  }
}

/** Throws unless every field of `row` is declared for `table` and matches its kind. */
export function checkRow(table: Table, row: Record<string, unknown>): void {
  const cols: Record<string, Column> = SCHEMA[table];
  for (const [name, value] of Object.entries(row)) {
    const col = cols[name];
    const where = `${table}.${name}`;
    if (!col) throw new Error(`${where}: column not in allowlist`);
    if (value === null || value === undefined) {
      if (col.nullable) continue;
      throw new Error(`${where}: null`);
    }
    switch (col.kind) {
      case "id": if (typeof value !== "string" || !ID_RE.test(value)) throw new Error(`${where}: not an id`); break;
      case "hash": if (typeof value !== "string" || !HASH_RE.test(value)) throw new Error(`${where}: not a hash`); break;
      case "int": if (!Number.isInteger(value)) throw new Error(`${where}: not an int`); break;
      case "real": if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${where}: not a number`); break;
      case "bool": if (typeof value !== "boolean" && value !== 0 && value !== 1) throw new Error(`${where}: not a bool`); break;
      case "enum": if (!col.values?.includes(value as string)) throw new Error(`${where}: not in enum`); break;
      case "counts": checkCounts(value, where); break;
    }
  }
}
