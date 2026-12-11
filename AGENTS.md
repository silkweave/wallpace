# wallpace

Plugin (Claude Code first, portable to other agent harnesses) that helps agents make evidence-based estimates. Agents log estimate vs. actual (wall time, active time, tokens, parallelism, waiting) per task type. Future estimates are grounded in that history instead of a prompt.

**Status:** pilot P3 built plus corrections, computed finals, review fixes, planned receipts and team accounting, self-claimed parts, planned-by-default estimates, peer wait, serial slots, `npx wallpace` setup, skill evals (0.5.0, 2026-12-11). Collecting receipts (solo and team runs) for ~2 weeks → Gate 2. Gate 1 results: `_docs/research/gate1-backtest.md`. Plan: `_docs/plans/design-v1.md`.

## Layout

- `README.md` — the public README (quick start, how it works, CLI). `LICENSE` (MIT).
- `bin/wallpace.mjs` — the npm entry (`npx wallpace`): a Node launcher that checks for Bun and runs `src/cli.ts` (no arguments = `setup`).
- `docs/` — public-facing documentation only.
- `_docs/` — internal maintenance docs, git-ignored (local only, since 2026-12-11; older versions remain in git history): `NEXT-SESSION.md`, spikes, plans, research notes, `marketing/` (video, Reddit kit, rejected logo drafts).
  - `_docs/plans/design-v1.md` — **the approved plan** (v0 kept for history).
  - `_docs/research/` — `prior-art.md`, `capture-spike.md`, `gate1-backtest.md`.
  - `_docs/reviews/` — adversarial reviews of v0 and the response.
- `src/` — core (Bun + TypeScript 7):
  - `transcript/` — `normalize.ts` (record → facts, known fields only), `categorize.ts` (tool/command → category), `facts.ts`.
  - `clocks/chunks.ts` — chunk segmentation + clocks (pure; the heart of P1).
  - `store/` — `schema.ts` (**persisted-field allowlist**, every insert is checked), `db.ts` (SQLite index, rebuilt on `SCHEMA_VERSION` bump).
  - `rules/` — `engine.ts` (pure: rules YAML → kind + S/M/L + matched rule ids), `lint.ts` (pattern linter).
  - `baseline.ts` — units, quantile groups, hierarchical lookup; `backtest.ts` — chronological session-grouped folds, estimators, log pinball.
  - `receipts.ts` — append-only `receipts.jsonl` (receipt / subtask / claim / final / extend / close / resume events, plus corrections: reopen / amend / remeasure / exclude / include), windows anchored to the triggering prompt, per-session windows, delegated-wait credit, team roll-up and critical path, track record and calibrated guess, paired scoring on common rows, delegated-wait windows, team roll-up, provisional actuals per receipt window, paired scoring.
  - `calibrate.ts` — digest (prompt samples printed in-session, never stored), `rules diff` (relabel into `<home>/candidate/`, compare coverage + backtest), `rules apply`.
  - `setup.ts` — `setup` / `doctor`: Bun, transcripts, `claude` CLI, marketplace (this folder in a git checkout, else GitHub `silkweave/wallpace`), plugin install/update, first baseline.
  - `ingest.ts` — incremental transcript ingest + rechunk (prompts labelled in memory; a rules change rebuilds the index); `cli.ts` — `wallpace ingest | chunks | classify | baseline | backtest | estimate | final | subtask | claim | start | delete | receipts | close | resume | reopen | amend | exclude | include | score | digest | rules`.
