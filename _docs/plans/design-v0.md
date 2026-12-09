# wallpace design v0

Status: draft for review (2026-12-09). Inputs: `_docs/research/prior-art.md`, `_docs/research/capture-spike.md`.

## 1. Problem and goals

Agents estimate agent-executed work in human "engineer days" and are 4-50x too high (Garikaparthi 2026; LessWrong AgentTime study; Claude Code issues). Prompting doesn't fix it reliably. wallpace grounds estimates in measured history: what similar work actually took, for this user, model and harness.

Goals:
- **G1 Zero-cost capture.** Evidence accumulates automatically. No tokens in normal sessions, hooks add ≤ ~10 ms per event, nothing printed to the agent.
- **G2 Rich actuals.** Separate agent active time, tool time by kind (tests, builds, deploys, CI, sleeps, browser), human wait, wall time, tokens, parallel vs. summed agent time.
- **G3 "Kind of work" nuance.** Every step, turn and task carries a classification from a hierarchical taxonomy; baselines are per kind.
- **G4 LLM thinking only on demand.** A calibration skill (run occasionally, explicitly) discovers kinds of work, writes classification rules and refreshes the baseline. An estimate skill (light) answers "how long will X take".
- **G5 Reproducible numbers.** Statistics come from deterministic code, never from an LLM.
- **G6 Portable core.** Claude Code first; harness-specific code limited to adapters.

Non-goals (v0): team/cloud sync, public dataset, cost forecasting in dollars, scheduling/calendar output, blocking or steering the agent.

Differentiators vs. prior art: main-conversation coverage (agentpace: sub-agents only), zero injection (claude-eta injects every prompt), waiting-time split, learned kind-of-work rules, automatic estimate capture.

## 2. Architecture

```
 ┌──────────── capture (free, automatic) ────────────┐
 │ hooks (Bun, silent, async)    transcript ingest   │
 │   → events/*.jsonl (append)     (backfill + join) │
 └───────────────┬───────────────────────┬───────────┘
                 ▼                       ▼
           index (bun:sqlite, rebuildable from events + transcripts)
                 │  ▲ rules.yaml / taxonomy.yaml (versioned)
                 ▼  │
  CLI `wallpace`: ingest · index · classify · stats · baseline · estimate · report
                 │
     ┌───────────┼───────────────┬───────────────────┐
     ▼           ▼               ▼                   ▼
 /wallpace:calibrate   /wallpace:estimate      mod (optional)     other harnesses
 (LLM: taxonomy,       (light: query          (band/status:      (adapters → same
  rules, labels,        baseline, record       live kind,         event schema)
  outlier notes)        forecast)              elapsed, waits)
```

Single package: Bun + TypeScript 7. The CLI is the core; skills and the mod call it. Hook entrypoint compiled with `bun build --compile` if startup cost matters.

## 3. Capture

### 3.1 Hooks

Registered by the plugin (`hooks/hooks.json`), all `async: true`, no stdout, exit 0 always, hard timeout. One entrypoint `wallpace hook <event>` reads stdin JSON and appends one line to the event log.

| Event | Stored |
|---|---|
| SessionStart / SessionEnd | session id, cwd hash, source/reason, harness version |
| UserPromptSubmit | prompt_id, ts, origin (human vs handback heuristic), **features** of the prompt (length, matched rule ids), never the text |
| PreToolUse | tool_use_id, prompt_id, agent_id, tool name, **step features** (command category, path categories, matched rule ids) |
| PostToolUse / PostToolUseFailure | tool_use_id, duration_ms, error flag, interrupted |
| SubagentStart / SubagentStop | agent_id, agent_type, ts, transcript path ref |
| Stop | prompt_id, ts, **stated-estimate extraction** from `last_assistant_message` (regex, see §7.2) |
| PreCompact | ts (marks context resets) |

Noisy events (Pre/PostToolUse) can be disabled in config; transcripts can rebuild tool durations offline (spike: 100% match), so hooks are an accelerator, not the only source.

### 3.2 Transcript ingest

`wallpace ingest` reads `~/.claude/projects/**` incrementally (path + size + mtime cursor):
- Backfill on install (~3,500 sessions here) so calibration has data on day one.
- Join at index time: tokens/model/usage per message, sub-agent spans from `subagents/*.jsonl` + `meta.json` (`toolUseId`), `cost-state` session totals, `ai-title`.
- Defensive parsing: known fields only, unknown record types ignored, parser versioned. Format is undocumented and will change.

