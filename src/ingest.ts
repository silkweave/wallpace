import { Glob } from "bun";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { chunkSession, markConcurrency, type Chunk, type SessionData } from "./clocks/chunks.ts";
import { loadRules, type Config } from "./config.ts";
import type { Label, Ruleset } from "./rules/engine.ts";
import type { Store } from "./store/db.ts";
import type { Fact, MessageFact, RecordFact, StepEndFact, StepFact } from "./transcript/facts.ts";
import { normalize, skipLine } from "./transcript/normalize.ts";
import { shortHash } from "./util/hash.ts";

const HEAD_BYTES = 1024;
const SUBAGENT_FILE = /\/subagents\/agent-([\w-]{1,128})\.jsonl$/;

export interface TranscriptFile { path: string; agentId: string | null }

/** Main transcripts (`<project>/<session>.jsonl`) and sub-agent transcripts (`<project>/<session>/subagents/agent-<id>.jsonl`). */
export function listTranscripts(root: string): TranscriptFile[] {
  const files: TranscriptFile[] = [];
  try {
    for (const rel of new Glob("*/*.jsonl").scanSync(root)) files.push({ path: join(root, rel), agentId: null });
    for (const rel of new Glob("*/*/subagents/agent-*.jsonl").scanSync(root)) {
      const path = join(root, rel);
      files.push({ path, agentId: SUBAGENT_FILE.exec(path)?.[1] ?? null });
    }
  } catch (e) {
    // A sandbox may hide the transcript root: keep working from the existing index, unmeasured.
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw e;
    if (!warnedUnreadable) console.error("wallpace: transcripts are not readable here (permission denied): using the existing index; time in this session is not measured.");
    warnedUnreadable = true;
    return [];
  }
  return files;
}
let warnedUnreadable = false;

