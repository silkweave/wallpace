# Next session

## State (2026-12-09, end of P3)
- P1 (`8ffc94f`) and P2 (`b8c7e0d`) are committed. **P3 committed.** Plan: `_docs/plans/design-v1.md`.
- Toolchain: Bun 1.4.5 + TypeScript 7.0.2 (`tsc` is the native compiler). `bun run check` + `bun test` (61 tests). No lint/format yet.
- Full backfill: 3,498 files, ~5,770 chunks, ~33 s cold, ~0.6 s incremental, index ~304 MB. Only scratch stores so far (`/tmp/wp-p2/cold`, `/tmp/wp-p3/home`); `~/.wallpace` not created yet.

## First thing next session (Toby's request)
Guide Toby step by step through trying wallpace **manually on an existing project**: commands he runs himself (install the plugin / `--plugin-dir`, open a session in that project, run `/wallpace:estimate` on a real task, watch `wallpace receipts`, close a receipt, `wallpace score`, a `wallpace digest` there). Use a real store (`~/.wallpace`, created on first run, ~30 s backfill) unless he prefers a scratch `WALLPACE_HOME`. Give one step at a time and check each result with him.

## Next: start collection (needs Toby)
1. Install the plugin, e.g. `claude --plugin-dir ~/projects/ai/wallpace` or through a local marketplace (Toby's choice). Check that `/wallpace:estimate` loads and that `${CLAUDE_SKILL_DIR}` resolves in the skill's bash commands. That variable is untested here; if it fails, point the skills at the `wallpace` bin instead.
2. Use `/wallpace:estimate` on real tasks for ~2 weeks. Reconcile at the next estimate or via `/wallpace:calibrate`. Then **Gate 2**: `wallpace score` (baseline vs unaided guess vs final, paired).
3. Optional: one `/wallpace:calibrate` pass on the real store. Keep rule changes only if the backtest score holds.

## What P3 added
- `src/receipts.ts` + CLI `estimate | final | receipts | close | score`. Receipt fields: scope (one line ≤ 120 chars), kind (explicit or rules on scope), agent size, opener, model, unaided guess (locked: `--guess` is required before any baseline is shown), `predicted_human_prompts`, baseline P50/P80/n/key/path, rule version, data cutoff. Events: `receipt`, `final`, `extend` (merge next), `close` (done/paused/abandoned, with the actual frozen). Events after a close are ignored.
- Receipt window: from issue time to the end of the chunk it was issued in (+1 chunk per merge), cut by the next receipt in the same session. It settles once the chunk is over (a later chunk exists, or idle > 15 min). **Deviation from the plan:** the plan said "idle > 30 min"; we reuse the 15 min chunk cap so receipts and baselines agree.
- `measureWindow` in `clocks/chunks.ts`: the same clocks for any window, engaged time only. The refactor left all 5,742 corpus chunks identical.
- `src/calibrate.ts` + CLI `digest | rules show|diff|apply`. `rules diff` relabels into `<home>/candidate/` (~30 s) and compares unclassified coverage, label transitions (counts) and the kind+opener+model backtest. Example: a test rule turning "continue with" into chore cut unclassified from 26% to 16% with no score gain.
- Plugin: `.claude-plugin/plugin.json`, `skills/estimate/SKILL.md`, `skills/calibrate/SKILL.md`.
- Session id comes from `CLAUDE_CODE_SESSION_ID` (set by Claude Code), else `--session`.

## Decided (2026-12-09, Toby, following WP-Neon's review)
1. Baseline key `(kind, opener, model)` → `(kind, opener)` → `kind` → pooled, units ≥ 60 s. Size is only the agent's judgment on receipts; receipts also record opener.
2. Receipts carry `predicted_human_prompts`, scored against the actual `human_prompts`.
3. Receipts first, calibrate minimal, no more regex tuning.

## Still open
- Receipt `scope` is the one stored text field (agent-written). Design §8 says no text in `~/.wallpace`; §5 lists scope. Flag to Toby if that matters.
- Repo overrides (`<repo>/.wallpace/rules.yaml`) not done.
- Recency weighting (backtest shows drift toward shorter chunks) stays deferred until receipts show a bias.
- Reserve the name: GitHub org `wallpace`, npm org/package, domains. Needs Toby.
- Toby to spot-check hand-verified traces: `bun scripts/timeline.ts test/fixtures/traces/<name>` vs `expected.json`.
- The linter misses overlapping alternatives under a quantifier (`(a|a)+`); revisit if LLM-edited rules cause slow matching.
- M2 (silent hooks + statusLine mod) after collection starts.

## Team notes
- WP-Review (Codex) and WP-Neon (Gemini) are peer reviewers. **Involve WP-Neon only with Toby's approval.**
- Estimate in session hours (global rules).
