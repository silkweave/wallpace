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
  ADJUSTMENTS, appendEvent, calibrate, composePathFinal, estimateOf, combineActuals, isSelfClaimed, teamEffort, composeFinal, criticalPath, measuredWaits, scoreAdjustments, taskStart, trackRecord, windowFloor,
  type Adjustment, type AdjustCode, currentBaseline, EXCLUDE_REASONS, issueContext, newId, provisional, readHistory, readReceipts, remeasure,
  MIN_CODE_N, scoreReceipts, SCOPE_MAX, suspicious, type Actual, type CloseStatus, type ExcludeReason, type Provisional, type Receipt, type ReceiptState,
} from "./receipts.ts";
import { Store } from "./store/db.ts";

const fmt = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}` : `${m}m`;
};

function usage(): never {
  console.error(`usage: wallpace <command>
  setup [--yes] | doctor         install the agent plugin and build your baseline | check without changing anything
  ingest | chunks [n] | classify | baseline | backtest [--min <sec>]   (all: [--clock task_time|wall_engaged])
  estimate --scope "<one line>" --guess <min> --size S|M|L --prompts <n> [--kind <kind>] [--session <id>] [--start]
                                 planned by default: no clock until \`start\` at the go; --start: the user already
                                 asked for the work, measure from the prompt that started it (--plan: the default)
  start <receipt> [--from-now] [--session <id>]
                                 open a planned receipt's window (from the prompt that gave the go)
  delete <receipt>               remove a receipt created by mistake, with its sub-tasks (the log keeps a record)
  final <receipt> [--p80 | --path] [--adjust <code>:+<min>]... [--replan]
                                 issue the forecast: the baseline P50 as is (default), its P80 for a named risk,
                                 or (team receipts, after declaring sub-tasks) the planned critical path, plus
                                 coded waits (codes: wallpace final --codes). Issued once; --replan records a
                                 later forecast for the record (never scored)
  subtask <receipt> --scope "<one line>" --guess <min> [--size S|M|L] [--prompts <n>] [--kind <kind>]
          [--p80] [--adjust <code>:+<min>]... [--after <subtask>] [--serial <min>]
                                 declare a sub-task for another session with its computed estimate; prints the id
                                 to hand over (--after: a sub-task that must finish first; --serial: the last
                                 minutes of it need a shared one-at-a-time resource, e.g. a shared verify)
  claim <subtask> [--session <id>] [--from-now]
                                 bind a handed-over sub-task to this session (window starts at the hand-off)
  receipts [--all]               pending receipts with provisional actuals
  receipts --history <receipt>   every event of a receipt, corrections included
  close <receipt> done|merge|paused|abandoned [--force]   (--force: close a parent with sub-tasks still open)
  resume <receipt> [--from-start] [--session <id>]
                                 continue a paused receipt in this session (--from-start: from the start of
                                 this session's current chunk, for work done before resuming)
  reopen <receipt>               undo a close (any status); the window is measured again
  amend <receipt> [--from <time>] [--to <time>]
                                 move the current window's start/end (time: HH:MM today, ISO, or epoch ms)
  exclude <receipt> --reason scope-changed|mismeasured|test|duplicate   leave out of scoring
  include <receipt>              score it again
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
const adjustArgs: string[] = [];
for (let i = argv.indexOf("--adjust"); i >= 0; i = argv.indexOf("--adjust")) adjustArgs.push(argv.splice(i, 2)[1] ?? "");
const p80 = argv.includes("--p80") ? (argv.splice(argv.indexOf("--p80"), 1), true) : false;
const pathFlag = argv.includes("--path") ? (argv.splice(argv.indexOf("--path"), 1), true) : false;
const listCodes = argv.includes("--codes") ? (argv.splice(argv.indexOf("--codes"), 1), true) : false;
const boolFlag = (name: string) => (argv.includes(name) ? (argv.splice(argv.indexOf(name), 1), true) : false);
const replan = boolFlag("--replan");
const planFlag = boolFlag("--plan");
const startNow = boolFlag("--start");
const force = boolFlag("--force");
const fromNow = boolFlag("--from-now");
const afterOpt = flag("--after");
const serialOpt = flag("--serial");
const timeOpt = { from: flag("--from"), to: flag("--to") };
const reasonOpt = flag("--reason");
const historyOf = flag("--history");
const fromStart = argv.includes("--from-start") ? (argv.splice(argv.indexOf("--from-start"), 1), true) : false;
const showAll = argv.includes("--all") ? (argv.splice(argv.indexOf("--all"), 1), true) : false;
const [cmd, arg, arg2] = argv;

function fail(msg: string): never {
  console.error(`wallpace: ${msg}`);
  process.exit(2);
}

/** HH:MM[:SS] (today, local; yesterday if that is still ahead), ISO date-time, or epoch ms. */
function parseTime(s: string, now = Date.now()): number {
  if (/^\d{12,}$/.test(s)) return Number(s);
  const hm = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (hm) {
    const d = new Date(now);
    d.setHours(Number(hm[1]), Number(hm[2]), Number(hm[3] ?? 0), 0);
    return d.getTime() > now ? d.getTime() - 86_400_000 : d.getTime();
  }
  const t = Date.parse(s);
  if (!Number.isFinite(t)) fail(`can't read time "${s}" (use HH:MM, ISO or epoch ms)`);
  return t;
}

const clockTime = (t: number) => new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });

const CODE_HELP: Record<keyof typeof ADJUSTMENTS, string> = {
  build: "a build known to take minutes (native, container, release)", ci: "a CI run to wait for", deploy: "a deploy to wait for",
  external: "a wait on an external system known to take minutes (store review, DNS, vendor console)",
};
const codesText = () => (Object.keys(ADJUSTMENTS) as (keyof typeof ADJUSTMENTS)[]).map((c) => `  ${c} (+): ${CODE_HELP[c]}`).join("\n") +
  "\n  Only for waits known to take minutes; size the minutes from the measured waits above when listed.";

