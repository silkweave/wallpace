#!/usr/bin/env bun
import { defaultConfig } from "./config.ts";
import { ingest } from "./ingest.ts";
import { Store } from "./store/db.ts";

const fmt = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}` : `${m}m`;
};

function usage(): never {
  console.error("usage: wallpace <ingest | chunks [n]>");
  process.exit(2);
}

const [cmd, arg] = process.argv.slice(2);
const cfg = defaultConfig();
const store = new Store(cfg.home);
try {
  switch (cmd) {
    case "ingest": {
      const t0 = performance.now();
      const s = ingest(store, cfg);
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      console.log(`${s.changed}/${s.files} files read (${(s.bytes / 1e6).toFixed(0)} MB, ${s.lines} lines, ${s.badLines} unparseable, ${s.reset} reset); ${s.sessions} sessions, ${s.chunks} chunks in ${secs}s`);
      break;
    }
    case "chunks": {
      ingest(store, cfg);
      const n = Number(arg ?? 10);
      const rows = store.db.query<any, [number]>("SELECT * FROM chunks ORDER BY start DESC LIMIT ?").all(n);
      for (const c of rows.reverse()) {
        const when = new Date(c.start).toISOString().slice(0, 16).replace("T", " ");
        console.log(`${when}  ${fmt(c.wall_engaged).padStart(5)} engaged = agent ${fmt(c.agent_work)}, wait ${fmt(c.external_wait)}, human ${fmt(c.human_in_loop)}, unobs ${fmt(c.unobserved)}  turns ${c.turns}  par ${c.parallelism.toFixed(2)}  conc ${c.concurrent_sessions}  ${c.session_id.slice(0, 8)}#${c.idx}`);
      }
      break;
    }
    default:
      usage();
  }
} finally {
  store.close();
}
