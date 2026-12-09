# Next session

## State (2026-12-09)
- Folder renamed to `wallpace`; Claude memory now keyed by `/Users/atomic/projects/ai/wallpace`.
- **Design approved: `_docs/plans/design-v1.md`.** Read it first; it is the plan.
- Research done: `_docs/research/prior-art.md` (agentpace is the closest competitor; claude-eta injects tokens per prompt), `_docs/research/capture-spike.md` (transcripts give ~all actuals at zero cost; hooks fire live, ~10 ms, silent).
- Reviews: `_docs/reviews/design-v0-review.md` (WP-Review), `design-v0-review-2.md` (WP-Neon, approved), `design-v0-response.md`.
- No code, no remote. `.workerdeck.json` is untracked (WorkerDeck's file; left alone).

## Next: pilot phase P1 (≈ 2-2.5 session hours)
1. M0 scaffold: Bun + TypeScript 7; confirm `bun test` + `tsgo --noEmit` work together before adding lint/format. Update the AGENTS.md wrapup config (check/test commands) once code exists.
2. Incremental transcript parser for `~/.claude/projects/**` (file identity + last complete record cursor; known fields only).
3. Chunk segmentation (idle gap > 15 min or `gitBranch` change).
4. Clocks: `wall_engaged` + overlap-safe `agent_work` / `external_wait` / `human_in_loop` / `unobserved`, `concurrent_sessions`.
5. Fixtures: 10 hand-verified traces + traps (parallel tool calls, background tasks, approvals, overnight pause, missing Stop), `cost-state` token reconciliation.
6. Field allowlist + one leak test.
Exit: clocks match hand-timed traces; full backfill runs cleanly.

Then P2 (rules, size tier, Day-1 backtest = Gate 1), P3 (estimate skill, receipts, calibrate), M2 (hooks + statusLine mod).

## Still open
- Reserve the name: GitHub org `wallpace`, npm org/package, domains (.com/.io/.dev). Needs Toby.
- Throwaway spike scripts live in `/tmp/wallpace-spike/` (profile/analyze/subagents/probe.ts); reuse ideas, not code. /tmp may be cleared.

## Team notes
- WP-Review (Codex) and WP-Neon (Gemini) are peer reviewers. **Involve WP-Neon only with Toby's approval.**
- Estimate in session hours (global rules).