- `.claude-plugin/plugin.json` + `marketplace.json` (local marketplace: `claude plugin marketplace add <repo>`) + `skills/estimate`, `skills/subtask` (worker side of a hand-off), `skills/calibrate` — the Claude Code plugin (skills call `bun ${CLAUDE_SKILL_DIR}/../../src/cli.ts`).
- `rules/default.yaml` — shipped rules; `~/.wallpace/rules.yaml` (or `WALLPACE_RULES`) replaces it. `~/.wallpace/origins.yaml` (`peer_prompts`) is local only: patterns for agent messages a host delivers as plain prompts.
- `test/` — trap tests (`clocks.test.ts`), store/leak/label tests (`ingest.test.ts`), `rules.test.ts`, `baseline.test.ts`, `receipts.test.ts`, `subtasks.test.ts`, 10 hand-verified real traces (`traces.test.ts`, `fixtures/traces/`).
- `evals/` — skill evals for the built-in plugin eval harness (`bun run evals`, about $4 and 2 min for 8 cases × 3 runs): one `case.yaml` + `scaffold.sh` per case; `seed.sh` seeds each run's own store from the trace fixtures (and planned / paused / hand-off state). The eval sandbox hides the run's transcript, so cases grade the commands the agent runs (`tool_used` + `input_match`), not timings. Run on skill or CLI-interface changes and before a version bump; results (`evals/results/`) are git-ignored.
- `scripts/make-fixture.ts` — sanitize a real session into a committed fixture (no text, ids remapped); `scripts/timeline.ts` — print a fixture as a ms timeline. `scripts/window-audit.ts <receipt>` — a receipt family's windows vs the work before/after them in the same stretch.

## Goals

- Store estimate-vs-actual records in plain files (JSONL) or a simple DB, building evidence over time.
- Break records down by task nature and subtask.
- Cover parallelism (multiple agents, sub-agents) and real waiting time (test suites, deploys, CI, external systems).
- Produce a baseline that agents query before estimating.
- Unobtrusive: zero or near-zero token overhead in normal sessions. Capture out of band (hooks, transcript parsing), no always-on context injection. Token cost only during explicit skill runs (e.g. estimating, reviewing a baseline).

## Decisions

