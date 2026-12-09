# Wallpace v0 design — second adversarial review (WP-Neon)

Date: 2026-12-09  
Inputs: `AGENTS.md`, `_docs/plans/design-v0.md`, `_docs/research/capture-spike.md`, `_docs/research/prior-art.md`, `_docs/reviews/design-v0-review.md` (WP-Review), `_docs/reviews/design-v0-response.md` (Wallpace).

## Bottom line

WP-Review caught real engineering bugs in `design-v0` — notably overlapping clock arithmetic (negative model residual), future-evidence leakage in the `eng/plan` rule, and the lack of a clean forecast endpoint. **However, WP-Review also dragged a single-user personal dev tool into clinical-trial and enterprise-compliance overhead**, and Wallpace's response accepted nearly all of it uncritically while claiming it still fits in 6–11 session hours.

More importantly, **all three documents missed two foundational modeling gaps**:
1. **Task size/complexity is absent.** Conditioning on `kind` alone (`eng/fix/bug`, `eng/feature/ui`) mixes 3-minute fixes with 3-hour investigations. Without a size signal, coarse kinds will lose to `predicted_rounds × 3 min` even if classification is 100% accurate.
2. **Hooks aren't needed in the pilot.** The capture spike proved transcripts already give 100% tool-call matching, tokens, sub-agent spans, and turn/wait splits at **0 ms runtime cost and 0 tokens**. Building async hooks, drop counters, and burst benchmarks before the UI mod exists adds risk and hours with almost no pilot payoff.

Cut the RCT, cut enterprise privacy theater, defer hooks until the UI mod, add a size tier + active-chunk backfill, and you get a sharper pilot in **4–6 session hours** that works on Day 1.

---

## Blocking findings

### B1. Task size / complexity is completely missing from the estimator (missed by all three)
- **Problem:** `design-v0` (§8–9), WP-Review, and Wallpace's response all key baselines solely on `kind × model × harness`. A single kind like `eng/feature/ui` or `eng/fix/bug` spans two orders of magnitude (a 4-minute CSS fix vs. a 3-hour state-management bug). A `kind`-only baseline will return unhelpfully wide ranges (e.g., P50 12m, P80 2h) and will likely **fail Gate 2** against `predicted_rounds × 3 min` — not because historical grounding fails, but because `predicted_rounds` carries a size signal and `kind` alone does not.
- **Prior art already hinted at this:** `prior-art.md` notes that agents are bad at absolute time (4–50x off) but reasonably good at *relative effort ranking* (`r ≈ 0.4`), and `agentpace` gets accuracy from decomposing plans into sized subtasks. Dropping plan decomposition *and* omitting a size tier leaves the estimator blind to scope.
- **Concrete alternative:** Make **issue-time size** a first-class dimension alongside `kind` — either a coarse `S / M / L` tier (e.g., `S`: 1–2 files / quick change, `M`: multi-file feature or debug, `L`: cross-cutting / multi-step) or the agent's pre-work predicted rounds/subtasks. Key baselines on `(kind, size, model)` with hierarchical fallback to `(kind, model)` → `(size, model)` → pooled.

### B2. Explicit receipts will go unclosed — and agent self-closure breaks the zero-token constraint (challenges WP-Review #1 & Wallpace's response)
- **Problem:** Real sessions rarely end with a clean "task complete" ceremony. Users get interrupted, pivot to a bug, say "looks good" and close the terminal, or hit `PreCompact`. Wallpace's workaround ("the agent closes its own receipt with one CLI call") has two fatal flaws:
  1. **Memory vs. token paradox:** How does the agent remember 25 turns later (especially after compaction) that a receipt is open? If you rely on conversation history, it forgets; if you inject a reminder into every turn, you violate Toby's zero-token constraint.
  2. **Premature closure:** Agents routinely think they are done at turn 1, right before the user runs tests and triggers 4 turns of rework. Self-closing on perceived completion truncates the exact tail that blows up estimates.