/** Parse --adjust flags (active codes only, each once, positive minutes). */
function parseAdjustments(): Adjustment[] {
  const out = adjustArgs.map((x): Adjustment => {
    const m = /^([a-z-]+):\+?(\d+(?:\.\d+)?)$/.exec(x);
    if (!m) fail(`--adjust ${x}: expected <code>:+<min>`);
    if (!(m[1]! in ADJUSTMENTS)) fail(`unknown adjustment code ${m[1]}; codes:\n${codesText()}`);
    const ms = Math.round(Number(m[2]) * 60_000);
    if (!(ms > 0)) fail(`--adjust ${x}: minutes must be > 0`);
    return { code: m[1] as AdjustCode, ms };
  });
  if (new Set(out.map((a) => a.code)).size < out.length) fail("each adjustment code once");
  return out;
}

const adjText = (adj: Adjustment[]) => adj.map((a) => ` ${a.ms > 0 ? "+" : "-"} ${fmt(Math.abs(a.ms))} ${a.code}`).join("");
const factorText = (f: number) => (f >= 1 ? `${f.toFixed(1)}× high` : `${(1 / f).toFixed(1)}× low`);

function waitsLine(sessionId: string): string | null {
  const w = measuredWaits(store, sessionId).filter((x) => x.n >= 3);
  if (w.length === 0) return null;
  const sec = (ms: number) => (ms >= 90_000 ? fmt(ms) : `${Math.round(ms / 1000)}s`);
  return `Measured waits in this project (median per step): ${w.map((x) => `${x.category} ${sec(x.median)} (n ${x.n})`).join(", ")}.`;
}

/** After a sub-task changed, refresh its closed parent's actual (window bounds kept). */
function refreshParent(childId: string): void {
  const pid = readReceipts(cfg).get(childId)?.receipt.parent;
  if (pid) refreshParentOf(pid);
}

function refreshParentOf(pid: string): void {
  const states = readReceipts(cfg);
  const parent = states.get(pid);
  if (!parent?.closed) return;
  const was = parent.closed.actual;
  const frozen: ReceiptState = { ...parent, windowTo: parent.windowTo ?? was?.end ?? null };
  const actual = remeasure(store, cfg, frozen, states.values());
  if (JSON.stringify(actual) === JSON.stringify(was)) return;
  appendEvent(cfg, { t: "remeasure", id: parent.receipt.id, at: Date.now(), actual });
  console.log(`Parent ${parent.receipt.id} re-measured: ${was ? actualText(parent.receipt, was) : "nothing"} → ${actual ? actualText(parent.receipt, actual) : "nothing"}.`);
}

function trackLine(states: Iterable<ReceiptState>, model: string | null, c?: Clock): string {
  const t = trackRecord(states, model, c);
  if (t.n === 0) return "Your track record: none yet.";
  const g = factorText(t.guessFactor);
  const adj = t.adjusted ? `; moving off the baseline made the estimate worse in ${t.worse} of ${t.adjusted}` : "";
  return `Your track record (${t.n} done receipt${t.n > 1 ? "s" : ""}${t.model ? `, ${t.model}` : ", all models"}): unaided guesses ran ${g}${adj}.`;
}

function actualText(r: Receipt, a: Actual): string {
  const del = a.delegatedWait ? `, ${fmt(a.delegatedWait)} delegated` : "";
  const peer = a.peerWait ? fmt(a.peerWait) : "";
  return `${fmt(clockValue(r.clock, a))} ${clockName(r.clock)} (${fmt(a.agentWork)} agent, ${fmt(a.externalWait)} wait${del}, ${fmt(a.unobserved)} other${r.clock === "task_time" ? `; +${fmt(a.humanInLoop)} human${peer ? `, +${peer} peer` : ""}` : `, ${fmt(a.humanInLoop)} human${peer ? `, ${peer} peer` : ""}`}), ${a.humanPrompts} prompts`;
}


function pendingLine(p: Provisional): string {
  const r = p.state.receipt, a = p.actual;
  if (p.state.planned) return `${r.id}  ${r.scope}: planned, no clock yet; est ${fmt(estimateOf(p.state))}  (at the go: wallpace start ${r.id})`;
  if (!p.state.claimed) return `${r.id}  ${r.scope}: not claimed yet; est ${fmt(estimateOf(p.state))}  (hand-off: wallpace claim ${r.id})`;
  return `${r.id}  ${r.scope}: ${a ? actualText(r, a) : "no activity yet"}; est ${fmt(estimateOf(p.state))}${p.settled ? "  [d]one / [m]erge next / [p]aused / [a]bandoned" : "  (running)"}`;
}

