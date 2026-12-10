#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { backtest, ESTIMATORS } from "./backtest.ts";
import { buildBaseline, clockValue, CLOCKS, DEFAULT_CLOCK, loadUnits, type Clock } from "./baseline.ts";
import { applyRules, digest, rulesDiff } from "./calibrate.ts";
import { defaultConfig, loadRules } from "./config.ts";
import { ingest } from "./ingest.ts";
import { classify, KINDS, SIZES, type Kind, type Size } from "./rules/engine.ts";
import {
  appendEvent, currentBaseline, issueContext, newId, provisional, readReceipts, scoreReceipts, SCOPE_MAX,
  type CloseStatus, type Provisional, type Receipt,
} from "./receipts.ts";
import { Store } from "./store/db.ts";

const fmt = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}` : `${m}m`;
};

function usage(): never {
  console.error(`usage: wallpace <command>
  ingest | chunks [n] | classify | baseline | backtest [--min <sec>]   (all: [--clock task_time|wall_engaged])
  estimate --scope "<one line>" --guess <min> --size S|M|L --prompts <n> [--kind <kind>] [--session <id>]
  final <receipt> <min>          record the estimate given to the user
  receipts [--all]               pending receipts with provisional actuals
  close <receipt> done|merge|paused|abandoned
  score [--clock <clock>]        paired scoring over closed receipts (default: each receipt's own clock)
  digest [--all] [--limit <n>]   calibration digest for this project (prompt samples are printed, never stored)
  rules show | diff <file> | apply <file>`);
  process.exit(2);
}

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv.splice(i, 2)[1] : undefined; };
const minSec = flag("--min");
const clockFlag = flag("--clock") as Clock | undefined;
if (clockFlag !== undefined && !CLOCKS.includes(clockFlag)) { console.error(`wallpace: --clock must be one of ${CLOCKS.join(", ")}`); process.exit(2); }
const clock: Clock = clockFlag ?? DEFAULT_CLOCK;
const clockName = (c: Clock) => (c === "task_time" ? "task time" : "engaged");
const limit = flag("--limit");
const opt = { scope: flag("--scope"), guess: flag("--guess"), size: flag("--size"), prompts: flag("--prompts"), kind: flag("--kind"), session: flag("--session") };
const showAll = argv.includes("--all") ? (argv.splice(argv.indexOf("--all"), 1), true) : false;
const [cmd, arg, arg2] = argv;

function fail(msg: string): never {
  console.error(`wallpace: ${msg}`);
  process.exit(2);
}

function pendingLine(p: Provisional): string {
  const r = p.state.receipt, a = p.actual;
  const actual = a
    ? `${fmt(clockValue(r.clock, a))} ${clockName(r.clock)} (${fmt(a.agentWork)} agent, ${fmt(a.externalWait)} wait, ${fmt(a.unobserved)} other${r.clock === "task_time" ? `; +${fmt(a.humanInLoop)} human` : `, ${fmt(a.humanInLoop)} human`}), ${a.humanPrompts} prompts`
    : "no activity yet";
  const est = p.state.finalEstimate ?? r.baseline?.p50 ?? r.unaidedGuess;
  return `${r.id}  ${r.scope}: ${actual}; est ${fmt(est)}${p.settled ? "  [d]one / [m]erge next / [p]aused / [a]bandoned" : "  (running)"}`;
}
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
        console.log(`${when}  ${fmt(c.wall_engaged - c.human_in_loop).padStart(5)} task = agent ${fmt(c.agent_work)}, wait ${fmt(c.external_wait)}, unobs ${fmt(c.unobserved)}; +human ${fmt(c.human_in_loop)}  turns ${c.turns}  par ${c.parallelism.toFixed(2)}  conc ${c.concurrent_sessions}  ${c.session_id.slice(0, 8)}#${c.idx}`);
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
      const { units, skipped } = loadUnits(store, { clock });
      const b = buildBaseline(units, { ruleVersion: rules.version });
      const path = join(cfg.home, "baseline.json");
      writeFileSync(path, JSON.stringify(b, null, 2) + "\n");
      console.log(`${units.length} units, ${clockName(clock)} (skipped ${skipped.unlabelled} without a task prompt, ${skipped.short} under 1m) → ${path}\n`);
      // The written baseline is keyed by model; the printout drops it for readability.
      const view = buildBaseline(units, { levels: [[], ["kind"], ["kind", "opener"]] });
      const shown = Object.values(view.groups).filter((g) => g.n >= b.minN).sort((a, b) => a.key.localeCompare(b.key));
      for (const g of shown) console.log(`${g.key.padEnd(28)} n ${String(g.n).padStart(5)}  sess ${String(g.sessions).padStart(4)}  P50 ${fmt(g.p50).padStart(5)}  P80 ${fmt(g.p80).padStart(5)}`);
      break;
    }
    case "backtest": {
      const rules = loadRules(cfg);
      ingest(store, cfg, undefined, rules);
      const { units, skipped } = loadUnits(store, { clock, ...(minSec === undefined ? {} : { minMs: Number(minSec) * 1000 }) });
      const r = backtest(units);
      const day = (t: number) => (Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : "now");
      console.log(`${units.length} units (skipped ${skipped.unlabelled} without a task prompt, ${skipped.short} under the minimum), clock ${clock}`);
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
    case "estimate": {
      const rules = loadRules(cfg);
      const sessionId = opt.session ?? process.env.CLAUDE_CODE_SESSION_ID;
      if (!sessionId) fail("no session: pass --session or run inside Claude Code");
      const scope = (opt.scope ?? "").trim();
      if (!scope || scope.length > SCOPE_MAX || /[\r\n]/.test(scope)) fail(`--scope must be one line of 1-${SCOPE_MAX} chars`);
      const guess = Number(opt.guess);
      if (!(guess > 0)) fail("--guess <minutes> is required: lock your unaided guess before seeing the baseline");
      const size = opt.size?.toUpperCase() as Size;
      if (!(SIZES as readonly string[]).includes(size)) fail("--size S|M|L is required (your own judgment of the work)");
      const prompts = Number(opt.prompts);
      if (!(Number.isInteger(prompts) && prompts >= 1)) fail("--prompts <n> is required: how many prompts from the user you expect until done (≥ 1)");
      if (opt.kind && ![...KINDS, "unclassified"].includes(opt.kind)) fail(`--kind must be one of ${[...KINDS, "unclassified"].join(", ")}`);
      ingest(store, cfg, undefined, rules);

      const states = readReceipts(cfg);
      const pending = provisional(store, cfg, [...states.values()].filter((s) => !s.closed)).filter((p) => p.settled);
      if (pending.length > 0) {
        console.log("Pending receipts: ask the user, then run `wallpace close <id> done|merge|paused|abandoned`:");
        for (const p of pending) console.log("  " + pendingLine(p));
        console.log("");
      }

      const now = Date.now();
      const kind = (opt.kind as Kind | undefined) ?? classify(scope, rules)?.kind ?? "unclassified";
      const { opener, model } = issueContext(store, sessionId, now);
      const base = currentBaseline(store, rules.version, clock);
      const ref = base.lookup({ kind, opener, model: model ?? "unknown" });
      const receipt: Receipt = {
        t: "receipt", v: 1, id: newId(now), issuedAt: now, sessionId, scope, kind, kindSource: opt.kind ? "explicit" : "rules",
        size, opener, model, clock, unaidedGuess: Math.round(guess * 60_000), predictedHumanPrompts: prompts,
        baseline: ref && { p50: Math.round(ref.p50), p80: Math.round(ref.p80), n: ref.n, key: ref.key, path: ref.path },
        ruleVersion: rules.version, dataCutoff: base.cutoff,
      };
      appendEvent(cfg, receipt);
      console.log(`Receipt ${receipt.id}: kind ${kind} (${receipt.kindSource}), size ${size}, ${opener === "first" ? "session opener" : "later in session"}, model ${model ?? "unknown"}`);
      console.log(`Unaided guess locked: ${fmt(receipt.unaidedGuess)} ${clockName(clock)}, ${prompts} prompts.`);
      if (ref) {
        console.log(`Baseline ${ref.key}: P50 ${fmt(ref.p50)}, P80 ${fmt(ref.p80)} ${clockName(clock)} (n ${ref.n}).`);
        const warnings: string[] = [];
        if (ref.key !== ref.path[0]) warnings.push(`fell back from ${ref.path[0]} (too little history)`);
        if (ref.n < 30) warnings.push(`thin support (n ${ref.n})`);
        const ratio = receipt.unaidedGuess / ref.p50;
        if (ratio > 3 || ratio < 1 / 3) warnings.push(`your guess is ${ratio > 1 ? `${ratio.toFixed(1)}× above` : `${(1 / ratio).toFixed(1)}× below`} the baseline P50`);
        warnings.push("history tends to over-predict recent work slightly");
        console.log(`Notes: ${warnings.join("; ")}.`);
      } else console.log("No baseline yet (no history).");
      console.log(`Record the estimate you give the user: wallpace final ${receipt.id} <minutes>`);
      break;
    }
    case "final": {
      const states = readReceipts(cfg);
      if (!arg || !states.has(arg)) fail(`unknown receipt ${arg ?? ""}`);
      const min = Number(arg2);
      if (!(min > 0)) fail("usage: wallpace final <receipt> <minutes>");
      appendEvent(cfg, { t: "final", id: arg, at: Date.now(), finalEstimate: Math.round(min * 60_000) });
      console.log(`${arg}: final estimate ${fmt(min * 60_000)} recorded.`);
      break;
    }
    case "receipts": {
      ingest(store, cfg);
      const states = [...readReceipts(cfg).values()].filter((s) => showAll || !s.closed);
      if (states.length === 0) { console.log(showAll ? "No receipts." : "No pending receipts."); break; }
      for (const p of provisional(store, cfg, states.filter((s) => !s.closed))) console.log(pendingLine(p));
      for (const s of states.filter((s) => s.closed)) {
        const a = s.closed!.actual;
        console.log(`${s.receipt.id}  ${s.receipt.scope}: ${s.closed!.status}${a ? `, ${fmt(clockValue(s.receipt.clock, a))} ${clockName(s.receipt.clock)} vs est ${fmt(s.finalEstimate ?? s.receipt.baseline?.p50 ?? s.receipt.unaidedGuess)}` : ""}`);
      }
      break;
    }
    case "close": {
      ingest(store, cfg);
      const states = readReceipts(cfg);
      const st = arg ? states.get(arg) : undefined;
      if (!st) fail(`unknown receipt ${arg ?? ""}`);
      if (st.closed) fail(`${arg} is already closed (${st.closed.status})`);
      const choice = ({ d: "done", m: "merge", p: "paused", a: "abandoned" } as Record<string, string>)[arg2 ?? ""] ?? arg2;
      if (choice === "merge") {
        appendEvent(cfg, { t: "extend", id: st.receipt.id, at: Date.now() });
        console.log(`${arg}: window extended to the next chunk; still pending.`);
        break;
      }
      if (choice !== "done" && choice !== "paused" && choice !== "abandoned") fail("usage: wallpace close <receipt> done|merge|paused|abandoned");
      const [p] = provisional(store, cfg, [st]);
      appendEvent(cfg, { t: "close", id: st.receipt.id, at: Date.now(), status: choice as CloseStatus, actual: p?.actual ?? null });
      console.log(`${arg}: ${choice}${p?.actual ? `, ${fmt(clockValue(st.receipt.clock, p.actual))} ${clockName(st.receipt.clock)}` : ""}.`);
      break;
    }
    case "score": {
      const s = scoreReceipts(readReceipts(cfg).values(), clockFlag);
      if (s.n === 0) { console.log("No closed (done) receipts yet."); break; }
      const f = (x: number) => (Number.isFinite(x) ? `${x.toFixed(2)} (×${Math.exp(x).toFixed(1)})` : "–");
      console.log(`${s.n} done receipts, scored on ${clockFlag ?? "each receipt's own clock"}. Median |log(actual/estimate)|, lower is better:`);
      console.log(`  unaided guess   ${f(s.guess)}\n  baseline P50    ${f(s.baseline)}\n  final estimate  ${f(s.final)}`);
      console.log(`  baseline P80 coverage ${Number.isFinite(s.baselineCover80) ? `${(s.baselineCover80 * 100).toFixed(0)}%` : "–"}; predicted prompts ${f(s.prompts)}`);
      break;
    }
    case "digest": {
      const rules = loadRules(cfg);
      const d = digest(cfg, rules, process.cwd(), { all: showAll, ...(limit ? { limit: Number(limit) } : {}) });
      console.log(`rules ${rules.version} (${cfg.rulesPath}); ${showAll ? "all projects" : "this project"}: ${d.files} transcripts, ${d.prompts} human/peer prompts`);
      console.log("labels: " + Object.entries(d.byKind).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", "));
      console.log(`\n${d.samples.length} unclassified prompts (first 160 chars; shown here only, not stored):`);
      for (const x of d.samples) console.log(`- ${x}`);
      break;
    }
    case "rules": {
      const rules = loadRules(cfg);
      if (arg === "show") { console.log(`${cfg.rulesPath} (version ${rules.version})`); break; }
      if (!arg2) fail("usage: wallpace rules diff|apply <file>");
      if (arg === "diff") {
        const d = rulesDiff(cfg, store, rules, arg2);
        const pct = (n: number) => `${((n / d.chunks) * 100).toFixed(1)}%`;
        console.log(`current ${d.current} → candidate ${d.candidate}; ${d.chunks} chunks`);
        console.log(`unclassified: ${d.unclassified.current} (${pct(d.unclassified.current)}) → ${d.unclassified.candidate} (${pct(d.unclassified.candidate)})`);
        console.log(`backtest kind+opener+model pin50/pin80: ${d.score.current.pinball50.toFixed(3)}/${d.score.current.pinball80.toFixed(3)} → ${d.score.candidate.pinball50.toFixed(3)}/${d.score.candidate.pinball80.toFixed(3)} (lower is better)`);
        console.log("label changes: " + (d.transitions.length ? d.transitions.slice(0, 15).map((t) => `${t.from}→${t.to} ${t.n}`).join(", ") : "none"));
      } else if (arg === "apply") {
        const backup = applyRules(cfg, arg2);
        const next = defaultConfig();
        const nextRules = loadRules(next);
        ingest(store, next, undefined, nextRules);
        const { units } = loadUnits(store);
        writeFileSync(join(next.home, "baseline.json"), JSON.stringify(buildBaseline(units, { ruleVersion: nextRules.version }), null, 2) + "\n");
        console.log(`installed ${next.rulesPath} (version ${nextRules.version})${backup ? `; previous kept as ${backup}` : ""}; index and baseline.json rebuilt.`);
      } else usage();
      break;
    }
    default:
      usage();
  }
} finally {
  store.close();
}
