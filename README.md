<h1 align="center"><img src="docs/banner.svg" alt="wallpace: time estimates for coding agents, grounded in how long your own sessions actually took"></h1>

<p align="center">
  The agent states its guess, wallpace answers with your history, and the transcript measures the real time.
</p>

<p align="center">
  <img alt="Claude Code plugin" src="https://img.shields.io/badge/Claude%20Code-plugin-D97757">
  <img alt="Bun" src="https://img.shields.io/badge/bun-%E2%89%A51.3-0192A6">
  <img alt="Local only" src="https://img.shields.io/badge/data-local%20only-4514D6">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-12E7DD">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#estimating-a-task">Estimating a task</a> ·
  <a href="#team-runs">Team runs</a> ·
  <a href="#privacy">Privacy</a> ·
  <a href="#cli">CLI</a>
</p>

---

## Why wallpace

Ask an agent how long something will take and you get a number shaped by human engineering lore: hours or days
for work it finishes in minutes. Asking again doesn't help, because the agent has no memory of how long its last
fifty tasks took.

Your transcripts do. wallpace reads them locally, measures every stretch of work, and gives the agent a baseline
for the kind of task at hand before it commits to a number. Every estimate becomes a receipt that is scored
against the measured time, so you can see whether the estimates are getting better.

In our pilot, agents' unaided guesses ran **8× too high**. The baseline's median was closer than the guess on
**every** receipt, and its P80 covered the actual time on every one.

| | |
| --- | --- |
| ⏱️ **Measured, not self-reported** | Actual time comes from the session transcript: agent work, waits on tests, builds and CI, delegated work. Nobody starts or stops a timer. |
| 🧑 **Your time kept apart** | Time waiting on you (reading, approving, replying) and on other agents' messages is not task time. Your involvement is forecast separately as a number of prompts. |
| 🔒 **Guess locked first** | The agent records its unaided guess before it sees any history, so its gut and the evidence can be compared later. |
| 🧮 **Computed forecasts** | The forecast is the baseline P50 (P80 for a named risk), plus fixed codes for known multi-minute waits. The agent can't type a number between its guess and the baseline. |
| 👥 **Team runs** | A lead hands parts to agents in other sessions. Waits on them count as delegated time, and the team's forecast is the planned critical path. |
| 📊 **Scored** | `wallpace score` compares each estimator (unaided guess, issued forecast, baseline) on the same receipts, with bias and P80 coverage. |
| 🫥 **Out of the way** | No hooks, nothing injected into normal sessions. Tokens are spent only when you run a skill. |

## Requirements

