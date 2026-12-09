# Gate 1: Day-1 backtest (2026-12-09)

Corpus: full `~/.claude/projects` backfill (3,498 files, 2,267 sessions, 5,758 chunks). Rules `rules/default.yaml` (version `015ffdb54bb08211`).
Units: 3,950 chunks with a task prompt and ≥ 1 min engaged (467 skipped without a task prompt, e.g. notification-started; 1,341 under 1 min).
Split: sessions ordered by first chunk, 40% warmup, 4 expanding-window folds (2026-10-13 → now). A fold trains only on units that ended before it starts; no session on both sides.
Metric: pinball loss on log duration (scale-free) at P50 and P80, median |log(actual/P50)|, P80 coverage.

| estimator | pin50 | pin80 | med\|log\| | cov80 | folds beating pooled (50/80) |
|---|---:|---:|---:|---:|---|
| pooled | 0.511 | 0.318 | 0.83 | 84% | – |
| kind | 0.481 | 0.308 | 0.80 | 83% | 4/4, 4/4 |
| size | 0.508 | 0.316 | 0.83 | 86% | 3/4, 2/4 |
| kind+size | 0.484 | 0.310 | 0.82 | 83% | 4/4, 3/4 |
| kind+size+model (planned key) | 0.483 | 0.312 | 0.81 | 83% | 4/4, 3/4 |
| project | 0.503 | 0.311 | 0.83 | 82% | 2/4, 3/4 |
| kind+project | 0.481 | 0.306 | 0.79 | 82% | 4/4, 4/4 |
| opener (first chunk of session?) | 0.483 | 0.306 | 0.81 | 84% | 4/4, 4/4 |
| **kind+opener** | **0.454** | **0.294** | **0.76** | 83% | 4/4, 4/4 |
| kind+opener+project | 0.473 | 0.301 | 0.79 | 80% | 4/4, 4/4 |
| rounds×3m (oracle) | 0.378 | 0.464 | 0.66 | 35% | 4/4, 0/4 |
| rounds×fit (oracle) | 0.359 | 0.243 | 0.58 | 85% | 4/4, 4/4 |

Oracle = uses the chunk's actual number of rounds, known only after the work. Predicted rounds do not exist in history, so the plan's "rounds × 3 min" contender can't be scored honestly on Day 1; the oracle is its ceiling.

## Findings

- **Kind beats pooled, but modestly**: −6% P50 loss, every fold. P80 is well calibrated everywhere (≈ 83-86% coverage).
- **Size tier from the prompt adds nothing.** S/M/L from prompt length and keywords doesn't separate durations (S sometimes has a higher P50 than L). Model adds nothing either.
- **"Session opener" is the most useful extra feature** (first chunk of a session vs later): kind+opener is the best issue-time estimator, −11% P50 / −8% P80 vs pooled.
- **Spread is large regardless**: median miss ≈ e^0.76 ≈ 2.1×. Prompt text alone says little about how long a chunk runs.
- **Rounds carry far more signal** (oracle −30% P50). If an agent can predict rounds before work, a rounds-based estimate could beat any history lookup. Only receipts can test that.
- Chore (wrap-ups, stand-bys) is the one kind with a clearly different scale (P50 6m vs 14-25m); "unclassified" is mostly bare "continue with NEXT-SESSION" prompts (P50 25m, size L 30m).

## Verdict

Gate 1 **partially passes**: an issue-time key beats pooled with no leakage, but `(kind, size)` is not the right key and the rounds comparison is untestable on history. Decision needed (see `NEXT-SESSION.md`).

## Addendum: WP-Neon review checks (same day)

Changes from the review: `opener` now marks the session's first *task* chunk, decided before the length filter (it used to be `idx === 0`); the `rounds×3m` P80 now uses the training P80/P50 ratio (it was P80 = P50); rounds oracles exist for all prompts (`prompts×`) and human prompts only (`human×`); scores report `bias` = median log(actual/P50). `wallpace backtest --min-wall <sec>` sets the length filter.

**Sensitivity to the length filter** (pin50 / pin80):

| estimator | ≥ 1 s (5,279 units) | ≥ 15 s (4,602) | ≥ 60 s (3,954) |
|---|---|---|---|
| pooled | 0.971 / 0.536 | 0.715 / 0.415 | 0.511 / 0.318 |
| kind | 0.883 / 0.509 | 0.666 / 0.400 | 0.481 / 0.308 |
| kind+size | 0.870 / 0.503 | 0.665 / 0.401 | 0.484 / 0.310 |
| kind+size+model | 0.811 / 0.488 | 0.645 / 0.401 | 0.482 / 0.311 |
| kind+opener | 0.842 / 0.507 | 0.637 / 0.384 | 0.452 / 0.293 |
| kind+opener+model | 0.801 / 0.495 | – | **0.450 / 0.293** |
| kind+size+opener | **0.784** / 0.500 | – | 0.461 / 0.298 |
| human×fit (oracle) | 0.726 / 0.414 | 0.520 / 0.322 | 0.380 / 0.258 |

- **Size and model only help once sub-minute chunks are included.** They pick out trivial prompts: Haiku chunks are 83-91% under 1 min (harness tests, automation). At ≥ 60 s, size adds nothing and model adds almost nothing.
- **`kind+opener+model` is best or near-best at every threshold.** It beats pooled by 12-18% at P50, in 4/4 folds.
- **Drift:** every estimator over-predicts (bias < 0), and more so in later folds (pooled at ≥ 60 s: −0.20, −0.19, −0.32, −0.31). Chunks have been getting shorter. Recency weighting may earn its place; it is still deferred.
- **Rounds:** human-prompt counts are almost as informative as all prompts (−26% vs −30% at ≥ 60 s), so `predicted_human_prompts` is a measurable target for receipts. A fixed 3 min per round under-predicts (bias +0.35-0.42).
- Winner's curse: the key was picked from ~14 estimators on the same 4 folds; treat −12% as optimistic until receipts confirm it.
