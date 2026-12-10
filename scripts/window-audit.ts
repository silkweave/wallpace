#!/usr/bin/env bun
/**
 * Audit a receipt and its sub-tasks against the transcripts: for every window, the task time inside it and in
 * the same stretch of work before and after it (work the window missed, or reporting after the close).
 * Usage: bun scripts/window-audit.ts <receipt-id>
 */
import { clockValue } from "../src/baseline.ts";
import { measureWindow } from "../src/clocks/chunks.ts";
import { defaultConfig } from "../src/config.ts";
import { ingest, loadSession } from "../src/ingest.ts";
import { provisional, readReceipts, type ReceiptState } from "../src/receipts.ts";
import { Store } from "../src/store/db.ts";

const id = process.argv[2];
if (!id) { console.error("usage: bun scripts/window-audit.ts <receipt-id>"); process.exit(2); }
const cfg = defaultConfig();
const store = new Store(cfg.home);
ingest(store, cfg);
const states = [...readReceipts(cfg).values()];
const family = (rid: string, depth = 0): [ReceiptState, number][] => {
  const st = states.find((s) => s.receipt.id === rid);
  return st ? [[st, depth], ...states.filter((s) => s.receipt.parent === rid).flatMap((c) => family(c.receipt.id, depth + 1))] : [];
};
const m = (ms: number) => `${(ms / 60_000).toFixed(1)}m`;
const t = (ts: number) => new Date(ts).toLocaleTimeString();
const taskTime = (sessionId: string, s: number, e: number) => {
  if (e <= s) return null;
  const w = measureWindow(loadSession(store, sessionId), cfg, s, e);
  return w && { task: clockValue("task_time", w), human: w.humanInLoop, peer: w.peerWait, wait: w.externalWait, prompts: w.humanPrompts, turns: w.turns };
};
const fmtSpan = (x: ReturnType<typeof taskTime>) => (x ? `${m(x.task)} task (${m(x.wait)} wait), +${m(x.human)} human${x.peer ? `, +${m(x.peer)} peer` : ""}, ${x.prompts} human / ${x.turns} prompts` : "–");

for (const [st, depth] of family(id)) {
  const pad = "  ".repeat(depth);
  const a = st.closed?.actual ?? provisional(store, cfg, [st], Date.now(), states)[0]!.actual;
  console.log(`${pad}${st.receipt.id}  ${st.receipt.scope}  [${st.planned ? "planned" : st.closed ? st.closed.status : "open"}]`);
  if (!a) { console.log(`${pad}  no window measured`); continue; }
  for (const w of a.windows ?? [{ sessionId: st.receipt.sessionId, start: a.start, end: a.end }]) {
    const sid = w.sessionId || st.receipt.sessionId;
    const chunk = store.db.query<{ start: number; end: number }, [string, number, number]>(
      "SELECT start, end FROM chunks WHERE session_id = ? AND start <= ? AND end >= ? ORDER BY start LIMIT 1").get(sid, w.end, w.start);
    console.log(`${pad}  window ${sid.slice(0, 8)} ${t(w.start)} → ${t(w.end)}: ${fmtSpan(taskTime(sid, w.start, w.end))}`);
    if (chunk) {
      console.log(`${pad}    before, same stretch (${t(chunk.start)}): ${fmtSpan(taskTime(sid, chunk.start, w.start - 1))}`);
      console.log(`${pad}    after, same stretch (to ${t(chunk.end)}): ${fmtSpan(taskTime(sid, w.end + 1, chunk.end))}`);
    }
  }
  if (a.delegatedWait) console.log(`${pad}  delegated wait ${m(a.delegatedWait)}, unobserved ${m(a.unobserved)}`);
}
store.close();