- [Claude Code](https://claude.com/claude-code). Other agent harnesses can claim hand-offs, but only Claude Code
  transcripts are measured today.
- [Bun](https://bun.sh) 1.3+ (wallpace uses its built-in SQLite)
- Node 18+ for `npx`

## Quick start

```sh
npx wallpace
```

Setup walks you through it and only asks when something needs doing:

1. **Checks** Bun, your transcripts in `~/.claude/projects` and the `claude` CLI.
2. **Adds the plugin marketplace** and **installs the wallpace plugin** for your user (skills `estimate`,
   `subtask` and `calibrate`).
3. **Builds your baseline** from your past sessions (about 30 seconds for a few thousand sessions) and prints
   your typical task time.

Then start a new Claude Code session and ask:

> /wallpace:estimate add CSV export to the reports page

Run `npx wallpace doctor` any time to check everything without changing anything. `npx wallpace setup --yes`
accepts every step (for scripts).

## How it works

```
transcripts ──► chunks ──► clocks ──► baseline ──► receipt ──► score
  (local)       stretches   task time   P50/P80 by    guess,      estimate vs
                of work     human wait  kind, opener, forecast,   measured time
                            peer wait   model         actual
```

- **Chunks.** Each session is split into stretches of continuous work. A gap of more than 15 minutes ends a
  stretch.
- **Clocks.** Each stretch is broken down into agent work, external waits (tests, builds, deploys, CI), time
  waiting on you, waits on other agents' messages, and delegated waits on sub-tasks. **Task time** is the
  engaged time minus your time and peer waits. Estimates are in task time.
- **Labels.** The opening prompt of each stretch is classified (feature, fix, refactor, chore, ...) by
  [rules](rules/default.yaml) you can tune. Prompt text is read only to apply them and is never stored.
- **Baselines.** P50 and P80 of task time per (kind, opener, model), falling back to coarser groups when a
  group has too few samples.
- **Receipts.** An estimate records the agent's locked guess, the baseline and the computed forecast. Closing
  it freezes the measured actual time from the transcript.

## Estimating a task

The `/wallpace:estimate` skill drives the whole flow. Under the hood:

```sh
wallpace estimate --scope "CSV export on the reports page" --guess 45 --size M --prompts 1 --start
#   your track record, the baseline for feature work (P50 12m, P80 31m) and its waits
wallpace final r-mxh4cntf-nnw5
#   → "About 12m, plan for up to 31m (wallpace). My unaided guess was 45m; my guesses have run 4× high."
wallpace close r-mxh4cntf-nnw5 done
```

- `estimate` without `--start` prepares a **planned** receipt with no clock running. `wallpace start <id>`
  opens it when you give the go.
- `final --p80` is for a named risk, `--adjust build:+12` for a wait known to take minutes
  (`wallpace final --codes` lists the codes).
- Paused work resumes in any session (`wallpace resume <id>`), and the time from all sessions adds up.
- Wrong window? `amend --from/--to`, `reopen`, `exclude --reason ...`. Corrections are appended events; nothing
  is rewritten.

`/wallpace:calibrate` reviews open receipts, scores your estimates and helps you tune the classification rules
against your own history.

## Team runs

A lead agent opens one receipt for the batch and declares each part as a sub-task:

```sh
wallpace subtask <receipt> --scope "API endpoint" --guess 20
wallpace subtask <receipt> --scope "UI wiring" --guess 20 --after <api-subtask> --serial 2
wallpace final <receipt> --path        # forecast = the planned critical path
```

The printed hand-off line tells the worker agent to run `wallpace claim <id>` (the `/wallpace:subtask` skill)
and `close <id> done` when it finishes. `--after` chains parts. `--serial` marks the end of a part that needs a
shared one-at-a-time resource, such as a verify run on a shared tree. `wallpace receipts` shows the tree with
elapsed time, effort and parallelism.

## Privacy

- Everything stays on your machine, in `~/.wallpace` (`WALLPACE_HOME`).
- The index stores timings, tool categories, token counts, hashed project ids and labels, all through an
  allowlist that a test enforces. It never stores prompt text, tool inputs or outputs, or paths.
- The one stored text field is a receipt's `scope`: a single line of up to 120 characters that the agent writes.

## CLI

`npx wallpace <command>`, or install it globally with `npm install -g wallpace` (Bun must be on your PATH).

| Command | What it does |
| --- | --- |
| `setup`, `doctor` | Install the plugin and build the baseline; check without changing anything. |
| `estimate`, `final`, `start`, `close` | Issue, forecast, start and close a receipt. |
| `subtask`, `claim` | Hand off a part of a task; take one over in another session. |
| `resume`, `reopen`, `amend`, `exclude`, `include`, `delete` | Continue paused work and correct the record. |
| `receipts [--all] [--history <id>]` | Open and recent receipts, team roll-ups, records to check. |
| `score [--clock task_time\|wall_engaged]` | Each estimator against the measured time. |
| `baseline`, `backtest`, `chunks`, `classify` | Inspect the baseline and how well it predicts. |
| `digest`, `rules show\|diff\|apply` | Review and tune the classification rules. |

### Configuration

| | |
| --- | --- |
| `WALLPACE_HOME` | Store location (default `~/.wallpace`). |
| `WALLPACE_TRANSCRIPTS` | Transcript root (default `~/.claude/projects`). |
| `~/.wallpace/rules.yaml` | Your classification rules, replacing the [shipped ones](rules/default.yaml). |
| `~/.wallpace/origins.yaml` | `peer_prompts`: patterns for agent messages your host delivers as plain prompts, so they count as peer waits rather than your time. |

## Development

```sh
git clone git@github.com:silkweave/wallpace.git && cd wallpace
bun install
bun run check && bun test
bun src/cli.ts setup      # installs the plugin from this checkout
```

The plugin is installed as a copy. After changing a skill or the CLI, bump `.claude-plugin/plugin.json` and run
`claude plugin marketplace update wallpace && claude plugin update wallpace@wallpace`.

## License

[MIT](LICENSE)