- **Concrete alternative:** Keep **explicit opening** (natural, happens inside `/wallpace:estimate`), but replace in-session closing with **auto-close + lazy reconciliation**:
  - Bind an open receipt to `(session_id, git_branch, start_ts)`.
  - Automatically compute a provisional end boundary at the last active turn before: `SessionEnd`, an idle gap > 30 min, a branch switch, or a new receipt opening in the same session.
  - Reconcile lazily in 2 seconds at the start of the next `wallpace estimate` or `/wallpace:calibrate` (e.g., `"Pending: 'Add auth middleware' — 42m engaged (18m active, 9m test wait). [d]one / [m]erge next / [p]aused / [a]bandoned"`). Zero in-session tokens, zero forgotten-open receipts, and rework stays attached.

### B3. A randomized baseline-visibility trial with one user is underpowered, contaminated, and unnecessary (challenges WP-Review #4 & Wallpace's acceptance)
- **Problem:** WP-Review overreached into clinical-trial methodology. One developer makes perhaps 15–40 explicit scorable estimate requests in 2–4 weeks (7–20 per arm before dropping paused/abandoned tasks). With heavy-tailed task durations, an n≈10/arm RCT has virtually no statistical power. Worse, WP-Review itself notes that repeated exposure teaches the control arm (spillover), and the user is forced to deliberately handicap their own tool 50% of the time for a month.
- **Concrete alternative:** Drop randomization completely. Use **within-task paired scoring on 100% of forecasted tasks**:
  1. Lock scope, target clock, and the agent's `unaided_guess` *before* querying the baseline.
  2. Query and display `baseline_p50_p80`.
  3. Record `final_communicated_estimate` and score all three (`unaided_guess`, `baseline`, `final`) against `actual`.
  This doubles your sample size, eliminates self-sabotage, and directly answers both questions: (a) is the deterministic baseline more accurate than the unaided agent, and (b) does showing the baseline pull the communicated estimate closer to actual?

### B4. Day-1 unit mismatch: turn baselines cannot answer task-level estimate questions (missed by all three)
- **Problem:** `capture-spike.md` shows turn active time has **p50 32 s, p90 10.1 min**. Nobody asks an agent to estimate a 32-second turn; people estimate multi-turn tasks (15 min to 3 session hours). Because WP-Review and Wallpace defer all historical task segmentation until after the pilot, the pilot starts on Day 1 with **n=0 task baselines** — rendering `/wallpace:estimate` useless for the first few weeks until enough explicit receipts accumulate.
- **Concrete alternative:** Use **active session chunks** from the 3,502 existing transcripts as a Day-1 task proxy (contiguous turns separated by an idle gap > 15–20 min or a `gitBranch` change, as `capture-spike.md` already noted for `clauc`). Store `unit_source: session_chunk | explicit_receipt` so they are never conflated, and let explicit receipts gradually outweigh chunks as they accumulate. That takes ~30 lines of code and makes the estimator useful on Day 1.

---

## Important findings

### I1. The pilot cut (6–11h) is under-estimated for the accepted checklist — and includes hooks prematurely
- **Problem:** Wallpace's response accepts 10/10 of WP-Review's findings (hooks, drop counters, burst benchmarks, incremental transcript join, overlap math, precompiled linear-time rule engine, LLM calibration loop, RCT instrumentation, privacy sentinel test suite, token reconciliation) plus stated-estimate regex, and still quotes 6–11 session hours. That checklist is actually **12–16 session hours** in disguise.
- More fundamentally: **why are hooks in the pilot at all?** Per `capture-spike.md`, transcripts already provide 100% tool-call pairing, durations, tokens, sub-agent spans, and turn/wait splits at literally zero runtime cost. Hooks are only strictly needed for (a) the live UI mod (deferred past the pilot) and (b) `duration_ms` verification (a one-time check, not a runtime requirement).
- **Concrete alternative:** Build the pilot **transcript-first** (lazy incremental ingest when `wallpace` CLI runs). Add thin hooks in M2 alongside the UI mod (or if Toby wants hooks in the pilot to validate the full architecture early, hook only `SessionEnd` + `Stop` and skip `PreToolUse`/`PostToolUse` until the mod needs live tool state).