- 2026-12-09: Build our own tool (not contribute to agentpace). See `_docs/research/prior-art.md`.
- Stack: Bun + TypeScript 7 (TS 7 ships the native compiler as `tsc`; there is no separate `tsgo` binary).
- Optional Claude Code mod (UI: band / status line / panel) on top of the core.
- Capture transcript-first; silent hooks (no stdout) arrive with the statusLine mod (M2).
- 2026-12-09: design-v1 approved: chunks + explicit receipts as units, `wall_engaged` primary clock, `(kind, size, model)` baselines, auto-close receipts with lazy reconciliation, paired scoring (no RCT), issue-time features only. Pilot P1-P3 ≈ 5-6.5 session hours.
- 2026-12-10: Primary clock is `task_time` = `wall_engaged − human_in_loop`: estimates exclude time waiting on the user (approvals, questions, replies); the user's share is `predicted_human_prompts`. Units are chunks with ≥ 60 s of task time. Receipts carry their clock.
- 2026-12-10: Sub-tasks: a receipt holder declares sub-tasks, workers in other sessions claim them by id (plain text in the hand-off, any harness); waits on open sub-tasks count as delegated wait and don't split the parent; roll-up gives elapsed, effort, parallelism.
- 2026-12-10: Record corrections are append-only events: windows and status are correctable (`reopen`, `amend --from/--to`, re-measured from the transcript), scoring membership via `exclude --reason <code>` (fixed codes); estimates and measured clocks are never edited.
- 2026-12-10: Planned receipts: `estimate --plan` prepares without a clock, `start` opens the window at the go prompt; `delete` removes a mistaken receipt and its sub-tasks (appended record, never a file rewrite: other sessions append concurrently). One running receipt per session; several team tasks at once = one batch parent with sub-tasks.
- 2026-12-10 (after WP-Review + WP-Neon; Neon wins conflicts): windows start at the prompt that started the task; the first `final` is frozen (`--replan` is recorded, not scored); adjustment codes cut to multi-minute waits (`build`, `ci`, `deploy`, `external`); per-session windows and sub-task-window-only delegated credit; parent close refused while sub-tasks are open; paired scoring with bias; calibrated guess recorded as a third estimator. Peer messages: structured `origin` first, local `origins.yaml` patterns as a stopgap, nothing host-specific in code. Response: `_docs/reviews/2026-12-10-response.md`.
- 2026-12-10 (Toby): `estimate` is planned by default; `--start` measures from the prompt that started the task when the user already asked for the work (`--plan` still accepted). The receipt `scope` line (≤ 120 chars, agent-written) is accepted as the one stored text field.
- 2026-12-10 (Toby): GitHub `silkweave/wallpace` (private at first); npm package `wallpace` with `npx wallpace` setup. Bun stays the runtime (built-in SQLite + YAML); a Node launcher checks for it. One version for the npm package and the plugin.
- 2026-12-10: Team receipts: `subtask --serial <min>` marks the end of a part that needs a shared one-at-a-time resource (shared verify, deploy lock); the critical path queues those slots in ready order. `final --path` issues a team receipt's forecast from the planned critical path (bound: the path over the parts' P80s); path finals don't count as moving off the baseline.
- 2026-12-10: `peer_wait`: gaps ending in a peer prompt that no sub-task window covers are their own clock, excluded from task time like human time (`task_time = wall_engaged − human_in_loop − peer_wait`). Pooled baseline P50 13m → 10m.
- 2026-12-10 (after team trial 2): a lead may claim its own sub-task in its own session: a window nested in the parent's that ends at its close, no delegated-wait credit, counted once in the roll-up (own parts vs coordination). One own part at a time.
- 2026-12-10: The final estimate is computed, never typed: baseline P50 (default), P80 (named risk), plus fixed adjustment codes with signed minutes (`ADJUSTMENTS` in `receipts.ts`). Estimate output shows the agent's track record (guess factor, whether moving off the baseline helped); `final` prints the sentence for the user, gut and guess factor included. `score` reports each code.
- 2026-12-10: The estimate skill starts from the baseline P50/P80 (adjust only for a concrete, checkable reason); agents close their own receipts on completion.
- 2026-12-09: After Gate 1 + WP-Neon review: baseline key `(kind, opener, model)` → `(kind, opener)` → `kind` → pooled on chunks ≥ 60 s; prompt-derived size dropped from the key (agent-judged size stays on receipts); receipts carry `predicted_human_prompts`; P3 builds receipts first.

## Conventions

- Never persist prompt text, tool inputs/outputs or raw paths. New stored fields go through `src/store/schema.ts`; the leak test must stay green.
- Use `WALLPACE_HOME` / `WALLPACE_TRANSCRIPTS` / `WALLPACE_RULES` to point at a scratch store when experimenting.
- Prompt text may be read only transiently (rules engine, calibration digest); only labels and rule ids are stored. Rule ids come from the rules file, never from text.
- The one stored text field is a receipt's or sub-task's `scope`: an agent-written line of ≤ 120 chars in `receipts.jsonl`.
- Never parse a specific host's message envelopes in code: read the harness's structured fields; host formats belong in local config (`origins.yaml`).
- Stay harness-neutral: no harness- or product-specific names in code, skills or public docs (shell tools are matched by pattern in `categorize.ts`).

- Instruction file is `AGENTS.md` only. Do not create `CLAUDE.md`.
- Start each session by reading `_docs/NEXT-SESSION.md`; update it at wrapup.
- Estimate work in session hours (see the user's global rules), not engineer days.

## Wrapup Config

- check: `bun run check` (tsc --noEmit)
- test: `bun test`
- evals: `bun run evals` when skills or the CLI interface changed (not every wrapup; costs tokens)
- push: yes (github.com/silkweave/wallpace, private)
- version_bump: yes, aligned: `package.json` and `.claude-plugin/plugin.json` carry the same version; tag `vX.Y.Z`
- publish: npm `wallpace` via the keybridge npm-publish skill, only with Toby's go
- docs: docs/ for public docs, _docs/ for internal; this AGENTS.md is the index
- frontend_smoke: n/a
- co_authored_by: no
- changelog: no