function readRange(path: string, start: number, end: number): Uint8Array {
  const buf = new Uint8Array(end - start);
  const fd = openSync(path, "r");
  try {
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, start + off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}

const headHash = (path: string, size: number) =>
  shortHash(Buffer.from(readRange(path, 0, Math.min(size, HEAD_BYTES))).toString("latin1"));

interface Cursor { file_id: number; dev: number; ino: number; size: number; offset: number; head_hash: string }

export interface IngestStats { files: number; changed: number; reset: number; bytes: number; lines: number; badLines: number; sessions: number; chunks: number }

/**
 * Incremental, lazy ingest. Per file the cursor is (identity, offset of the last complete line, head hash);
 * a replaced or truncated file is dropped and re-read. Sessions touched by new facts are re-chunked.
 */
export function ingest(store: Store, cfg: Config, files = listTranscripts(cfg.transcripts), rules: Ruleset = loadRules(cfg)): IngestStats {
  const db = store.db;
  // Labels come from prompt text, which is never stored: new rules mean re-reading every transcript.
  if (store.getMeta("rule_version") !== rules.version) {
    store.reset();
    store.setMeta("rule_version", rules.version);
  }
  const stats: IngestStats = { files: files.length, changed: 0, reset: 0, bytes: 0, lines: 0, badLines: 0, sessions: 0, chunks: 0 };
  const touched = new Set<string>();
  const getCursor = db.query<Cursor, [string]>("SELECT file_id, dev, ino, size, offset, head_hash FROM files WHERE path_hash = ?");
  const decoder = new TextDecoder();

  for (const file of files) {
    let st: ReturnType<typeof statSync>;
    try { st = statSync(file.path); } catch { continue; }
    const pathHash = shortHash(file.path);
    let cur = getCursor.get(pathHash);
    const size = Number(st.size), dev = Number(st.dev), ino = Number(st.ino);
    if (cur && cur.ino === ino && cur.dev === dev && cur.offset === size) continue;
    const head = headHash(file.path, size);
    const replaced = cur !== null && (cur.ino !== ino || cur.dev !== dev || size < cur.offset || cur.head_hash !== head);

    db.transaction(() => {
      if (cur && replaced) {
        for (const s of db.query<{ session_id: string }, [number]>("SELECT DISTINCT session_id FROM records WHERE file_id = ?").all(cur.file_id)) touched.add(s.session_id);
        for (const t of ["records", "steps", "step_ends", "messages"]) db.run(`DELETE FROM ${t} WHERE file_id = ?`, [cur.file_id]);
        stats.reset++;
      }
      if (!cur) {
        store.insert("files", { path_hash: pathHash, dev, ino, size: 0, offset: 0, head_hash: head, agent_id: file.agentId });
        cur = getCursor.get(pathHash)!;
      }
      const from = replaced ? 0 : cur.offset;
      const bytes = readRange(file.path, from, size);
      const lastNl = bytes.lastIndexOf(0x0a);
      const complete = lastNl >= 0 ? bytes.subarray(0, lastNl + 1) : new Uint8Array(0);
      const seen = new Set<string>();
      for (const line of decoder.decode(complete).split("\n")) {
        if (!line) continue;
        stats.lines++;
        if (skipLine(line)) continue;
        let raw: unknown;
        try { raw = JSON.parse(line); } catch { stats.badLines++; continue; }
        for (const fact of normalize(raw, { agentId: file.agentId, rules })) {
          if (fact.t === "record") {
            if (seen.has(fact.uuid)) continue;
            seen.add(fact.uuid);
          }
          writeFact(store, cur.file_id, fact);
          touched.add(fact.sessionId);
        }
      }
      stats.bytes += complete.length;
      stats.changed++;
      db.run("UPDATE files SET dev = ?, ino = ?, size = ?, offset = ?, head_hash = ? WHERE file_id = ?",
        [dev, ino, size, from + complete.length, head, cur.file_id]);
    })();
  }

  stats.sessions = touched.size;
  if (touched.size > 0) stats.chunks = rechunk(store, cfg, touched);
  return stats;
}

const featureMap = (features: string[] | null) => (features ? Object.fromEntries(features.map((f) => [f, 1])) : null);

function labelCols(label: Label | null) {
  return { issue_kind: label?.kind ?? null, issue_size: label?.size ?? null, issue_features: featureMap(label?.features ?? null) };
}

function writeFact(store: Store, fileId: number, f: Fact): void {
  switch (f.t) {
    case "record":
      return store.insert("records", { file_id: fileId, session_id: f.sessionId, agent_id: f.agentId, ts: f.ts, kind: f.kind, origin: f.origin, branch_hash: f.branchHash, project_hash: f.projectHash, ...labelCols(f.label) });
    case "step":
      return store.insert("steps", { file_id: fileId, session_id: f.sessionId, agent_id: f.agentId, tool_use_id: f.toolUseId, ts: f.ts, name: f.name, category: f.category, background: f.background });
    case "step_end":
      return store.insert("step_ends", { file_id: fileId, session_id: f.sessionId, tool_use_id: f.toolUseId, ts: f.ts, kind: f.kind, is_error: f.isError, approval: f.approval, async: f.async });
    case "message":
      return store.insert("messages", { file_id: fileId, session_id: f.sessionId, agent_id: f.agentId, message_id: f.messageId, ts: f.ts, model: f.model, input_tokens: f.inputTokens, output_tokens: f.outputTokens, cache_read_tokens: f.cacheReadTokens, cache_create_tokens: f.cacheCreateTokens });
    case "cost": {
      // Buckets can collapse onto one canonical model ("x" and "x[1m]"): sum them.
      const models: Record<string, { input: number; output: number; cacheRead: number; cacheCreate: number }> = {};
      for (const m of f.models) {
        const t = (models[m.model] ??= { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
        t.input += m.inputTokens; t.output += m.outputTokens; t.cacheRead += m.cacheReadTokens; t.cacheCreate += m.cacheCreateTokens;
      }
      return store.insert("costs", { session_id: f.sessionId, total_duration_ms: Math.round(f.totalDurationMs), models });
    }
  }
}

/** Load one session's facts (main + sub-agents) from the store. */
export function loadSession(store: Store, sessionId: string): SessionData {
  const db = store.db;
  const records = db.query<any, [string]>("SELECT * FROM records WHERE session_id = ?").all(sessionId).map((r): RecordFact => ({
    t: "record", sessionId, agentId: r.agent_id, uuid: "", ts: r.ts, kind: r.kind, origin: r.origin, branchHash: r.branch_hash, projectHash: r.project_hash,
    label: r.issue_kind ? { kind: r.issue_kind, size: r.issue_size, features: Object.keys(JSON.parse(r.issue_features ?? "{}")) } : null,
  }));
  const steps = db.query<any, [string]>("SELECT * FROM steps WHERE session_id = ?").all(sessionId).map((s): StepFact => ({
    t: "step", sessionId, agentId: s.agent_id, toolUseId: s.tool_use_id, ts: s.ts, name: s.name, category: s.category, background: s.background === 1,
  }));
  const stepEnds = db.query<any, [string]>("SELECT * FROM step_ends WHERE session_id = ?").all(sessionId).map((e): StepEndFact => ({
    t: "step_end", sessionId, toolUseId: e.tool_use_id, ts: e.ts, kind: e.kind, isError: e.is_error === 1, approval: e.approval === 1, async: e.async === 1,
  }));
  const messages = db.query<any, [string]>("SELECT * FROM messages WHERE session_id = ?").all(sessionId).map((m): MessageFact => ({
    t: "message", sessionId, agentId: m.agent_id, messageId: m.message_id, ts: m.ts, model: m.model,
    inputTokens: m.input_tokens, outputTokens: m.output_tokens, cacheReadTokens: m.cache_read_tokens, cacheCreateTokens: m.cache_create_tokens,
  }));
  return { sessionId, records, steps, stepEnds, messages };
}

function chunkRow(c: Chunk): Record<string, unknown> {
  return {
    session_id: c.sessionId, idx: c.index, start: c.start, end: c.end, project_hash: c.projectHash, branch_hash: c.branchHash,
    wall_engaged: c.wallEngaged, agent_work: c.agentWork, external_wait: c.externalWait, human_in_loop: c.humanInLoop, peer_wait: c.peerWait, unobserved: c.unobserved,
    agent_summed: c.agentSummed, parallelism: c.parallelism, turns: c.turns, human_prompts: c.humanPrompts, subagents: c.subagents,
    steps: c.steps, step_time: c.stepTime, tokens: c.tokens, concurrent_sessions: c.concurrentSessions, concurrency_avg: c.concurrencyAvg,
    kind: c.kind, size: c.size, features: featureMap(c.features), model: c.model,
  };
}

/** Recompute chunks for the given sessions, then refresh concurrency across all chunks. Returns chunks written. */
export function rechunk(store: Store, cfg: Config, sessions: Iterable<string>): number {
  const db = store.db;
  let written = 0;
  db.transaction(() => {
    for (const sessionId of sessions) {
      db.run("DELETE FROM chunks WHERE session_id = ?", [sessionId]);
      for (const c of chunkSession(loadSession(store, sessionId), cfg)) {
        store.insert("chunks", chunkRow(c));
        written++;
      }
    }
    const spans = db.query<{ session_id: string; idx: number; start: number; end: number; wall_engaged: number }, []>(
      "SELECT session_id, idx, start, end, wall_engaged FROM chunks").all();
    const chunks = spans.map((s) => ({ sessionId: s.session_id, index: s.idx, start: s.start, end: s.end, wallEngaged: s.wall_engaged, concurrentSessions: 0, concurrencyAvg: 0 }));
    markConcurrency(chunks);
    const update = db.prepare("UPDATE chunks SET concurrent_sessions = ?, concurrency_avg = ? WHERE session_id = ? AND idx = ?");
    for (const c of chunks) update.run(c.concurrentSessions, c.concurrencyAvg, c.sessionId, c.index);
  })();
  return written;
}
