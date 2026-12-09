# Next session

## State (2026-12-09, end of P1)
- **P1 done** (uncommitted unless Toby committed at wrapup). Plan: `_docs/plans/design-v1.md`.
- Toolchain: Bun 1.4.5 + TypeScript 7.0.2. TS 7 ships the native compiler as `tsc` (no separate `tsgo`). `bun run check` + `bun test` (37 tests) work together. No lint/format yet.
- Full backfill of `~/.claude/projects` (3,488 files, 9.7 GB) runs cleanly: 0 unparseable lines, 2,261 sessions, 5,741 chunks, ~35 s cold, ~0.1 s incremental. Index ~287 MB. Only run so far into a scratch store (`WALLPACE_HOME=/tmp/wp-p1/home`); `~/.wallpace` not created yet.
- Corpus totals: 1,737 h engaged = agent 54%, external wait 6%, human 37%, unobserved 2.4%.

## How the clocks work (decisions made in P1)
- Facts only: records (ts, stream, prompt/activity, origin), steps (tool_use → end), messages (tokens, deduped by message id, last wins), cost-state. Project and branch hashed, on prompts only.
- Background steps end at their task-notification (`<tool-use-id>` links back); foreground at their tool_result. Open steps (missing Stop) close at their start.
- Engaged = every stream bridged over gaps ≤ 15 min, plus wait steps of any length, plus other steps ≤ 15 min. A non-wait step > 15 min (unanswered question, approval left overnight) counts as idle.
- Priority partition per chunk: external_wait > agent_work > human_in_loop > unobserved.
  - human = AskUserQuestion + interactively approved calls (`permissionDecision.source` user_temporary, or user_permanent without ruleSource) + gaps ≤ cap that end in a human prompt. Gaps before notifications/peer messages are not human.
  - agent = main turn spans (minus human steps) ∪ sub-agent spans.
- `agent_summed` excludes main's time blocked on a foreground Agent call (found during hand verification: it inflated parallelism to 1.43 for a plain foreground agent).
- Chunks split at engaged gaps and at a prompt whose branch differs. `concurrent_sessions` + `concurrency_avg` per chunk.
- Model ids canonicalized (`-YYYYMMDD` and `[1m]` dropped) for baseline keys and cost-state matching.

## Token reconciliation (cost-state)
- Fixture test: transcript tokens match cost-state exactly for non-Haiku models; Haiku buckets are a lower bound (harness side-calls for titles/classifiers run on Haiku and never reach transcripts).
- Corpus: 82% of (session, model) pairs match exactly on all 4 token fields, 85% within 2%. Remaining gaps: sessions spanning several processes (cost-state is per process; we keep the longest), missing sub-agent transcripts, empty cost-state after resume.

## Next: P2 (≈ 1.5-2 session hours)
1. Rules engine + static linter (`rules.yaml`, JS RegExp, 500-char input cap), 6-8 kinds + S/M/L.
2. **Issue-time features from the first prompt only.** Needs a transient hook in ingest: derive features from the first human prompt's text in memory, store only kind/size/feature ids (never text). Add those columns to `schema.ts`; keep the leak test green.
3. `baseline.json` with hierarchical fallback; `wallpace backtest` (chronological, unit-grouped) vs pooled / per-kind / rounds×3 min → **Gate 1**.
- Consider: drop zero-length lone-prompt chunks from baselines (e.g. a slash command alone); 0m chunks exist.
- `human_in_loop` is inflated when `concurrent_sessions` > 1 (Toby often runs 5-8 sessions at once); keep it in mind for the backtest.

## Still open
- Reserve the name: GitHub org `wallpace`, npm org/package, domains (.com/.io/.dev). Needs Toby.
- Toby to spot-check a few hand-verified traces: `bun scripts/timeline.ts test/fixtures/traces/<name>` vs `test/fixtures/traces/expected.json`.
- Branch-split fixture from real data also has an overnight gap; branch splitting is covered by a synthetic test only.

## Team notes
- WP-Review (Codex) and WP-Neon (Gemini) are peer reviewers. **Involve WP-Neon only with Toby's approval.**
- Estimate in session hours (global rules).
