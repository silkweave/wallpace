import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { buildBaseline, loadUnits } from "./baseline.ts";
import { defaultConfig, loadRules } from "./config.ts";
import { ingest } from "./ingest.ts";
import { Store } from "./store/db.ts";

// `setup` takes a new user from nothing to a working plugin with a baseline; `doctor` runs the same checks
// without changing anything.

const ROOT = new URL("..", import.meta.url).pathname;
const MARKETPLACE = "wallpace";
const PLUGIN = "wallpace@wallpace";
const GITHUB = "silkweave/wallpace";
const MIN_BUN = [1, 3, 0];

const out = (line = "") => process.stderr.write(`${line}\n`);
const paint = (code: number) => (s: string) => (process.stderr.isTTY && !process.env.NO_COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);
const green = paint(32), red = paint(31), yellow = paint(33), dim = paint(2), bold = paint(1);

const version = (): string => JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
/** A git checkout (development) installs the plugin from this folder; a package install from GitHub. */
const isCheckout = () => existsSync(join(ROOT, ".git"));
const marketplaceSource = () => (isCheckout() ? ROOT.replace(/\/$/, "") : GITHUB);

function run(cmd: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
    return { ok: p.exitCode === 0, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
  } catch {
    return { ok: false, stdout: "", stderr: `${cmd[0]} not found` };
  }
}

const json = <T>(cmd: string[]): T | null => {
  const r = run(cmd);
  if (!r.ok) return null;
  try { return JSON.parse(r.stdout) as T; } catch { return null; }
};

const newer = (a: number[], b: number[]) => {
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
};
const parseVersion = (v: string) => v.split(".").map((x) => Number.parseInt(x, 10) || 0);

interface Marketplace { name: string; source: string; repo?: string; path?: string }
interface Installed { id: string; version: string; enabled: boolean }

