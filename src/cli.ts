#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { backtest, ESTIMATORS } from "./backtest.ts";
import { buildBaseline, loadUnits } from "./baseline.ts";
import { defaultConfig, loadRules } from "./config.ts";
import { ingest } from "./ingest.ts";
import { KINDS, SIZES } from "./rules/engine.ts";
import { Store } from "./store/db.ts";

const fmt = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}` : `${m}m`;
};

function usage(): never {
  console.error("usage: wallpace <ingest | chunks [n] | classify | baseline | backtest>");
  process.exit(2);
}

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv.splice(i, 2)[1] : undefined; };
const minWallSec = flag("--min-wall");
const [cmd, arg] = argv;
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
    case "classify": {
      const rules = loadRules(cfg);
      ingest(store, cfg, undefined, rules);
      const rows = store.db.query<{ kind: string | null; size: string | null; n: number; ms: number }, []>(
        "SELECT kind, size, count(*) n, sum(wall_engaged) ms FROM chunks GROUP BY kind, size").all();
      const total = rows.reduce((a, r) => a + r.n, 0);
      const cell = new Map(rows.map((r) => [`${r.kind}|${r.size}`, r]));
      console.log(`rules ${rules.version} (${cfg.rulesPath}); ${total} chunks\n`);
      console.log(`${"kind".padEnd(13)}${SIZES.map((z) => z.padStart(7)).join("")}   total   engaged`);
      for (const k of [...KINDS, "unclassified", null]) {
        const rs = SIZES.map((z) => cell.get(`${k}|${z}`)?.n ?? 0);
        const none = k === null ? (cell.get("null|null")?.n ?? 0) : 0;
        const n = rs.reduce((a, b) => a + b, 0) + none;
        const ms = [...SIZES.map((z) => cell.get(`${k}|${z}`)?.ms ?? 0), k === null ? (cell.get("null|null")?.ms ?? 0) : 0].reduce((a, b) => a + b, 0);
        console.log(`${(k ?? "(no task)").padEnd(13)}${rs.map((x) => String(x).padStart(7)).join("")}${String(n).padStart(8)}${fmt(ms).padStart(10)}`);
      }
      const feats = new Map<string, number>();
      for (const r of store.db.query<{ features: string | null }, []>("SELECT features FROM chunks").all())
        for (const f of Object.keys(JSON.parse(r.features ?? "{}"))) feats.set(f, (feats.get(f) ?? 0) + 1);
      console.log("\nrule hits (chunks): " + [...feats].sort((a, b) => b[1] - a[1]).map(([f, n]) => `${f} ${n}`).join(", "));
      break;
    }
    case "baseline": {
      const rules = loadRules(cfg);
      ingest(store, cfg, undefined, rules);
      const { units, skipped } = loadUnits(store);
      const b = buildBaseline(units, { ruleVersion: rules.version });
      const path = join(cfg.home, "baseline.json");
      writeFileSync(path, JSON.stringify(b, null, 2) + "\n");
      console.log(`${units.length} units (skipped ${skipped.unlabelled} without a task prompt, ${skipped.short} under 1m) → ${path}\n`);
      // The written baseline is keyed by model; the printout drops it for readability.
      const view = buildBaseline(units, { levels: [[], ["kind"], ["kind", "opener"]] });
      const shown = Object.values(view.groups).filter((g) => g.n >= b.minN).sort((a, b) => a.key.localeCompare(b.key));
      for (const g of shown) console.log(`${g.key.padEnd(28)} n ${String(g.n).padStart(5)}  sess ${String(g.sessions).padStart(4)}  P50 ${fmt(g.p50).padStart(5)}  P80 ${fmt(g.p80).padStart(5)}`);
      break;
    }
    case "backtest": {
      const rules = loadRules(cfg);
      ingest(store, cfg, undefined, rules);
      const { units, skipped } = loadUnits(store, minWallSec === undefined ? undefined : Number(minWallSec) * 1000);
      const r = backtest(units);
      const day = (t: number) => (Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : "now");
      console.log(`${units.length} units (skipped ${skipped.unlabelled} without a task prompt, ${skipped.short} under the minimum wall)`);
      for (const f of r.folds) console.log(`fold ${f.index}: ${day(f.from)} → ${day(f.to)}  train ${f.train}  test ${f.test}`);
      console.log(`\n${"estimator".padEnd(18)}${"pin50".padStart(8)}${"pin80".padStart(8)}${"med|log|".padStart(10)}${"cov80".padStart(7)}${"bias".padStart(7)}  folds won vs pooled (50/80)`);
      for (const e of ESTIMATORS) {
        const o = r.overall[e.name]!;
        const won50 = r.folds.filter((f) => f.scores[e.name]!.pinball50 < f.scores.pooled!.pinball50).length;
        const won80 = r.folds.filter((f) => f.scores[e.name]!.pinball80 < f.scores.pooled!.pinball80).length;
        console.log(`${(e.name + (e.oracle ? " *" : "")).padEnd(18)}${o.pinball50.toFixed(3).padStart(8)}${o.pinball80.toFixed(3).padStart(8)}${o.medAbsLog50.toFixed(2).padStart(10)}${(o.cover80 * 100).toFixed(0).padStart(6)}%${o.bias50.toFixed(2).padStart(7)}  ${won50}/${r.folds.length} ${won80}/${r.folds.length}`);
      }
      console.log("* oracle: uses actual prompt counts, known only after the work (ceiling for a predicted-rounds estimator)");
      const best = ["kind+size", "kind+size+model"].map((n) => ({ n, s: r.overall[n]! })).sort((a, b) => a.s.pinball50 + a.s.pinball80 - b.s.pinball50 - b.s.pinball80)[0]!;
      const beats = (other: string) => best.s.pinball50 < r.overall[other]!.pinball50 && best.s.pinball80 < r.overall[other]!.pinball80;
      console.log(`\nGate 1: ${best.n} ${beats("pooled") ? "beats" : "does NOT beat"} pooled; ${beats("human×fit") ? "beats" : "does NOT beat"} human×fit (oracle)`);
      console.log("pooled per-fold bias: " + r.folds.map((f) => f.scores.pooled!.bias50.toFixed(2)).join(" "));
      break;
    }
    default:
      usage();
  }
} finally {
  store.close();
}
