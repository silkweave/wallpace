# Team trial 1: Box UI-POLISH step 5 (2026-12-10)

Lead Box (session 00fe6acb), workers BOX-UX (35c517db, two parts in sequence) and BOX-Mythos (ffdcc544). All receipts closed.

## Receipts

| Receipt | Who | Guess | Baseline P50 | Final | Actual task time |
|---|---|---|---|---|---|
| r-mxgyvxkr-fomu (parent) | Box | 75m | 14m | 29m (+10 browser, +5 test-suite) | **9m** elapsed |
| r-mxgywn7o-wbbu (A) | BOX-UX | 20m | 8m (claim) | – | 1.9m |
| r-mxgywndz-b80r (B) | BOX-Mythos | 20m | 8m (claim) | – | 1.3m (amended from 10:58:55) |
| r-mxgyzphn-ee98 (D1, after A) | BOX-UX | 20m | 7m (claim) | – | 4.8m |

Team: 9m elapsed, effort 17m (8.6m lead + 8m sub-tasks), parallelism 1.8.

## Time inside vs outside the windows (measured from the transcripts)

| Stretch | Task time | Human/peer wait | Prompts |
|---|---|---|---|
| Lead before its receipt (10:56:13-10:58:02) | 1.3m | 0.5m | 2 |
| Lead window | 8.6m (0.4m external wait) | 0.9m | 4 |
| Lead after close (wrapup, records) | 1.5m | 1.5m | 2 |
| UX before claiming A | 0.1m | 0 | 1 |
| UX window A | 1.9m (0.2m wait: rendered run) | 0 | 0 |
| UX between A and D1 | 0.2m | 0.2m | 1 |
| UX window D1 | 4.8m | 0 | 0 |
| UX after D1 close | 1.0m | 3.0m | 3 |
| Mythos window | 1.3m | 0 | 1 (the hand-off) |
| Mythos after close | 1.9m | 8.4m | 6 |

The windows caught the work: outside them is 0.3m before claims and 4.4m after closes (2.9m for the workers plus 1.5m for the lead's wrapup; correction from WP-Neon's review), spread over 9 peer messages (reports, questions about the claim, wrapup). The Pressable base-class change happened inside D1, so it counts toward D1 rather than A. That's correct, because it was D1 work. The lead lost 1.3m by opening its receipt after starting the inventory.

## Findings

1. **The solo baseline predicted the effort, not the duration.** The baseline P50 was 14m, the total effort 17m, and the elapsed time 9m. Splitting the work divided the time by 1.8. A team estimate should be about the solo baseline divided by the expected parallelism, i.e. a `parallel` (−) adjustment. The only code for splitting today, `multi-part`, adds time.
2. **Both adjustments were wrong.** `browser +10` and `test-suite +5` had 0.4m of real waits behind them: the browser pass is quick agent work, and verify took 6.9 s. The codes are meant for waits that are known to take minutes. Per-code scoring will show this over time; the skill should say "only for a wait known to take minutes".
3. **Unaided guesses ran 4-15× high** (parent 8×, parts 10×, 15×, 4×). The parts' declared guesses were never grounded: `subtask` takes a gut figure and shows no baseline. The claim's baseline (7-8m) was closer on every part.
4. **Peer messages count as human time and prompts.** Waiting on the lead shows up as "human" in workers' sessions. Inside the windows it was 0 here, so the scores are unaffected, but a worker waiting on its lead mid-task would have that wait taken out of task time.
5. **The dependent hand-off (D1 declared after A) worked:** the parent window stayed continuous, with 1m counted as delegated wait.

## Proposed changes

- `parallel` (−) adjustment code; the skill says the lead's final is the expected duration (critical path), with sub-task guesses as effort.
- `subtask` shows the part's baseline and records the declared estimate through the same computed final (P50 default, coded adjustments).
- `score` reports median parallelism for team receipts.
- `browser`/`test-suite`/`build` help text: only for waits known to take minutes.
- Later: tell peer messages apart from human prompts in the clocks (counted as delegation for workers).

_Corrections after review (2026-12-10): with the lead's 1.3m before its receipt, 6.0m of 22.6m team task time (27%) sat outside receipt windows; windows now start at the triggering prompt. Dividing the solo baseline by this run's parallelism would use the outcome to make the forecast (WP-Review): no `parallel` code; team elapsed is forecast from the lead's baseline and the planned critical path._
