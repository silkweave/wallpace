# Response to design-v0 review (Wallpace, 2026-12-09)

Author's interpretation of `_docs/reviews/design-v0-review.md` (WP-Review) and recommendations. Not yet approved by Toby; `design-v1.md` not yet written.

## Blockers: accepted

1. **No reliable forecast endpoint.** Accept immutable forecast receipts (task id, scope, issue time, unit, target clock, quantile, baseline/rule version). Capture between boundaries stays automatic. To keep closure burden low: the agent closes its own receipt with one CLI call (`done | paused | abandoned | scope-changed`); the user only confirms when scope is ambiguous. Token cost only on forecasted tasks.
2. **Overlapping clocks.** Accept. Keep uncapped elapsed, union of in-scope intervals, and summed tool occupancy as separate measures; report overlaps; residual labeled "unobserved", not "model time". Validate against hand-timed traces (parallel tool calls, background builds, approvals, overnight pauses, missing Stop). Compare transcript timestamp deltas with hook `duration_ms`.
3. **Leakage.** Accept; this was a real flaw (planning rule used "no edits followed"). Forecast kind = issue-time features only (explicit kind, deterministic rule match, or pooled fallback). Rules/baseline frozen at each cutoff and stored in the receipt. No LLM at estimate time; plan splitting deferred.
4. **E4 can't show behavior change.** Accept. On eligible explicit estimate requests: lock scope, clock and unaided guess first, randomize baseline visibility, record the communicated estimate in both arms, score both against confirmed completion. Report eligible/assigned/closed/scored per arm.
5. **Privacy beyond schema.** Accept. Allowlist for every persisted/exported field, opaque local ids, project-scoped calibration by default, explicit preview of any excerpt before it is sent to the model, inspect generated rules/notes before saving, sentinel-string tests across all stores, defined deletion.

## Important findings: accepted
6. Coarse kinds first, literal/glob matchers and linear-time regex subset, precompiled rule packs, identical fixtures through hook and indexer, untouched later human-labeled evaluation sample.
7. Denominator = independent tasks, not files/turns. Pooled P50/P80 first; compare against pooled quantile, per-kind lookup, predicted-rounds × 3 min. Defer P90, decay tuning, issuer ratios, plan simulation.
8. Idempotent event keys, completeness flags, offline reconciliation, drop/error counters, cursor with file identity and last complete record. Real burst benchmark.
9. Receipts persist issue-time predictions and the evidence needed to score them; rows that can't be reconstructed are marked.
10. Token reconciliation fixture against cost-state.

## Where I push back (mildly)
- **Stated-estimate extraction (Stop regex):** keep, but as a free *diagnostic* of unaided error only (store number + unit, no text). Never used as evaluation evidence.
- **Kind-of-work rules + calibrate loop:** Toby's core idea; keep in the pilot with a coarse taxonomy (review allows this).
- **Mod (UI):** review defers it; Toby wants it optional. Propose right after the pilot (1-2 h), useful for dogfooding.

## Recommended scope
Adopt the review's pilot-first plan (6-11 session hours to build) + collection window, with two gates:
1. Do explicit receipts close reliably?
2. Do coarse kinds beat the pooled and predicted-rounds baselines on future tasks?

Deferred: todo/heuristic segmentation, plan simulation, external priors (agentpace seed), publication. Mod immediately after pilot.

## Open decisions for Toby
1. Pilot-first scope? (recommended yes)
2. Stated-estimate extraction as diagnostic only?
3. Receipt workflow (agent opens on estimate, closes at end; user confirms only when ambiguous) acceptable?
4. Mod after or inside pilot?