### I2. "Session hours" is never mapped to a single primary target clock (missed by all three)
- **Problem:** `AGENTS.md` commits to estimating in **session hours**, `design-v0` defines 8 clocks, and WP-Review says "pick one target clock" — yet nobody named which clock equals session hours. If `agent_active` (18m) is reported for a task that took 45m of interactive afternoon work (18m agent + 7m tests + 20m human review/prompting), the user will distrust the estimate.
- **Concrete alternative:** Define the primary target clock explicitly as **`wall_engaged`** (first event to last event, excluding idle gaps > 15 min). Always report it with a 3-part breakdown: `agent_work` (union of active main+subagent intervals minus external waits), `external_wait` (tests/builds/CI/deploys/sleep), and `human_in_loop` (short inter-turn gaps + `AskUserQuestion`). Report `agent_summed` and `parallelism` as secondary metadata.

### I3. Privacy requirements overreached into enterprise compliance theater (challenges WP-Review #5 & Wallpace's acceptance)
- **Problem:** WP-Review demands opaque local IDs, deletion tombstones preventing reimport, and a synthetic sentinel-string leakage test suite across events, SQLite, receipts, notes, skill transcripts, and error logs — and flags sending historical prompts to the same LLM provider as a "new disclosure." This treats a local single-user CLI as a multi-tenant SaaS pipeline. `~/.claude/projects/` *already* stores full unencrypted transcripts on the same disk, and `/wallpace:calibrate` runs on the same model provider that processed those prompts.
- **Concrete alternative:** Keep sensible local hygiene without the ceremony:
  - Persist only features, categories, counts, timestamps, and project hashes in `~/.wallpace/` (small, clean, future-shareable).
  - Default calibration digests to **project-scoped** categorical summaries + optional `ai-title` (prevents accidentally mixing NDA client contexts and keeps tokens low).
  - Show rule diffs before saving.
  - **Drop** sentinel-string test suites, opaque ID indirection, and reimport-prevention deletion specs from v0.

### I4. Over-engineered rule engine and calibration loop (challenges design-v0 §8/§10 & WP-Review #6)
- **Problem:** `design-v0` proposes a 6-step calibration loop (stratified sampling of 100–200 units → held-out split → bounded iterative LLM rule-writing rounds → backtest → markdown notes → diff approval). WP-Review adds a "linear-time regex subset", precompiled rule packs, and a blinded audit of heuristic links (impossible with one user).
- **Concrete alternative:**
  - Start with 6–8 coarse kinds (`feature`, `bugfix`, `refactor`, `test`, `docs`, `ops`, `plan/research`, `chore`) using standard JS `RegExp` with a 10-line static linter (reject nested quantifiers, truncate matched input to 500 chars).
  - Simplify `/wallpace:calibrate` v0 to 4 steps: (1) CLI prints a compact digest of unclassified/high-variance chunks, (2) LLM edits `rules.yaml` directly, (3) CLI runs `wallpace classify --diff` showing coverage & sample label changes, (4) user approves and CLI rebuilds `baseline.json`. No multi-round automated optimization loop until needed.

