import { Database, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { checkRow, SCHEMA, type Table } from "./schema.ts";

/** Bump when the DDL or fact extraction changes; the index is derived data and gets rebuilt. */
export const SCHEMA_VERSION = 5;

const DDL = `
CREATE TABLE IF NOT EXISTS files (file_id INTEGER PRIMARY KEY, path_hash TEXT NOT NULL UNIQUE, dev INTEGER, ino INTEGER,
  size INTEGER, offset INTEGER, head_hash TEXT, agent_id TEXT);
CREATE TABLE IF NOT EXISTS records (file_id INTEGER, session_id TEXT, agent_id TEXT, ts INTEGER, kind TEXT,
  origin TEXT, branch_hash TEXT, project_hash TEXT, issue_kind TEXT, issue_size TEXT, issue_features TEXT);
CREATE INDEX IF NOT EXISTS records_session ON records (session_id);
CREATE TABLE IF NOT EXISTS steps (file_id INTEGER, session_id TEXT, agent_id TEXT, tool_use_id TEXT, ts INTEGER, name TEXT,
  category TEXT, background INTEGER, UNIQUE (session_id, tool_use_id));
CREATE TABLE IF NOT EXISTS step_ends (file_id INTEGER, session_id TEXT, tool_use_id TEXT, ts INTEGER, kind TEXT,
  is_error INTEGER, approval INTEGER, async INTEGER);
CREATE INDEX IF NOT EXISTS step_ends_session ON step_ends (session_id);
CREATE TABLE IF NOT EXISTS messages (file_id INTEGER, session_id TEXT, agent_id TEXT, message_id TEXT, ts INTEGER, model TEXT,
  input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_create_tokens INTEGER,
  UNIQUE (session_id, message_id));
CREATE TABLE IF NOT EXISTS costs (session_id TEXT PRIMARY KEY, total_duration_ms INTEGER, models TEXT);
CREATE TABLE IF NOT EXISTS chunks (session_id TEXT, idx INTEGER, start INTEGER, end INTEGER, project_hash TEXT, branch_hash TEXT,
  wall_engaged INTEGER, agent_work INTEGER, external_wait INTEGER, human_in_loop INTEGER, peer_wait INTEGER, unobserved INTEGER,
  agent_summed INTEGER, parallelism REAL, turns INTEGER, human_prompts INTEGER, subagents INTEGER,
  steps TEXT, step_time TEXT, tokens TEXT, concurrent_sessions INTEGER, concurrency_avg REAL,
  kind TEXT, size TEXT, features TEXT, model TEXT, PRIMARY KEY (session_id, idx));
CREATE INDEX IF NOT EXISTS chunks_start ON chunks (start);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`;

/** Conflict behaviour per table, appended to the INSERT. */
const CONFLICT: Partial<Record<Table, string>> = {
  steps: "ON CONFLICT DO NOTHING",
  messages: `ON CONFLICT (session_id, message_id) DO UPDATE SET ts = excluded.ts, model = excluded.model,
    input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,
    cache_read_tokens = excluded.cache_read_tokens, cache_create_tokens = excluded.cache_create_tokens`,
  meta: "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  costs: `ON CONFLICT (session_id) DO UPDATE SET total_duration_ms = excluded.total_duration_ms, models = excluded.models
    WHERE excluded.total_duration_ms >= costs.total_duration_ms`,
};

export class Store {
  readonly db: Database;
  private readonly inserts = new Map<Table, Statement>();

  constructor(home: string) {
    mkdirSync(home, { recursive: true });
    this.db = new Database(join(home, "index.sqlite"), { create: true, strict: true });
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA synchronous = NORMAL");
    const version = this.db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
    if (version !== 0 && version !== SCHEMA_VERSION) this.reset();
    this.db.run(DDL);
    this.db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  /** Drop all derived data (the index is rebuilt from transcripts on the next ingest). */
  reset(): void {
    for (const table of Object.keys(SCHEMA)) this.db.run(`DROP TABLE IF EXISTS ${table}`);
    this.db.run(DDL);
  }

  getMeta(key: string): string | null {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.insert("meta", { key, value });
  }

  /** Validated insert: every row passes the allowlist check before it reaches SQLite. */
  insert(table: Table, row: Record<string, unknown>): void {
    checkRow(table, row);
    const cols = Object.keys(SCHEMA[table]);
    let stmt = this.inserts.get(table);
    if (!stmt) {
      const sql = `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((c) => `$${c}`).join(", ")}) ${CONFLICT[table] ?? ""}`;
      stmt = this.db.prepare(sql);
      this.inserts.set(table, stmt);
    }
    const params: Record<string, string | number | null> = {};
    for (const c of cols) {
      const v = row[c];
      params[c] = v === undefined || v === null ? null
        : typeof v === "boolean" ? Number(v)
        : typeof v === "object" ? JSON.stringify(v)
        : (v as string | number);
    }
    stmt.run(params);
  }

  close(): void {
    this.db.close();
  }
}
