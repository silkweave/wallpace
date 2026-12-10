# Team trial 2: Box 4-task batch on a master receipt (2026-12-10)

Lead Box (WorkerDeck session 49da7ed8, transcript session d00ea453), workers BOX-UX (6f83e751), BOX-Mythos (ce00bac4), BOX-Review (23d8234f, Codex: no transcript adapter). The first run on the master-receipt model (`estimate --plan` → `subtask` ×3 → `start`). All receipts closed.

## Flow

- Planned 11:53:59, forecast 18m (P50, no adjustments), three sub-tasks declared 11:54:09, started 11:54:57 with the window from the go prompt (11:54:54).
- Claims opened windows at the hand-off prompt (11:55:20). BOX-Review's claim was recorded with no window (unmeasured harness).
- Every sub-task closed before the master. No `--force`, `replan`, `delete`, `amend` or "Check these" flags.
- The 4th task (signals list, tracker form reading the catalogue, `UserChip` full name) was Box's own part, done inside the master window, together with coordination and the final verify plus rendered gate (176/176).
- `box verify` runs on the shared tree, so the three committers queued for it: BOX-UX → BOX-Mythos → Box.

## Receipts

| Receipt | Who | Guess | Estimate | Actual task time | Estimate ÷ actual | Guess ÷ actual |
|---|---|---|---|---|---|---|
| r-mxh0vvbx-aj7s (master) | Box | 60m | 18m (P50); planned critical path 15m | **12.5m** elapsed | 1.4× (path 1.2×) | 4.8× |
| r-mxh0w32b-ivns | BOX-UX | 40m | 12m | 8.6m | 1.4× | 4.7× |
| r-mxh0w35g-ajl9 | BOX-Mythos | 35m | 12m | 10.6m | 1.1× | 3.3× |
| r-mxh0w3b6-1emm | BOX-Review | 20m | 15m | unmeasured (claim→close 6.1m wall) | – | – |

Team: 12.5m elapsed, effort 31.7m measured (12.5m lead + 19.2m in sub-tasks), parallelism 2.5; with BOX-Review's ~6m about 38m and 3.0. Delegated wait in the master: 0.4m, so the lead was working almost the whole time.

## Time inside vs outside the windows

| Stretch | Task time | Human/peer wait | Prompts |
|---|---|---|---|
| Lead before start (from 11:53:32) | 0.8m | 0.5m | 1 |
| Lead window | 12.5m (0.1m wait) | 0 | 3 (1 human, 2 peer reports) |
| Lead after close | 0.3m | 0 | 0 |
| UX window | 8.6m (0.3m wait) | 0 | 2 |
| UX after close | 0.6m | 0 | 0 |
| Mythos window | 10.6m (0.1m wait) | 0 | 1 (the hand-off) |
| Mythos after close | 0.4m | 0 | 0 |

2.1m of 33.8m measured team task time sat outside windows (6%, against 27% in trial 1). Most of it is the lead's planning before the go prompt, which belongs outside.

## Findings

1. **The planned flow works.** Plan, hand-off, claim, close, roll-up, all without corrections. Windows caught 94% of the work.
2. **Baseline-grounded estimates were close; gut guesses were not.** All three estimates were 1.1-1.4× high, the guesses 3.3-4.8× high. This is the first run where the declared sub-task estimates came from the baseline. The planned critical path (15m) was the best master forecast.
3. **The lead's own part is hidden in coordination.** The master's 12.5m holds Box's part 3, coordination and the final verify. So "lead/coordination" overstates coordination, and the part has no estimate of its own to score. Options: the lead declares its own part as a sub-task and claims it in its own session (needs a nested window in one session: today one running receipt per session), or the skill tells the lead to hand off every part and keep the master for coordination only. Decision for Toby.
4. **The shared verify queue set the critical path.** Elapsed ended 1.4m after BOX-Mythos closed: the last in the verify queue (the lead) finishes the batch. The critical-path estimate should include the serial verify slots.
5. **Unmeasured worker.** BOX-Review (Codex) shows "done" with no time, so effort and parallelism are understated. Known gap: no Codex rollout adapter.
6. **Peer gaps didn't matter here.** No worker waited on its lead inside or after a window (the after-window stretches have 0 wait). The `peerWait` question from trial 1 stays open but this run gives no new evidence.

## Track record after this run

Measured sub-tasks: estimate closer than guess 2/2. Master: P50 closer than guess (again); P50 ×1.4 high.