### I5. Cross-session parallelism (WorkerDeck / multiple terminals) distorts human-wait clocks (missed by all three)
- **Problem:** Both `design-v0` and WP-Review only model *sub-agent* parallelism within one session. In practice (including this repo's own WorkerDeck workflow — `capture-spike.md` shows 7h of workerdeck shell), a developer often runs 2–4 sessions concurrently. While you review Session B for 5 minutes, Session A logs 5 minutes of `human_wait`, inflating `wall_engaged` on both.
- **Concrete alternative:** Don't solve this in v0, but document it as a known bias in `wall_engaged` / `human_in_loop`. Because `~/.wallpace/` is a global store across projects, a future pass can trivially detect overlapping active intervals across sessions and flag `concurrent_sessions > 1`.

---

## Minor findings

### M1. Minimize always-on skill-discovery token overhead
- **Problem:** Every registered Claude Code skill adds its name and description to the system prompt of *every* session. Registering 3 separate skills (`/wallpace:estimate`, `/wallpace:calibrate`, `/wallpace:report`) adds unnecessary permanent footprint.
- **Alternative:** Drop `/wallpace:report` as a skill (make it a CLI command `wallpace report`). Keep at most `/wallpace:estimate` (ultra-short description, ~15 words) and `/wallpace:calibrate` (or unify under one `/wallpace` skill).

### M2. TypeScript 7 (`tsgo`) tooling caveat
- **Problem:** `AGENTS.md` specifies Bun + TypeScript 7. TS7's native Go compiler (`tsgo`) is fast for CLI typechecking, but does not expose the legacy TS5/6 programmatic Compiler API used by some lint/test plugins.
- **Alternative:** In M0, verify `bun test` + `tsgo --noEmit` work cleanly together before adding lint/format tooling.

---

## Verdict on Wallpace's pushbacks

| Pushback | Verdict | Why |
|---|---|---|
| **Keep stated-estimate extraction (Stop regex) as a diagnostic** | **Not justified — cut it.** | Regexing assistant prose (`"~2 hours"`, `"3 days"`) will fire constantly on timeouts, SLAs, PR history, and retrospective statements. Stripping the text ("store number + unit only") makes false positives impossible to audit, turning it into a noisy, untrustworthy metric. Paired `unaided_guess` inside `/wallpace:estimate` already gives you a clean, exact measure of unaided error. |
| **Keep kind-of-work rules + calibrate loop in the pilot** | **Justified — with simpler v0 loop.** | This is Toby's core differentiator and works on Day 1 against 3,502 transcripts. Keep it, but strip the multi-round automated LLM optimization loop (see I4). |
| **Build the UI mod right after the pilot (1–2h)** | **Justified — specify mechanism.** | A live status indicator is actually the best dogfooding feedback loop for catching bad classifications and clock bugs immediately. Realistic in 1–2h *only* if implemented via Claude Code's `statusLine` command reading a tiny live state file (not a custom TUI/patch). |

---

## Simpler 80%-value alternative & revised pilot cut

If the goal is to prove whether empirical history grounded in `(kind, size)` actually fixes agent estimates — with zero runtime overhead during normal sessions — cut the pilot to **4–6 session hours**, then add hooks + mod immediately after:

| Phase | Scope | Est. | Exit gate |
|---|---|---:|---|
| **P1: Transcript core & clocks** | Repo scaffold (Bun + TS7), incremental transcript parser (`~/.claude/projects/**`), active-chunk segmentation (>15m gap / branch split), `wall_engaged` + overlap-safe `agent_work` / `external_wait` / `human_in_loop`, hand-verify 10 real traces + 1 `cost-state` token fixture. | 1.5–2.5 h | Clocks match hand-timed traces; 3,502 transcripts backfill cleanly. |
| **P2: Coarse rules, size tier & Day-1 baseline** | 6–8 coarse kinds + `S/M/L` size proxy, `rules.yaml` engine (shared pure module), `baseline.json` (P50/P80 with hierarchical fallback), backtest CLI comparing `(kind, size)` vs pooled median vs `predicted_rounds × 3m`. | 1.5–2 h | Backtest on historical chunks shows whether `(kind, size)` beats pooled & rounds on Day 1. |
| **P3: Estimate skill, auto-closing receipts & light calibrate** | `/wallpace:estimate` (records `unaided_guess`, shows baseline, records `final_estimate` + receipt bound to session/branch), lazy auto-close + 2s confirmation CLI, simplified `/wallpace:calibrate` (digest → rule diff → rebuild). | 1–1.5 h | Receipts close automatically without in-session friction; paired scoring works end-to-end. |
| **M2 (post-pilot): Thin hooks + `statusLine` mod** | Silent async hooks (`Stop`, `SessionEnd`, optional `Pre/PostToolUse` writing `~/.wallpace/live/<session>.json`), Claude Code `statusLine` script showing live kind, elapsed `wall_engaged`, and active wait. | 2–3 h | Hook overhead verified; live classification visible during daily work. |

**Total pilot: 4–6 session hours** (vs. 12–16h disguised as 6–11h).  
**Two clean gates:**
1. **Day 1 (offline backtest):** Does `(kind, size)` on historical active chunks beat pooled P50/P80 and `rounds × 3m`?
2. **After 2 weeks (paired receipts):** Do auto-closed receipts reconcile cleanly with low friction, and does showing the baseline cut `|log(actual / estimate)|` vs. the agent's locked `unaided_guess`?