export async function setup(argv: string[], mode: "setup" | "doctor"): Promise<number> {
  const yes = argv.includes("--yes") || argv.includes("-y");
  const fix = mode === "setup";
  const rl = fix && process.stdin.isTTY && !yes ? createInterface({ input: process.stdin, output: process.stderr }) : null;
  const ask = async (q: string): Promise<boolean> => {
    if (yes) return true;
    if (!rl) return false;
    const a = (await rl.question(`  ${q} ${dim("[Y/n]")} `)).trim().toLowerCase();
    return a === "" || a === "y" || a === "yes";
  };
  let problems = 0;
  const pass = (name: string, detail = "") => out(`${green("✓")} ${name}${detail ? dim(`  ${detail}`) : ""}`);
  const problem = (name: string, detail: string, hint?: string) => {
    problems++;
    out(`${red("✗")} ${name}  ${detail}`);
    if (hint) out(`  ${dim(hint)}`);
  };
  const note = (name: string, detail: string) => out(`${yellow("!")} ${name}  ${detail}`);
  const step = (cmd: string[]): boolean => {
    out(dim(`  $ ${cmd.join(" ")}`));
    const r = run(cmd);
    if (!r.ok) out(red(`  ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join("\n  ")}`));
    return r.ok;
  };

  out(bold(`wallpace ${version()} ${mode}`));
  out();

  // 1. Runtime
  if (newer(MIN_BUN, parseVersion(Bun.version))) problem("Bun", `${Bun.version} is too old (needs ${MIN_BUN.join(".")}+)`, "Update with: bun upgrade");
  else pass("Bun", Bun.version);

  // 2. Transcripts to learn from
  const cfg = defaultConfig();
  const projects = existsSync(cfg.transcripts) ? readdirSync(cfg.transcripts).length : 0;
  if (projects === 0) note("Transcripts", `none yet in ${cfg.transcripts}: estimates fall back to your own guess until you have some sessions`);
  else pass("Transcripts", `${projects} project folder${projects === 1 ? "" : "s"} in ${cfg.transcripts}`);

  // 3. Agent CLI
  const claude = run(["claude", "--version"]);
  if (!claude.ok) {
    problem("Claude Code", "the `claude` CLI was not found", "Install Claude Code (https://claude.com/claude-code), then run `npx wallpace setup` again.");
  } else {
    pass("Claude Code", claude.stdout.trim().split("\n")[0] ?? "");

    // 4. Marketplace
    const markets = json<Marketplace[]>(["claude", "plugin", "marketplace", "list", "--json"]) ?? [];
    let market = markets.find((m) => m.name === MARKETPLACE);
    const source = marketplaceSource();
    if (market) pass("Marketplace", `${MARKETPLACE} (${market.repo ?? market.path ?? market.source})`);
    else if (fix && (await ask(`Add the wallpace plugin marketplace from ${source}?`)) && step(["claude", "plugin", "marketplace", "add", source])) {
      market = { name: MARKETPLACE, source };
      pass("Marketplace", `${MARKETPLACE} added`);
    } else problem("Marketplace", "not added", `Run: claude plugin marketplace add ${source}`);

    // 5. Plugin
    if (market) {
      const installed = (json<Installed[]>(["claude", "plugin", "list", "--json"]) ?? []).find((p) => p.id === PLUGIN);
      if (!installed) {
        if (fix && (await ask("Install the wallpace plugin for your user (skills: estimate, subtask, calibrate)?")) && step(["claude", "plugin", "install", PLUGIN, "--scope", "user"]))
          pass("Plugin", `${PLUGIN} installed`);
        else problem("Plugin", "not installed", `Run: claude plugin install ${PLUGIN} --scope user`);
      } else if (newer(parseVersion(version()), parseVersion(installed.version))) {
        if (fix && (await ask(`Update the plugin from ${installed.version} to ${version()}?`))
          && step(["claude", "plugin", "marketplace", "update", MARKETPLACE]) && step(["claude", "plugin", "update", PLUGIN]))
          pass("Plugin", `updated to ${version()}`);
        else problem("Plugin", `${installed.version} installed, ${version()} available`, `Run: claude plugin marketplace update ${MARKETPLACE} && claude plugin update ${PLUGIN}`);
      } else if (!installed.enabled) problem("Plugin", `${installed.version} installed but disabled`, `Run: claude plugin enable ${PLUGIN}`);
      else pass("Plugin", `${PLUGIN} ${installed.version}`);
    }
  }

  // 6. Index and baseline (read-only on transcripts; the store holds labels and timings, never prompt text)
  const indexed = existsSync(join(cfg.home, "index.sqlite"));
  if (fix && projects > 0) {
    out(dim(`  Reading your transcripts into ${cfg.home} (labels and timings only, no prompt text)...`));
    const t0 = performance.now();
    const store = new Store(cfg.home);
    try {
      const rules = loadRules(cfg);
      ingest(store, cfg, undefined, rules);
      const sessions = store.db.query<{ n: number }, []>("SELECT count(DISTINCT session_id) n FROM chunks").get()?.n ?? 0;
      const { units } = loadUnits(store);
      const b = buildBaseline(units, { ruleVersion: rules.version });
      writeFileSync(join(cfg.home, "baseline.json"), JSON.stringify(b, null, 2) + "\n");
      const pooled = Object.values(b.groups).find((g) => g.key === "*");
      const m = (ms: number) => `${Math.round(ms / 60_000)}m`;
      pass("Baseline", `${sessions} sessions, ${units.length} tasks${pooled ? `, typical task ${m(pooled.p50)} (P80 ${m(pooled.p80)})` : ""}, in ${((performance.now() - t0) / 1000).toFixed(0)}s`);
    } finally {
      store.close();
    }
  } else if (indexed) pass("Baseline", `index in ${cfg.home}`);
  else if (projects > 0) note("Baseline", "not built yet: `npx wallpace setup` builds it (the first estimate also does)");

  rl?.close();
  out();
  if (problems > 0) {
    out(`${red(`${problems} problem${problems === 1 ? "" : "s"}`)}${fix ? "" : ": run `npx wallpace setup` to fix them"}.`);
    return 1;
  }
  if (fix) {
    out(green("Ready."));
    out("Start a new Claude Code session (or run /reload-plugins), then ask for an estimate before your next task:");
    out();
    out(`  ${bold("/wallpace:estimate")} add CSV export to the reports page`);
    out();
    out(dim("Close the receipt when the work is done; `npx wallpace receipts` and `npx wallpace score` show how estimates compare with the actual time."));
  } else out(green("All good."));
  return 0;
}
