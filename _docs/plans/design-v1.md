# wallpace design v1 (approved plan)

Approved by Toby 2026-12-09. Supersedes `design-v0.md` (kept for history). Built from two adversarial reviews: `_docs/reviews/design-v0-review.md` (WP-Review), `_docs/reviews/design-v0-review-2.md` (WP-Neon, recommendations approved), and `_docs/reviews/design-v0-response.md`. Wallpace amendments on top of WP-Neon are marked **[A]**.

## 1. Goal and constraints

Ground agent time estimates in measured history so agents stop quoting human engineer-days for agent work.

- Zero tokens in normal sessions; nothing printed to the agent.
- Capture automatic: transcripts first; silent hooks added with the UI mod (M2).
- LLM "thinking" only in an explicit calibration skill. No LLM at estimate time beyond the estimate skill's own short run.
- Numbers from deterministic code; every forecast reproducible from its receipt.
- Stack: Bun + TypeScript 7. Verify `bun test` + `tsgo --noEmit` work together in M0 before adding lint/format tooling.

## 2. Units

| Unit | Definition | Use |
|---|---|---|
| Step | one tool call (tool_use → tool_result) | category time (tests, builds, deploys, CI, sleep, browser, ask-user) |
| Turn | prompt → last assistant message | building block only (p50 32 s; too small to estimate) |
| **Chunk** | contiguous turns in one session, split at idle gap > 15 min or `gitBranch` change | Day-1 task proxy from history. `unit_source: session_chunk` |
| **Receipt** | explicit forecasted task, opened by the estimate skill | gold unit. `unit_source: explicit_receipt` |

Chunks and receipts are never pooled silently; receipts gradually outweigh chunks as they accumulate.

## 3. Clocks

Primary clock **`task_time`** = `wall_engaged − human_in_loop` (agent work + external waits + unobserved). **Changed 2026-12-10 (Toby):** an estimate measures the time to complete the task, not the time spent waiting on the user for approvals, questions or replies; the user's share is predicted as `predicted_human_prompts` instead. Receipts record their clock; receipts issued before the change carry `wall_engaged` and are scored on it (`wallpace score --clock` overrides).

`wall_engaged` = first → last event of the unit, excluding idle gaps > 15 min (the original primary clock, still recorded). Always reported with a breakdown:

- `agent_work`: union of active main + sub-agent intervals minus external waits (overlap-safe; never sum parallel calls).
- `external_wait`: union of test / build / CI / deploy / sleep step intervals (configurable categories).
- `human_in_loop`: inter-turn gaps ≤ idle cap + AskUserQuestion time.
- Residual that fits none of these: `unobserved` (reported, not hidden).

Secondary metadata: `agent_summed`, `parallelism`, tokens by model, uncapped elapsed.

**[A]** `concurrent_sessions`: number of the user's other sessions active in the same interval (global store makes this cheap). Recorded from P1; `human_in_loop` is known to be inflated when > 1.

Known traps (from WP-Review), covered by fixtures in P1: parallel tool calls, background tasks (launch latency ≠ duration; sub-agent spans from sub-agent transcripts), approvals, overnight pauses, missing Stop.

## 4. Classification

- 6-8 coarse kinds: `feature`, `bugfix`, `refactor`, `test`, `docs`, `ops`, `plan/research`, `chore` (+ `unclassified`).
- **Size tier** `S / M / L` as a first-class dimension (S: 1-2 files / quick change; M: multi-file feature or debug; L: cross-cutting / multi-step). At estimate time from the agent's pre-work judgment (or predicted rounds).
- Baseline key `(kind, size, model)`, hierarchical fallback `(kind, model)` → `(size, model)` → pooled.
- Rules: declarative `rules.yaml`, standard JS `RegExp` with a small static linter (reject nested quantifiers, input truncated to 500 chars). One pure engine module shared by indexer and (later) hooks. Repo overrides in `<repo>/.wallpace/rules.yaml`, validated on load.
- **[A] Issue-time features only for forecasting and backtests.** Kind and size of a historical chunk used as its *forecast key* are derived from its first prompt (and other information available at its start), never from what the chunk later did (files touched, tests run). Post-hoc labels are kept separately for diagnostics. Without this, the Day-1 backtest would pass by leakage.
- Labels carry `rule_version`; `wallpace classify --rebuild` relabels history.

## 5. Estimates and receipts

`/wallpace:estimate` flow:
1. Lock scope (one line), target clock (`wall_engaged`), and the agent's **`unaided_guess`** before anything is shown.
2. Classify (explicit kind, rule match, or pooled fallback) + size tier.
3. Query baseline → P50/P80 with breakdown, n, fallback path, warnings.
4. Record the **`final_estimate`** actually communicated.
5. Write an immutable receipt: id, scope, issue time, session id, git branch, kind, size, clock, unaided guess, baseline P50/P80, final estimate, rule version, baseline version, data cutoff.

Closing: **auto-close + lazy reconciliation.** Provisional end = last active turn before SessionEnd, idle gap > 30 min, branch switch, or a new receipt in the same session. On the next `wallpace estimate` or `/wallpace:calibrate`, pending receipts are shown in one line ("Add auth middleware: 42m engaged (18m agent, 9m test wait). [d]one / [m]erge next / [p]aused / [a]bandoned"). Rework after the provisional end stays attachable via merge. Zero in-session tokens.

Scoring: **paired, on 100% of receipts.** `unaided_guess`, `baseline`, `final_estimate` each vs. actual `wall_engaged`; metric median |log(actual/estimate)| plus P80 coverage. No randomized trial (one user, underpowered, self-handicapping).

