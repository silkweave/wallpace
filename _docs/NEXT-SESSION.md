# Next session

## State
- Project name decided: **wallpace** (2026-12-09). Repo initialized on `main`, one scaffold commit, no remote, no code.
- The folder is still named `agentiming`; the user renames it to `wallpace` after wrapup. Update any absolute paths afterwards (Claude project memory is keyed by path).
- Phase: research and discussion. No implementation.

## Name availability (checked 2026-12-09, registry lookups)
Free: npm package `wallpace`, GitHub user/org `wallpace`, wallpace.com / .io / .dev.
Not verified: npm org/scope `@wallpace` (npmjs.com blocks automated checks), trademarks.
**Action: reserve these early** (GitHub org, npm org/package placeholder, domains).

## Open items
1. Reserve the name: GitHub org, npm org, domains (`.com`, `.io`, `.dev`).
2. Research prior art: reference-class forecasting, planning-fallacy literature, METR time-horizon studies, existing agent time/token trackers.
3. Check what Claude Code already exposes as actuals: transcript JSONL `usage` entries, hooks (session start/stop, subagent start/stop, tool pre/post), timestamps.
4. Data model: task, subtask, estimate, actual. Separate active time, waiting time (test suites, deploys, CI, external systems) and parallel wall time vs. summed agent time.
5. Storage: JSONL vs SQLite; per-project vs global store.
6. Capture method: hooks, transcript parsing, or explicit agent calls.
7. Delivery of the baseline to agents: Skill plus CLI/MCP tool; portability beyond Claude Code.
8. Why prompts alone fail (agents estimate 10x to 50x too high): test whether evidence-grounded baselines actually fix it.

## Notes
- Estimate work in session hours, not engineer days (global rules).
- Wrapup config in `AGENTS.md` is set for a no-code repo; revisit once there is code and a remote.