/** Receipts as a tree (sub-tasks indented under their parent), with a team roll-up under each parent. */
function printReceipts(shown: ReceiptState[], all: ReceiptState[]): void {
  const open = new Map(provisional(store, cfg, shown.filter((s) => !s.closed), Date.now(), all).map((p) => [p.state.receipt.id, p]));
  const actualOf = (s: ReceiptState) => (s.closed ? s.closed.actual : open.get(s.receipt.id)?.actual ?? null);
  const ids = new Set(shown.map((s) => s.receipt.id));
  const print = (s: ReceiptState, depth: number) => {
    const pad = "  ".repeat(depth) + (depth ? "└ " : "");
    const a = s.closed?.actual;
    console.log(pad + (s.closed
      ? `${s.receipt.id}  ${s.receipt.scope}: ${s.closed.status}${s.excluded ? ` (excluded: ${s.excluded})` : ""}${a ? `, ${actualText(s.receipt, a)} vs est ${fmt(estimateOf(s))}` : ""}${s.closed.status === "paused" ? `  (continue: wallpace resume ${s.receipt.id})` : ""}`
      : pendingLine(open.get(s.receipt.id)!)));
    const kids = all.filter((c) => c.receipt.parent === s.receipt.id);
    for (const c of kids) if (ids.has(c.receipt.id)) print(c, depth + 1);
    const pa = actualOf(s);
    if (kids.length > 0 && pa) {
      const e = teamEffort(pa, kids, all, actualOf, s.receipt.clock);
      const incomplete = kids.some((c) => !c.closed) || e.unmeasured > 0;
      const here = s.receipt.parent ? "here" : "lead";
      const ownText = e.selfWork > 0 ? `${fmt(e.own)} ${here} (${fmt(e.selfWork)} own parts + ${fmt(e.own - e.selfWork)} coordination)` : `${fmt(e.own)} ${s.receipt.parent ? "here" : "lead/coordination"}`;
      console.log(`${"  ".repeat(depth + 1)}team${incomplete ? " (provisional)" : ""}: ${fmt(e.elapsed)} elapsed, effort ${fmt(e.total)} (${ownText} + ${fmt(e.subtasks)} in other sessions' sub-tasks${e.unmeasured ? `, ${e.unmeasured} unmeasured` : ""}), parallelism ${e.parallelism.toFixed(1)}; planned critical path ${fmt(criticalPath(s.receipt.id, all))}`);
    }
  };
  for (const s of shown) if (!s.receipt.parent || !ids.has(s.receipt.parent)) print(s, 0);
}
if (cmd === "setup" || cmd === "doctor") {
  const { setup } = await import("./setup.ts");
  process.exit(await setup(argv.slice(1), cmd));
}
if (cmd === "--version" || cmd === "-v") {
  console.log((await import("../package.json")).version);
  process.exit(0);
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
        console.log(`${when}  ${fmt(clockValue("task_time", { wallEngaged: c.wall_engaged, humanInLoop: c.human_in_loop, peerWait: c.peer_wait })).padStart(5)} task = agent ${fmt(c.agent_work)}, wait ${fmt(c.external_wait)}, unobs ${fmt(c.unobserved)}; +human ${fmt(c.human_in_loop)}${c.peer_wait ? `, +peer ${fmt(c.peer_wait)}` : ""}  turns ${c.turns}  par ${c.parallelism.toFixed(2)}  conc ${c.concurrent_sessions}  ${c.session_id.slice(0, 8)}#${c.idx}`);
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
      if (!(Number.isInteger(prompts) && prompts >= 0)) fail("--prompts <n> is required: messages from the user you expect until done, counting the one that started the task (0 if an agent handed it over)");
      if (opt.kind && ![...KINDS, "unclassified"].includes(opt.kind)) fail(`--kind must be one of ${[...KINDS, "unclassified"].join(", ")}`);
      ingest(store, cfg, undefined, rules);

      const states = readReceipts(cfg);
      const pending = provisional(store, cfg, [...states.values()].filter((s) => !s.closed), Date.now(), states.values()).filter((p) => p.settled);
      if (pending.length > 0) {
        console.log("Pending receipts: ask the user, then run `wallpace close <id> done|merge|paused|abandoned`:");
        for (const p of pending) console.log("  " + pendingLine(p));
        console.log("");
      }

      const now = Date.now();
      const kind = (opt.kind as Kind | undefined) ?? classify(scope, rules)?.kind ?? "unclassified";
      const { opener, model } = issueContext(store, sessionId, now, states.values());
      const base = currentBaseline(store, rules.version, clock);
      const ref = base.lookup({ kind, opener, model: model ?? "unknown" });
      if (planFlag && startNow) fail("--plan and --start exclude each other (planned is the default)");
      const windowFrom = !startNow ? undefined : fromNow ? now : taskStart(store, cfg, sessionId, now, windowFloor(states.values(), sessionId, now));
      const unaidedGuess = Math.round(guess * 60_000);
      const calibratedGuess = calibrate(unaidedGuess, trackRecord(states.values(), model, clock));
      const receipt: Receipt = {
        t: "receipt", v: 1, id: newId(now), issuedAt: now, ...(windowFrom !== undefined ? { windowFrom } : { planned: true as const }), sessionId, scope, kind, kindSource: opt.kind ? "explicit" : "rules",
        size, opener, model, clock, unaidedGuess, ...(calibratedGuess ? { calibratedGuess } : {}), predictedHumanPrompts: prompts,
        baseline: ref && { p50: Math.round(ref.p50), p80: Math.round(ref.p80), n: ref.n, key: ref.key, path: ref.path },
        ruleVersion: rules.version, dataCutoff: base.cutoff,
      };
      appendEvent(cfg, receipt);
      console.log(`Receipt ${receipt.id}: kind ${kind} (${receipt.kindSource}), size ${size}, ${opener === "first" ? "session opener" : "later in session"}, model ${model ?? "unknown"}`);
      console.log(`Unaided guess locked: ${fmt(receipt.unaidedGuess)} ${clockName(clock)}, ${prompts} prompts. ${windowFrom === undefined ? `Planned: no clock runs until the go (wallpace start ${receipt.id}).` : `Measured from ${windowFrom < now ? `the prompt that started the task (${clockTime(windowFrom)})` : "now"}.`}`);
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
      console.log(trackLine(states.values(), model, clock));
      const waits = waitsLine(sessionId);
      if (waits) console.log(waits);
      console.log(`Issue your forecast (once): wallpace final ${receipt.id}  (baseline P50 as is; --p80 for a named risk; --adjust <code>:+<min> for a wait known to take minutes)`);
      console.log(`Adjustment codes:\n${codesText()}`);
      break;
    }
    case "final": {
      if (listCodes) { console.log(codesText()); break; }
      const states = readReceipts(cfg);
      const st = arg ? states.get(arg) : undefined;
      if (!st) fail(`unknown receipt ${arg ?? ""}`);
      if (arg2 !== undefined) fail("the final is computed, not typed: use the baseline P50 as is, --p80, or --adjust <code>:+<min> (codes: wallpace final --codes)");
      if (st.closed) fail(`${arg} is closed (${st.closed.status}): a forecast is issued before the work, not after`);
      if (st.finalEstimate !== null && !replan) fail(`${arg} already has its forecast (${fmt(st.finalEstimate)}); it is final. To record a new plan for reference (not scored): add --replan`);
      const adjustments = parseAdjustments();
      if (pathFlag && p80) fail("--path and --p80 don't combine: the path's bound already uses the sub-tasks' P80s");
      const pc = pathFlag ? composePathFinal(st.receipt.id, states.values(), adjustments) : null;
      if (pathFlag && !pc) fail(`--path: ${arg} has no sub-tasks yet; declare them first (wallpace subtask ${arg} ...)`);
      const c = pc ?? composeFinal(st.receipt, p80 ? "p80" : "p50", adjustments);
      appendEvent(cfg, { t: "final", id: st.receipt.id, at: Date.now(), finalEstimate: c.final, basis: c.basis, adjustments, ...(st.finalEstimate !== null ? { replan: true } : {}) });
      const b = st.receipt.baseline;
      const how = c.basis === "guess" ? "no baseline: your guess" : c.basis === "path" ? `planned critical path of the sub-tasks${b ? `; solo baseline P50 ${fmt(b.p50)}` : ""}` : `baseline ${c.basis.toUpperCase()} ${fmt(c.basis === "p80" ? b!.p80 : b!.p50)}`;
      if (st.finalEstimate !== null) { console.log(`${st.receipt.id}: replan ${fmt(c.final)} recorded (${how}${adjText(adjustments)}); the issued forecast ${fmt(st.finalEstimate)} stays the scored one.`); break; }
      console.log(`${st.receipt.id}: final ${fmt(c.final)} (${how}${adjText(adjustments)}).`);
      if (b && c.basis !== "path" && c.final > b.p80) console.log(`Note: above the baseline P80 (${fmt(b.p80)}); that needs waits that clearly add more than the whole baseline.`);
      const t = trackRecord(states.values(), st.receipt.model, st.receipt.clock);
      const gut = t.n ? ` My unaided guess was ${fmt(st.receipt.unaidedGuess)}; my unaided guesses have run ${factorText(t.guessFactor)} (${t.n} tasks).` : "";
      console.log(`Tell the user, in these words: "${c.bound > c.final ? `About ${fmt(c.final)}, plan for up to ${fmt(c.bound)}` : `Plan for about ${fmt(c.final)}`} (wallpace${c.basis === "guess" ? ", no history yet" : ""}).${gut}"`);
      break;
    }
    case "receipts": {
      if (historyOf) {
        const hist = readHistory(cfg, historyOf);
        if (hist.length === 0) fail(`unknown receipt ${historyOf}`);
        for (const e of hist) {
          const what = e.t === "receipt" ? `${e.planned ? "planned" : "issued"} in ${e.sessionId.slice(0, 8)}: "${e.scope}", guess ${fmt(e.unaidedGuess)}, baseline P50 ${e.baseline ? fmt(e.baseline.p50) : "–"}`
            : e.t === "subtask" ? `sub-task ${e.id} declared: "${e.scope}", guess ${fmt(e.unaidedGuess)}${e.finalEstimate ? `, estimate ${fmt(e.finalEstimate)}` : ""}${e.after ? `, after ${e.after}` : ""}${e.serial ? `, serial ${fmt(e.serial)}` : ""}`
            : e.t === "claim" ? `claimed in ${e.sessionId.slice(0, 8)}${e.windowFrom !== undefined && e.windowFrom < e.at ? `, window from ${clockTime(e.windowFrom)}` : ""}`
            : e.t === "final" ? `${e.replan ? "replan (not scored)" : "forecast issued"} ${fmt(e.finalEstimate)}${e.basis ? ` (${e.basis}${(e.adjustments ?? []).map((a) => ` ${a.ms > 0 ? "+" : "-"}${fmt(Math.abs(a.ms))} ${a.code}`).join("")})` : " (typed)"}`
            : e.t === "remeasure" ? `re-measured after a sub-task changed${e.actual ? `: now ${fmt(clockValue("task_time", e.actual))} task time` : ""}`
            : e.t === "extend" ? "merged next chunk"
            : e.t === "close" ? `closed ${e.status}${e.actual ? `: window ${clockTime(e.actual.start)} → ${clockTime(e.actual.end)}, ${fmt(clockValue("task_time", e.actual))} task time, ${e.actual.humanPrompts} prompts` : ""}`
            : e.t === "resume" ? `resumed in ${e.sessionId.slice(0, 8)}, window from ${clockTime(e.at)}`
            : e.t === "reopen" ? "reopened (close undone)"
            : e.t === "start" ? `started in ${e.sessionId.slice(0, 8)}, window from ${clockTime(e.windowFrom ?? e.at)}`
            : e.t === "delete" ? "deleted (created by mistake)"
            : e.t === "amend" ? `amended window${e.from !== undefined ? ` from ${clockTime(e.from)}` : ""}${e.to !== undefined ? ` to ${clockTime(e.to)}` : ""}${e.actual ? `: now ${fmt(clockValue("task_time", e.actual))} task time, ${e.actual.humanPrompts} prompts` : ""}`
            : e.t === "exclude" ? `excluded from scoring (${e.reason})`
            : "included in scoring again";
          const at = e.t === "receipt" ? e.issuedAt : e.at;
          const from = e.t === "receipt" && e.windowFrom !== undefined && e.windowFrom < e.issuedAt ? ` (window from ${clockTime(e.windowFrom)})` : "";
          console.log(`${clockTime(at)}  ${e.id === historyOf ? "" : `${e.id}  `}${what}${from}`);
        }
        break;
      }
      ingest(store, cfg);
      const all = [...readReceipts(cfg).values()];
      // An open family is shown whole, so a closed sub-task still appears under its open parent. Receipts paused
      // in the last two weeks stay listed: they can be resumed.
      const resumable = (s: ReceiptState) => s.closed?.status === "paused" && Date.now() - s.closed.at < 14 * 86_400_000;
      const openRoots = new Set(all.filter((s) => !s.closed || resumable(s)).map((s) => s.receipt.parent ?? s.receipt.id));
      const states = all.filter((s) => showAll || !s.closed || resumable(s) || openRoots.has(s.receipt.parent ?? s.receipt.id) || openRoots.has(s.receipt.id));
      if (states.length === 0) console.log(showAll ? "No receipts." : "No pending receipts.");
      else printReceipts(states, all);
      const sus = suspicious(store, cfg, all);
      if (sus.length > 0) {
        console.log("\nCheck these (measurement looks off):");
        for (const x of sus) console.log(`  ${x.id}: ${x.problem}. Fix: ${x.fix}`);
      }
      break;
    }
    case "reopen": {
      const states = readReceipts(cfg);
      const st = arg ? states.get(arg) : undefined;
      if (!st) fail(`unknown receipt ${arg ?? ""}`);
      if (!st.closed) fail(`${arg} is open already`);
      appendEvent(cfg, { t: "reopen", id: st.receipt.id, at: Date.now() });
      console.log(`Reopened ${st.receipt.id} (was ${st.closed.status}): ${st.receipt.scope}. Its window is measured again; close it with wallpace close ${st.receipt.id} done|paused|abandoned.`);
      if (st.receipt.parent) { ingest(store, cfg); refreshParent(st.receipt.id); }
      break;
    }
    case "amend": {
      ingest(store, cfg);
      const states = readReceipts(cfg);
      const st = arg ? states.get(arg) : undefined;
      if (!st) fail(`unknown receipt ${arg ?? ""}`);
      if (!st.claimed) fail(`${arg} is not claimed yet: there is no window to amend`);
      if (!timeOpt.from && !timeOpt.to) fail("usage: wallpace amend <receipt> [--from <time>] [--to <time>]");
      const now = Date.now();
      const from = timeOpt.from ? parseTime(timeOpt.from, now) : undefined;
      // On a closed receipt the end its close froze stays unless --to moves it (the chunk may have run on since).
      const to = timeOpt.to ? parseTime(timeOpt.to, now) : st.closed?.actual ? st.closed.actual.end : undefined;
      const start = from ?? st.windowStart;
      const end = to ?? st.windowTo ?? undefined;
      if (end !== undefined && end <= start) fail("the window would end before it starts");
      if (from !== undefined && from > now) fail("--from is in the future");
      if (timeOpt.to && to! > now) fail("--to is in the future");
      // Earlier (paused) windows are frozen; the current one may not reach back into them.
      const priorEnd = Math.max(0, ...st.segments.map((a) => a.end));
      if (from !== undefined && from <= priorEnd) fail(`--from must be after the earlier window, which ended ${clockTime(priorEnd)}`);
      const next: ReceiptState = { ...st, windowStart: start, windowTo: to ?? st.windowTo };
      const actual = st.closed ? remeasure(store, cfg, next, [...states.values()].map((s) => (s === st ? next : s)), now) : undefined;
      appendEvent(cfg, { t: "amend", id: st.receipt.id, at: now, ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}), ...(actual !== undefined ? { actual } : {}) });
      const was = st.closed?.actual;
      console.log(`Amended ${st.receipt.id}: window ${clockTime(start)} → ${to !== undefined ? clockTime(to) : st.windowTo !== null ? clockTime(st.windowTo) : "end of chunk"}.`);
      if (st.closed) console.log(`  ${was ? actualText(st.receipt, was) : "nothing measured"}  →  ${actual ? actualText(st.receipt, actual) : "nothing measured"}`);
      if (st.receipt.parent) refreshParent(st.receipt.id);
      break;
    }
    case "exclude": {
      const states = readReceipts(cfg);
      const st = arg ? states.get(arg) : undefined;
      if (!st) fail(`unknown receipt ${arg ?? ""}`);
      if (!(EXCLUDE_REASONS as readonly string[]).includes(reasonOpt ?? "")) fail(`--reason must be one of ${EXCLUDE_REASONS.join(", ")}`);
      appendEvent(cfg, { t: "exclude", id: st.receipt.id, at: Date.now(), reason: reasonOpt as ExcludeReason });
      console.log(`${st.receipt.id} left out of scoring (${reasonOpt}). Undo: wallpace include ${st.receipt.id}`);
      break;
    }
    case "include": {
      const states = readReceipts(cfg);
      const st = arg ? states.get(arg) : undefined;
      if (!st) fail(`unknown receipt ${arg ?? ""}`);
      if (!st.excluded) fail(`${arg} is not excluded`);
      appendEvent(cfg, { t: "include", id: st.receipt.id, at: Date.now() });
      console.log(`${st.receipt.id} is scored again.`);
      break;
    }
    case "start": {
      const sessionId = opt.session ?? process.env.CLAUDE_CODE_SESSION_ID;
      if (!sessionId) fail("no session: pass --session or run inside Claude Code");
      ingest(store, cfg);
      const states = readReceipts(cfg);
      const st = arg ? states.get(arg) : undefined;
      if (!st) fail(`unknown receipt ${arg ?? ""}`);
      if (!st.planned) fail(`${arg} isn't planned: ${st.closed ? `it is closed (${st.closed.status})` : "its clock is already running"}`);
      const now = Date.now();
      // From the prompt that gave the go, not from the planning stretch.
      const windowFrom = fromNow ? now : taskStart(store, cfg, sessionId, now, Math.max(windowFloor(states.values(), sessionId, now), st.receipt.issuedAt));
      appendEvent(cfg, { t: "start", id: st.receipt.id, at: now, sessionId, windowFrom });
      const kids = [...states.values()].filter((c) => c.receipt.parent === st.receipt.id);
      console.log(`Started ${st.receipt.id}: ${st.receipt.scope}. Est ${fmt(estimateOf(st))}; measured from ${windowFrom < now ? clockTime(windowFrom) : "now"}.`);
      if (kids.length) console.log(`Hand off its sub-tasks now (${kids.map((c) => c.receipt.id).join(", ")}); each worker claims its id when it starts.`);
      console.log(`When the task is finished: wallpace close ${st.receipt.id} done`);
      break;
    }
    case "delete": {
      const states = readReceipts(cfg);
      const st = arg ? states.get(arg) : undefined;
      if (!st) fail(`unknown receipt ${arg ?? ""}`);
      const kids = [...states.values()].filter((c) => c.receipt.parent === st.receipt.id);
      appendEvent(cfg, { t: "delete", id: st.receipt.id, at: Date.now() });
      console.log(`Deleted ${st.receipt.id} (${st.receipt.scope})${kids.length ? ` and its ${kids.length} sub-task(s): ${kids.map((c) => c.receipt.id).join(", ")}` : ""}. It no longer counts anywhere; \`receipts --history ${st.receipt.id}\` still shows the record.`);
      if (st.receipt.parent) { ingest(store, cfg); refreshParentOf(st.receipt.parent); }
      break;
    }
    case "resume": {
      const sessionId = opt.session ?? process.env.CLAUDE_CODE_SESSION_ID;
      if (!sessionId) fail("no session: pass --session or run inside Claude Code");
      const states = readReceipts(cfg);
      const st = arg ? states.get(arg) : undefined;
      if (!st) fail(`unknown receipt ${arg ?? ""}`);
      if (st.closed?.status !== "paused") fail(`${arg} is ${st.closed ? st.closed.status : "still open"}; only paused receipts can be resumed`);
      const prior = combineActuals([...st.segments, st.closed.actual]);
      ingest(store, cfg);
      const now = Date.now();
      // Default: from the prompt that started this turn (the request to continue), not from the CLI call.
      let at = fromNow ? now : taskStart(store, cfg, sessionId, now, windowFloor(states.values(), sessionId, now, st));
      if (fromStart) {
        const cur = store.db.query<{ start: number }, [string, number]>(
          "SELECT start FROM chunks WHERE session_id = ? AND start <= ? ORDER BY start DESC LIMIT 1").get(sessionId, at);
        if (!cur) fail("--from-start: no activity in this session yet");
        // Never reach back before the paused window ended (same-session resumes).
        at = Math.max(cur.start, (st.closed.actual?.end ?? 0) + 1);
      }
      appendEvent(cfg, { t: "resume", id: st.receipt.id, at, sessionId });
      console.log(`Resumed ${st.receipt.id}: ${st.receipt.scope}. So far ${prior ? `${fmt(clockValue(st.receipt.clock, prior))} ${clockName(st.receipt.clock)}` : "nothing measured"} against est ${fmt(estimateOf(st))}; this session's window starts ${at < now ? `at ${clockTime(at)}` : "now"}.`);
      console.log(`When the task is finished: wallpace close ${st.receipt.id} done (or paused again).`);
      break;
    }
    case "subtask": {
      const rules = loadRules(cfg);
      const states = readReceipts(cfg);
      const parent = arg ? states.get(arg) : undefined;
      if (!parent) fail(`unknown receipt ${arg ?? ""}`);
      if (parent.closed) fail(`${arg} is already closed (${parent.closed.status})`);
      const scope = (opt.scope ?? "").trim();
      if (!scope || scope.length > SCOPE_MAX || /[\r\n]/.test(scope)) fail(`--scope must be one line of 1-${SCOPE_MAX} chars`);
      const guess = Number(opt.guess);
      if (!(guess > 0)) fail("--guess <minutes> is required: your estimate for this sub-task");
      const size = (opt.size?.toUpperCase() ?? "M") as Size;
      if (!(SIZES as readonly string[]).includes(size)) fail("--size must be S, M or L");
      const prompts = opt.prompts === undefined ? 0 : Number(opt.prompts);
      if (!(Number.isInteger(prompts) && prompts >= 0)) fail("--prompts must be an integer ≥ 0 (messages from a person the worker will need; the hand-off itself is from an agent)");
      if (opt.kind && ![...KINDS, "unclassified"].includes(opt.kind)) fail(`--kind must be one of ${[...KINDS, "unclassified"].join(", ")}`);
      if (afterOpt !== undefined && states.get(afterOpt)?.receipt.parent !== parent.receipt.id) fail(`--after ${afterOpt}: not a sub-task of ${parent.receipt.id}`);
      const serialMin = serialOpt === undefined ? 0 : Number(serialOpt);
      if (serialOpt !== undefined && !(serialMin > 0)) fail("--serial <minutes>: the part of this sub-task that waits its turn on a shared resource, > 0");
      ingest(store, cfg, undefined, rules);
      const now = Date.now();
      const id = newId(now);
      const kind = (opt.kind as Kind | undefined) ?? classify(scope, rules)?.kind ?? "unclassified";
      // The part's baseline at declaration: later-in-session work of this kind, on the declaring session's model.
      const model = parent.receipt.model;
      const base = currentBaseline(store, rules.version, parent.receipt.clock);
      const ref = base.lookup({ kind, opener: "later", model: model ?? "unknown" });
      const baseline = ref && { p50: Math.round(ref.p50), p80: Math.round(ref.p80), n: ref.n, key: ref.key, path: ref.path };
      const unaidedGuess = Math.round(guess * 60_000);
      const adjustments = parseAdjustments();
      const c = composeFinal({ baseline, unaidedGuess }, p80 ? "p80" : "p50", adjustments);
      const calibratedGuess = calibrate(unaidedGuess, trackRecord(states.values(), model, parent.receipt.clock));
      const serial = Math.round(serialMin * 60_000);
      if (serial > c.final) fail(`--serial ${serialMin}: longer than the sub-task's estimate (${fmt(c.final)})`);
      appendEvent(cfg, {
        t: "subtask", v: 1, id, parent: parent.receipt.id, at: now, scope, kind, kindSource: opt.kind ? "explicit" : "rules",
        size, clock: parent.receipt.clock, unaidedGuess, predictedHumanPrompts: prompts, ...(calibratedGuess ? { calibratedGuess } : {}),
        baseline, model, finalEstimate: c.final, basis: c.basis, adjustments, ...(afterOpt ? { after: afterOpt } : {}), ...(serial ? { serial } : {}),
      });
      const how = c.basis === "guess" ? "no baseline: your guess" : `baseline ${c.basis.toUpperCase()} ${fmt(c.basis === "p80" ? baseline!.p80 : baseline!.p50)}${baseline ? ` (${baseline.key}, n ${baseline.n})` : ""}`;
      console.log(`Sub-task ${id} of ${parent.receipt.id}: estimate ${fmt(c.final)}, plan for up to ${fmt(c.bound)} ${clockName(parent.receipt.clock)} (${how}${adjText(adjustments)}); your guess ${fmt(unaidedGuess)} is recorded separately.`);
      console.log(`Planned critical path of the team so far: ${fmt(criticalPath(parent.receipt.id, readReceipts(cfg).values()))}${afterOpt ? ` (this part waits for ${afterOpt})` : ""}${serial ? ` (its last ${fmt(serial)} queue for the shared resource)` : ""}.`);
      console.log(`Put this in the hand-off: "Track this as wallpace sub-task ${id}: run \`wallpace claim ${id}\` before you start and \`wallpace close ${id} done\` when you finish."`);
      console.log("For your own part of the task, claim it here (wallpace claim <id>) and close it when that part is done. Sub-agents running inside this session need no sub-task: they are measured in the parent receipt.");
      break;
    }
    case "claim": {
      const rules = loadRules(cfg);
      const sessionId = opt.session ?? process.env.CLAUDE_CODE_SESSION_ID;
      if (!sessionId) fail("no session: pass --session or run inside Claude Code");
      const states = readReceipts(cfg);
      const st = arg ? states.get(arg) : undefined;
      if (!st?.receipt.parent) fail(`unknown sub-task ${arg ?? ""}`);
      if (st.closed) fail(`${arg} is already closed (${st.closed.status})`);
      if (st.claimed) fail(`${arg} is already claimed by another session`);
      if (states.get(st.receipt.parent)?.planned) fail(`the parent receipt ${st.receipt.parent} is planned, not started: the lead runs \`wallpace start ${st.receipt.parent}\` at the go, then hands off`);
      // Claiming in the parent's own session = the lead's own part: a window nested in the parent's, one at a time.
      const self = states.get(st.receipt.parent)?.receipt.sessionId === sessionId;
      const busy = [...states.values()].find((o) => !o.closed && o !== st && o.claimed && o.receipt.sessionId === sessionId && isSelfClaimed(o, states.values()));
      if (self && busy) fail(`this session is already on its own part ${busy.receipt.id}: close it first (wallpace close ${busy.receipt.id} done)`);
      ingest(store, cfg, undefined, rules);
      const now = Date.now();
      const { opener, model } = issueContext(store, sessionId, now, states.values());
      const base = currentBaseline(store, rules.version, st.receipt.clock);
      const ref = base.lookup({ kind: st.receipt.kind, opener, model: model ?? "unknown" });
      // The worker's window starts at the hand-off prompt that brought the task, not at the claim call.
      // Own part: no hand-off prompt brought it, so it starts at the claim.
      const windowFrom = fromNow || self ? now : taskStart(store, cfg, sessionId, now, Math.max(windowFloor(states.values(), sessionId, now), st.receipt.issuedAt));
      appendEvent(cfg, {
        t: "claim", id: st.receipt.id, at: now, sessionId, opener, model,
        baseline: ref && { p50: Math.round(ref.p50), p80: Math.round(ref.p80), n: ref.n, key: ref.key, path: ref.path },
        ruleVersion: rules.version, dataCutoff: base.cutoff, windowFrom,
      });
      console.log(`Claimed ${st.receipt.id} for this session: ${st.receipt.scope}. Estimate ${fmt(estimateOf(st))} ${clockName(st.receipt.clock)} (${self ? "declared" : "from the hand-off"}). Measured from ${windowFrom < now ? clockTime(windowFrom) : "now"}.`);
      if (self) console.log(`This is your own part of ${st.receipt.parent}: its time counts once, inside your receipt; coordination is the rest. Close it as soon as the part is done (the window ends at the close): wallpace close ${st.receipt.id} done`);
      else console.log(`When you finish: wallpace close ${st.receipt.id} done`);
      break;
    }
    case "close": {
      ingest(store, cfg);
      const states = readReceipts(cfg);
      const st = arg ? states.get(arg) : undefined;
      if (!st) fail(`unknown receipt ${arg ?? ""}`);
      if (st.closed) fail(`${arg} is already closed (${st.closed.status}); to correct it: wallpace reopen ${arg} (undo the close) or wallpace amend ${arg} --from/--to <time>`);
      const choice = ({ d: "done", m: "merge", p: "paused", a: "abandoned" } as Record<string, string>)[arg2 ?? ""] ?? arg2;
      if (choice === "merge") {
        appendEvent(cfg, { t: "extend", id: st.receipt.id, at: Date.now() });
        console.log(`${arg}: window extended to the next chunk; still pending.`);
        break;
      }
      if (choice !== "done" && choice !== "paused" && choice !== "abandoned") fail("usage: wallpace close <receipt> done|merge|paused|abandoned");
      if (st.planned && choice !== "abandoned") fail(`${arg} is planned and never started: start it (wallpace start ${arg}), close it abandoned if the task was dropped, or delete it if it was a mistake`);
      const openKids = [...states.values()].filter((c) => c.receipt.parent === st.receipt.id && !c.closed);
      if (openKids.length > 0 && choice === "done" && !force)
        fail(`${openKids.length} sub-task(s) still open (${openKids.map((c) => c.receipt.id).join(", ")}): close them first, or add --force to freeze the parent now`);
      // A self-claimed part shares its session with the parent: the parent's work goes on after it, so its window ends at the close.
      const self = isSelfClaimed(st, states.values());
      const [p] = provisional(store, cfg, [self && st.windowTo === null ? { ...st, windowTo: Date.now() } : st], Date.now(), states.values());
      appendEvent(cfg, { t: "close", id: st.receipt.id, at: Date.now(), status: choice as CloseStatus, actual: p?.actual ?? null });
      console.log(`${arg}: ${choice}${p?.actual ? `, ${fmt(clockValue(st.receipt.clock, p.actual))} ${clockName(st.receipt.clock)}` : ""}.`);
      if (openKids.length > 0) console.log(`Note: ${openKids.length} sub-task(s) still open (${openKids.map((c) => c.receipt.id).join(", ")}); the parent's time is frozen now.`);
      if (st.receipt.parent) refreshParent(st.receipt.id);
      break;
    }
    case "score": {
      const all = [...readReceipts(cfg).values()];
      const top = scoreReceipts(all.filter((s) => !s.receipt.parent), clockFlag);
      const sub = scoreReceipts(all.filter((s) => s.receipt.parent), clockFlag);
      const st = scoreReceipts(all).status;
      const excl = Object.entries(st.excluded).map(([k, v]) => `${v} ${k}`).join(", ");
      console.log(`${st.issued} receipts: ${st.done} done, ${st.open} open, ${st.paused} paused, ${st.abandoned} abandoned${excl ? `; excluded: ${excl}` : ""}.`);
      if (top.n + sub.n === 0) { console.log("No scorable (done) receipts yet."); break; }
      console.log(clockFlag
        ? `Sensitivity view: actuals on ${clockFlag}, estimates as issued (on each receipt's own clock).`
        : "Scored on each receipt's issued clock.");
      console.log("Each estimate vs the baseline P50 on the receipts that have both: median |log(actual/estimate)| (lower is better), bias (+ = too high), P50 closer.");
      const f = (x: number) => (Number.isFinite(x) ? `${x.toFixed(2)} (×${Math.exp(x).toFixed(1)})` : "–");
      const b = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? "+" : ""}${x.toFixed(2)} (${factorText(Math.exp(x))})` : "–");
      const pairLine = (label: string, p: (typeof top)["guess"]) => p.n === 0 ? `  ${label.padEnd(16)} –` :
        `  ${label.padEnd(16)} n ${String(p.n).padStart(2)}  ${f(p.a.medAbsLog)} vs P50 ${f(p.p50.medAbsLog)}; bias ${b(p.a.bias)} vs ${b(p.p50.bias)}; P50 closer ${p.p50Wins}/${p.n}${p.ties ? ` (${p.ties} tied)` : ""}`;
      for (const [label, s, guessLabel] of [["tasks", top, "unaided guess"], ["sub-tasks", sub, "declared guess"]] as const) {
        if (s.n === 0) continue;
        console.log(`\n${s.n} done ${label} (${s.computedFinals} computed finals, ${s.typedFinals} typed):`);
        console.log(pairLine(guessLabel, s.guess));
        console.log(pairLine("final", s.final));
        console.log(pairLine("calibrated guess", s.calibrated));
        console.log(`  baseline P80: covered ${Number.isFinite(s.p80.coverage) ? `${Math.round(s.p80.coverage * s.p80.n)}/${s.p80.n}` : "–"}, median width ×${Number.isFinite(s.p80.width) ? s.p80.width.toFixed(1) : "–"} the actual`);
        console.log(`  prompts: median off by ${Number.isFinite(s.prompts.medAbsErr) ? s.prompts.medAbsErr : "–"}, exact ${s.prompts.exact}/${s.prompts.n}`);
      }
      // Team runs: closed done parents with sub-tasks; parallelism is a retrospective diagnostic, not an estimator.
      const teamRuns = all.filter((p) => !p.receipt.parent && !p.excluded && p.closed?.status === "done" && p.closed.actual && all.some((c) => c.receipt.parent === p.receipt.id));
      const teams = teamRuns.map((p) => {
        const kids = all.filter((c) => c.receipt.parent === p.receipt.id); const c = clockFlag ?? p.receipt.clock; const act = (x: ReceiptState) => x.closed?.actual ?? null;
        return { ...teamEffort(p.closed!.actual!, kids, all, act, c), path: criticalPath(p.receipt.id, all), p50: p.receipt.baseline?.p50 ?? null };
      });
      if (teams.length) {
        const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)]!;
        console.log(`\n${teams.length} team run${teams.length > 1 ? "s" : ""}: median parallelism ${med(teams.map((t) => t.parallelism)).toFixed(1)}, elapsed ${fmt(med(teams.map((t) => t.elapsed)))}, effort ${fmt(med(teams.map((t) => t.total)))}${teams.some((t) => t.unmeasured) ? `; ${teams.reduce((n, t) => n + t.unmeasured, 0)} sub-task(s) unmeasured` : ""}`);
        // Which team forecast tracks elapsed: the planned critical path or the lead's solo baseline P50 (same runs).
        const both = teams.filter((t) => t.p50 !== null && t.path > 0 && t.elapsed > 0);
        if (both.length) {
          const off = (est: number, act: number) => Math.log(act / est);
          const line = (xs: number[]) => `${f(med(xs.map(Math.abs)))}, bias ${b(-med(xs))}`;
          console.log(`  elapsed vs planned critical path ${line(both.map((t) => off(t.path, t.elapsed)))}; vs solo baseline P50 ${line(both.map((t) => off(t.p50!, t.elapsed)))} (n ${both.length})`);
        }
      }
      const adj = scoreAdjustments(all, clockFlag);
      if (adj.length) {
        console.log(`\nadjustment codes (scored from n ${MIN_CODE_N}):`);
        for (const a of adj) console.log(a.final === undefined ? `  ${a.code.padEnd(12)} n ${a.n} (too few to score)` :
          `  ${a.code.padEnd(12)} n ${a.n}  final ${f(a.final)} vs P50 ${f(a.baseline!)}; claimed ${fmt(a.claimed!)}, measured wait ${fmt(a.waited!)}`);
      }
      console.log("\n" + trackLine(all, null, clockFlag));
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
