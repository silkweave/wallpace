# Next session

## State (2026-12-09, end of P2)
- **P1 and P2 committed.** Plan: `_docs/plans/design-v1.md`.
- Toolchain: Bun 1.4.5 + TypeScript 7.0.2 (`tsc` is the native compiler). `bun run check` + `bun test` (50 tests). No lint/format yet.
- Full backfill with labels: 3,498 files, 5,758 chunks, ~33 s cold, ~0.6 s incremental, index ~304 MB. Only scratch stores so far (`WALLPACE_HOME=/tmp/wp-p2/cold`); `~/.wallpace` not created yet. Grep of the real index for prompt fragments: clean.

## What P2 added
- `src/rules/` engine + linter; `rules/default.yaml` (8 kinds + unclassified, S/M/L, `ignore` list for harness commands like `/clear`). Kind/size = highest summed rule weight; size falls back to prompt length (S < 200, M < 1200, L).
- Labels at ingest: human/peer prompt text → classify in memory → `records.issue_kind/issue_size/issue_features` (rule ids only). Chunk key = label of its first labelled prompt + model of its first main message. Notification-started chunks have no key (`kind = null`) and are skipped as units.
- `meta.rule_version`: a rules change resets the index and re-reads all transcripts (~33 s), because text is never stored.
- `wallpace classify` (kind × size table + rule hits), `wallpace baseline` (writes `<home>/baseline.json`, levels see Decided below, min n 8 / 3 sessions), `wallpace backtest`.
- Units for baselines/backtest: chunks with a task prompt and ≥ 1 min engaged (drops the 0m lone-prompt chunks).

## Gate 1 result: partial pass (details `_docs/research/gate1-backtest.md`)
- Kind beats pooled in 4/4 folds, but only −6% log pinball at P50. **Size tier from the prompt adds nothing; model adds nothing.**
- Best issue-time key: **kind + session opener** (first chunk of a session or not): −11% P50, −8% P80 vs pooled. P80 coverage ≈ 83% everywhere.
- Typical miss ≈ 2.1× regardless of key. Actual-rounds oracle is far better (−30%); predicted rounds can't be scored on history.
- The backtest keeps extra exploratory estimators (project, opener, kind-group, prompt-count oracles) in `ESTIMATORS`; `--min-wall <sec>` sets the length filter. Every estimator over-predicts more in later folds (drift).

## Decided (2026-12-09, Toby, following WP-Neon's review)
1. **Baseline key** `(kind, opener, model)` → `(kind, opener)` → `kind` → pooled, units ≥ 60 s. Done in `LEVELS` (`src/baseline.ts`). Opener = first task chunk of a session. Size is only the agent's own pre-work judgment on receipts; receipts also record `opener`, so Gate 2 can check that it isn't a chunk artifact.
2. **Receipts carry `predicted_human_prompts`**, measured at close as the chunk's `human_prompts` (not vague "rounds").
3. **P3 order**: estimate + receipts + auto-close first (~1-1.25 h) so collection starts, then a minimal calibrate (~0.5 h). No more regex tuning.

## Next: P3 (≈ 1.5-2 session hours)
- First: `/wallpace:estimate` (paired fields: unaided guess, agent size, predicted_human_prompts, opener, baseline P50/P80, final), `receipts.jsonl`, auto-close + lazy reconciliation. Then a minimal `/wallpace:calibrate`.
- Repo overrides (`<repo>/.wallpace/rules.yaml`) not done yet (needs per-project rules at ingest; deferred until calibrate needs it).

## Still open
- Reserve the name: GitHub org `wallpace`, npm org/package, domains (.com/.io/.dev). Needs Toby.
- Toby to spot-check a few hand-verified traces: `bun scripts/timeline.ts test/fixtures/traces/<name>` vs `test/fixtures/traces/expected.json`.
- Branch-split fixture from real data also has an overnight gap; branch splitting is covered by a synthetic test only.
- `human_in_loop` is inflated when `concurrent_sessions` > 1 (not used by the backtest, which scores `wall_engaged`).
- Linter does not catch overlapping alternatives under a quantifier (`(a|a)+`); fine for hand-written rules, revisit before LLM-edited rules (calibrate).

## Team notes
- WP-Review (Codex) and WP-Neon (Gemini) are peer reviewers. **Involve WP-Neon only with Toby's approval.**
- Estimate in session hours (global rules).