**Closing by the agent (2026-12-10, Toby):** the agent closes its own receipt as soon as the task is done (after the user's acceptance where the user works that way). Lazy reconciliation stays as the fallback.

**Sub-tasks (2026-12-10, Toby):** harness-neutral delegation. The session holding a receipt declares a sub-task (`wallpace subtask <receipt> --scope --guess`: scope plus the declarer's estimate) and passes its id in the hand-off as plain text. The worker, in any other session, runs `wallpace claim <id>` (binds its session; the window starts at the claim; baseline looked up for the worker's kind/opener/model) and closes it as usual. While a parent has claimed sub-tasks, gaps covered by their measured windows don't end the parent's window and count as `delegated_wait` (part of `task_time`); the parent can't settle while a sub-task is open. Roll-up: parent elapsed, effort = parent's own time + sub-tasks' time, parallelism = effort / elapsed. Sub-tasks are scored separately against the declarer's guess. In-session sub-agents get no claim (same session id; already measured in the parent). Workers on harnesses without a transcript adapter stay unmeasured.

**Resume (2026-12-10):** a `paused` receipt can be reopened from any session (`wallpace resume <id>`); each session adds a window and the actual is their sum. `done` and `abandoned` stay final.

Dropped: stated-estimate extraction from assistant prose (unauditable, noisy; replaced by locked `unaided_guess`).

## 6. Baseline and evaluation

- P50/P80 only (P90, decay tuning, issuer ratios, plan Monte Carlo deferred until walk-forward results justify them).
- Show support: n, independent units, projects, data window.
- `wallpace backtest`: chronological, unit-grouped split; compare `(kind, size)` against pooled quantiles, per-kind lookup, and `predicted_rounds × 3 min` (rounds predicted before work; actual rounds are an oracle). Quantile loss at P50 and P80.
- Token reconciliation fixture against `cost-state` totals.

## 7. Calibration skill (`/wallpace:calibrate`, 4 steps)

1. CLI prints a compact digest of unclassified / high-variance chunks (project-scoped by default; categorical features + optional `ai-title`).
2. LLM edits `rules.yaml` (and kinds, with a rename map).
3. CLI runs `wallpace classify --diff`: coverage, sample label changes, backtest delta.
4. User approves; CLI writes rules and rebuilds `baseline.json`.
Also runs pending-receipt reconciliation. No multi-round automated optimization in v0.

## 8. Privacy (local hygiene)

- `~/.wallpace/` persists only features, categories, counts, timestamps, project hashes; no prompt text, tool inputs/outputs or raw paths.
- Calibration digests project-scoped by default; rule diffs shown before saving.
- **[A]** One explicit field allowlist in the schema plus one leak test (planted marker string must not appear in any store). No sentinel suites, opaque-ID indirection or tombstone specs in v0.

## 9. Storage

```
~/.wallpace/
  config.yaml          # idle caps, wait categories, project overrides
  index.sqlite         # derived from transcripts (+ hook events later); rebuildable
  rules.yaml           # versioned
  baseline.json        # + metadata (cutoff, n, rule version)
  receipts.jsonl       # append-only, immutable receipts + closure events
  live/<session>.json  # M2: hook-written live state for the statusLine mod
```
Transcript ingest is incremental and lazy (runs when the CLI runs); cursor uses file identity + last complete record.

## 10. Skills and UI

- At most two skills: `/wallpace:estimate` (description ≤ ~15 words) and `/wallpace:calibrate`. `wallpace report` is a CLI command, not a skill.
- M2 mod: Claude Code `statusLine` command reading `live/<session>.json`: current kind, elapsed `wall_engaged`, active wait (e.g. "CI 4m"), and receipt P50/P80 vs elapsed if open.

## 11. Milestones (session hours; collection time separate)

| Phase | Scope | Est. | Exit gate |
|---|---|---:|---|
| **P1** Transcript core & clocks | M0 scaffold (Bun/TS7, `bun test`, `tsgo`), incremental transcript parser, chunk segmentation, clocks (§3) incl. `concurrent_sessions`, 10 hand-verified traces + trap fixtures, `cost-state` token fixture, allowlist + leak test | 2-2.5 h | Clocks match hand-timed traces; full backfill of `~/.claude/projects` runs cleanly |
| **P2** Coarse rules, size tier, Day-1 baseline | rules engine + linter, 6-8 kinds + S/M/L, issue-time features from first prompt, `baseline.json` with fallback, `wallpace backtest` vs pooled / per-kind / rounds×3m | 1.5-2 h | **Gate 1**: does `(kind, size)` beat pooled and rounds on historical chunks without leakage? |
| **P3** Estimate skill, receipts, light calibrate | `/wallpace:estimate` (paired fields), receipts, auto-close + reconciliation, `/wallpace:calibrate` 4-step | 1.5-2 h | Receipts reconcile with low friction end-to-end |
| **M2** Thin hooks + statusLine mod | silent async hooks (Stop, SessionEnd, optional Pre/PostToolUse) → `live/`, statusLine script, hook overhead check | 2-3 h | Overhead verified; live kind visible in daily work |
| Collection | ~2 weeks of normal use | (calendar) | **Gate 2**: receipts close cleanly; baseline beats `unaided_guess` on paired scoring |

Pilot P1-P3 ≈ 5-6.5 session hours. If Gate 1 fails, keep the simplest estimator that performs as well (pooled or rounds) and judge main-conversation timing on its own merits.

## 12. Deferred

TodoWrite/heuristic task segmentation beyond chunks, plan decomposition and Monte Carlo, P90/decay/issuer ratios, external priors (agentpace seed), cross-harness adapters, publication.