### 3.3 Privacy

Stored rows never contain prompt text, tool inputs, tool outputs, file contents or raw paths. Paths are reduced to categories (`test`, `docs`, `migration`, `config`, `src`, ...) plus a keyed project hash. Raw text is read only (a) transiently inside hooks to compute features, (b) by the calibration skill from the transcripts on disk, sent only to the model provider the user already uses.

## 4. Storage

Global store `~/.wallpace/` (one person, many projects; project is a dimension, not a silo):

```
~/.wallpace/
  config.yaml              # enabled events, idle gap, project overrides
  events/2026-12-09.jsonl  # append-only, source of truth for live capture
  index.sqlite             # derived; `wallpace index --rebuild` recreates it
  taxonomy.yaml            # versioned kinds of work
  rules.yaml               # versioned classification rules
  baseline.json            # last computed baseline (+ metadata: data window, n, rule version)
  forecasts.jsonl          # recorded estimates (explicit + stated)
  notes/                   # calibration skill write-ups (human-readable)
```

Per-project overrides: `<repo>/.wallpace/rules.yaml` (e.g. this repo's test/deploy commands) merged over global. JSONL for anything appended or hand-edited; SQLite only for the derived index (fast queries, window functions).

## 5. Data model

Units (bottom-up):
- **Step**: one tool call. `tool, category (edit/read/search/test/build/deploy/ci-wait/sleep/browser/ask-user/agent/other), duration, error, agent_id`.
- **Turn**: from a prompt to Stop. `origin (human/handback/system), active_ms, tool_ms by category, model_ms (≈ active − tool), tokens, n_steps, sub-agent spans, labels`.
- **Gap**: time between Stop and the next human prompt = human wait (capped by idle threshold; beyond it = away).
- **Session**: harness session. Aggregates only.
- **Task**: a unit of work spanning 1..n turns (possibly across sessions). The estimate-vs-actual unit. See §6.
- **Estimate**: `task_id?, kind, issued_at, issuer (agent/model/user), source (explicit/stated), value (point or range), unit (agent time / human time / calendar), raw phrase hash`.
- **Label**: `(unit_id, level, kind, rule_id|llm|user, rule_version, confidence)`. Many labels per unit allowed; one is primary.

Time measures per task (all derived):
| Measure | Definition |
|---|---|
| wall | first event → last event, gaps > idle cap clipped |
| agent_active | Σ turn active time (main agent) |
| agent_summed | agent_active + Σ sub-agent spans |
| parallelism | agent_summed ÷ union of agent intervals |
| tool_by_category | Σ step durations per category (tests, builds, deploys, CI, sleep, browser) |
| external_wait | tests + builds + deploys + CI + sleep (configurable set) |
| human_wait | Σ gaps within the task (capped) + ask-user steps |
| tokens | input / output / cache read / cache write, by model |

## 6. Task segmentation (biggest open design question)

Options:
- A. **Explicit**: a task opens when an estimate is recorded (`wallpace estimate --record` / estimate skill) and closes on a done signal or the next task.
- B. **TodoWrite / plan items**: each todo item's in_progress → completed interval is a task (subtasks of a plan).
- C. **Heuristic**: consecutive turns with the same primary kind, broken by idle gap > N min, branch change, or a new human prompt that the classifier marks as a new intent.
- D. **Session = task** (coarse fallback).

Recommendation: **layered**. A when present (it's the only one with a guaranteed estimate), B nested inside A or standalone (subtasks), C to segment everything else, D never as a target. Each task stores `segmentation_source` so baselines can be computed per source and compared. The calibration skill reviews a sample of C-segments and can propose boundary rules.

## 7. Estimates

### 7.1 Explicit (high quality)
The estimate skill/CLI records a forecast before work: kind (via classifier on the task description), predicted P50/P80 from baseline, and the agent's own pre-baseline guess if given (to measure how much the baseline moved it). This opens a task (§6 A).

### 7.2 Stated (automatic, free)
At Stop, regex-extract time phrases from `last_assistant_message` ("~2 hours", "3-5 days", "about 20 minutes", "a week") with the surrounding kind features. Stored as low-confidence estimates tied to the turn; linked to the following task by segmentation. This measures the *unaided* estimation error over time at zero cost, which is the evidence for the problem and the control group for §11.

### 7.3 Delivery to agents
No always-on injection. Agents get the baseline only when:
- the estimate skill triggers (short description, e.g. "Use before giving time or effort estimates"), or
- the user/agent runs `wallpace estimate "<task>"` / reads `wallpace baseline --brief`.
Optional (off by default): a one-line rule in AGENTS.md pointing to the skill. Its token cost is stated in docs.

## 8. Classification

### 8.1 Taxonomy
Hierarchical, versioned, shipped as packs. Default pack `eng`:
```
eng/plan            (design, spec, research-to-plan)
eng/feature/{ui,api,data,infra}
eng/fix/{bug,regression,flaky}
eng/refactor/{structure,perf,types}
eng/test/{write,repair}
eng/review
eng/docs
eng/ops/{deploy,ci,release}
eng/research
eng/chore/{deps,config}
unclassified
```
Baselines fall back up the tree when a node is thin (`eng/refactor/perf` n=3 → `eng/refactor`).

### 8.2 Rule format (declarative, LLM-writable, user-editable)
```yaml
version: 7
rules:
  - id: plan-prompt
    level: turn            # step | turn | task
    kind: eng/plan
    when:
      prompt: { regex: "\\b(plan|design|spec|approach)\\b", flags: i }
      not: { steps: { category: [edit], paths: [src] } }   # evaluated at Stop/index
    weight: 0.7
  - id: perf-refactor
    level: turn
    kind: eng/refactor/perf
    when:
      any:
        - prompt: { regex: "\\b(perf|performance|faster|latency|benchmark)\\b", flags: i }
        - steps: { command: { regex: "\\b(bench|hyperfine)\\b" } }
    weight: 0.8
  - id: ci-watch
    level: step
    kind: eng/ops/ci
    when: { tool: Bash, command: { regex: "^gh (run watch|pr checks)" } }
```
Matchers: prompt regex, tool name, command regex, path globs/categories, step sequences/counts within a turn, git branch prefix, agent_type. Scoring: highest-weight match wins per level; ties and no-match → `unclassified`. Engine is pure and shared between hooks (live: step + prompt-only turn rules) and indexer (authoritative: all levels, re-run on rule change).

Constraints: compiled regexes cached; rule evaluation budget ≤ 2 ms in hooks; rules that fail validation are skipped, never crash a hook.

### 8.3 Versioning
Labels record `rule_version`. Taxonomy changes carry a rename map (`eng/bugfix → eng/fix/bug`) so history survives. `wallpace classify --rebuild` relabels all history.

## 9. Statistics and baseline (deterministic CLI)

- Key: `kind × model × harness` (+ optional project), with hierarchical shrinkage toward parents and pooled residuals (agentpace-style) when n < ~30.
- Metrics per key: P50/P80/P90 of agent_active, wall, external_wait, human_wait, tokens; parallelism distribution.
- Recency: exponential decay (half-life configurable, default ~60 days) plus a model-change boundary (new model → old data down-weighted, flagged).
- Estimate calibration (EBS): per issuer, distribution of actual ÷ estimate; used to (a) report bias of stated estimates, (b) correct explicit agent guesses by sampling ratios.
- Multi-task plans: Monte Carlo over tasks with dependencies and a parallelism cap learned from history.
- Output always includes n, effective n, data window, fallback path, rule version and warnings. Never a bare point estimate.
- `wallpace backtest`: time-split holdout; P80 coverage, pinball loss vs. baselines (global median, rounds×3 min, human-time guess). Run by calibration and CI.

## 10. Skills and mod

### 10.1 `/wallpace:calibrate` (heavy, explicit)
1. `wallpace report --digest` produces compact per-turn/task digests (~100-300 tokens each: kind labels, step category counts, path categories, durations, first prompt line read from the transcript) plus unclassified clusters.
2. LLM reviews the taxonomy against the digests; proposes new/renamed kinds (with rename map).
3. LLM labels a stratified sample (e.g. 100-200 units), writes/edits rules to reproduce those labels.
4. CLI evaluates rules on a held-out labeled slice: coverage, agreement; LLM iterates (bounded rounds).
5. CLI recomputes baseline + backtest. LLM writes `notes/<date>.md`: what changed, outliers explained, data gaps.
6. User approves the diff to `taxonomy.yaml` / `rules.yaml` (shown as a diff) before it is written.
Token budget target: ≤ ~150k tokens per run; uses sampling and digests, never raw transcripts in bulk. Can use a cheaper model for labeling.

### 10.2 `/wallpace:estimate` (light)
Classifies the task (rules first, LLM only to split a plan into tasks), calls `wallpace estimate`, returns P50/P80/P90 with the breakdown (agent active vs external wait vs human wait) and warnings, optionally records the forecast. Target ≤ ~3k tokens added.

### 10.3 `/wallpace:report` (optional)
Human-facing summary: where time goes, estimate bias over time, waits by category.

### 10.4 Mod (optional)
Status line / band reading live state from the event log: current turn kind, elapsed active time, current wait (e.g. "CI 4m"), and if a task has a forecast, elapsed vs P50/P80. UI only, zero tokens.

## 11. Evaluation (does it actually fix estimates?)

- E1 **Measurement validity**: hand-check 20 tasks: derived active/wait/wall vs. what happened.
- E2 **Classification quality**: rule agreement with LLM/user labels on held-out sample ≥ 80% at top level.
- E3 **Forecast calibration**: backtest P80 coverage within 75-85%, beats global-median and rounds baselines on pinball loss.
- E4 **Behavior change** (open item 8): stated-estimate error (§7.2, unaided) vs. estimate-skill forecasts on matched kinds over 2-4 weeks. Success = median |log(actual/estimate)| drops by ≥ 2x.
- E5 **Overhead**: hook p95 ≤ 15 ms; zero tokens outside skills (verify via transcript diff of a session with and without plugin).

## 12. Milestones (session hours at our pace; waits named separately)

| M | Scope | Est. |
|---|---|---|
| M0 | Repo scaffold (Bun/TS7, lint, test), event schema, `wallpace hook`, plugin hooks.json | 1.5-2 h |
| M1 | Transcript ingest + backfill, index, time measures (§5), `wallpace stats` | 2-3 h |
| M2 | Rule engine + default `eng` taxonomy/rules, step/turn classification, segmentation C | 2-3 h |
| M3 | Baseline + shrinkage + backtest, `wallpace estimate` | 2-3 h |
| M4 | Calibrate skill + digest + rule evaluation loop | 2-3 h |
| M5 | Estimate skill, stated-estimate extraction, forecasts, segmentation A/B | 1.5-2 h |
| M6 | Mod (status/band) | 1-2 h |
| M7 | Evaluation E1-E5, docs, publish | 2 h |

Total ≈ 14-20 session hours. Not compressible: real-data collection for E4 (2-4 weeks of normal use), your taxonomy review in M4, a dogfooding pass on another project.

## 13. Risks

- **Transcript format drift** (undocumented). Mitigation: hooks as primary live source, versioned parser, fixture tests from real (scrubbed) samples.
- **Segmentation wrong** → estimates linked to the wrong actuals. Mitigation: layered sources, per-source baselines, calibrate reviews samples.
- **Regex rules brittle / overfit**. Mitigation: held-out evaluation, unclassified bucket, hierarchical fallback.
- **Single-user data is thin per kind × model**. Mitigation: shrinkage, decay, honest warnings; optional later: agentpace-compatible import as a prior.
- **Model churn invalidates history every few months**. Mitigation: model boundary + decay; report staleness.
- **Hook cost at scale** (thousands of tool calls). Mitigation: compiled binary, disable Pre/Post tool hooks, offline rebuild.
- **Agents ignore the baseline** even when given it. That is E4's question; result decides whether a nudge (opt-in rule) is needed.

## 14. Decisions requested

1. Segmentation: layered A > B > C (recommended)?
2. Store: global `~/.wallpace` + per-repo rule overrides (recommended)?
3. Stated-estimate extraction at Stop on by default (recommended; free, local)?
4. Default taxonomy pack `eng` as above, or start smaller (≤ 8 top-level kinds)?
5. Calibrate skill writes rules only after showing a diff (recommended) or auto-apply?
6. Cold start: own backfill only, or optionally seed from agentpace's CC0 dataset?
