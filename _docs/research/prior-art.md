# Prior art (researched 2026-12-09)

Sources: three Sonnet research passes (skills/GitHub, community, literature) plus direct reads of the agentpace and claude-eta READMEs. Star counts as of 2026-12-09. Items marked (snippet) were not read in full.

## Bottom line

The space is **not empty**. Since 2026-02 at least six small open-source projects attack "agents estimate in human weeks". One of them, **agentpace**, already does most of wallpace's core (measured agent-run durations, P50/P80/P90, Monte Carlo over a plan, backtests, Claude Code plugin). None is large (max 96 stars), none splits out external waiting (CI/tests/deploys), and the hook-based one (claude-eta) injects context on every prompt, the opposite of our unobtrusive goal.

## Direct competitors (estimate calibrated on measured history)

| Project | Stars | Base / capture | Output | Overhead | Notes |
|---|---|---|---|---|---|
| [agentpace](https://github.com/mohamedzhioua/agentpace) | 7 (created 2026-11-06, active) | Transcript ingest of Claude Code **subagent runs only** + Codex turns; opt-in hook | P50/P80/P90 per task, Monte Carlo over plan DAG, learned parallelism, critical path | Low: explicit skills + CLI; one auto-trigger skill | Python stdlib CLI, CC0 seed dataset (5,028 runs, one person), privacy-strict schema, published backtest (P80 ≈ 81%), records forecasts and scores them. Main conversation not measured; human part explicitly "not measured". Strongest prior art by far. |
| [claude-eta](https://github.com/MMMProd-Org/claude-eta) | 5 (pushed 2026-08) | Hooks: classify prompt, timer, count tools; per-project velocity | P50/P80 ETAs auto-shown after 10 tasks of a type | **High**: injects velocity stats into every prompt; ETAs prefixed to responses; loop detector intervenes | Walk-forward eval (P80 76.8%, MdAPE 79%). Also "bullshit detector" that corrects human-time estimates inline. |
| [agent-estimate](https://github.com/kiloloop/agent-estimate) | 9 | PERT tiers in minutes, METR-based, wave planning | O/M/P + sigma, token cost | Explicit | Binds forecasts to receipts so late forecasts can't score. pip + GitHub Action. |
| [mythical-agent-month](https://github.com/MedAdemBHA/mythical-agent-month) | 29 (2026-11-03) | Size tables + PERT from one unpublished 398-run build | Likely / range / plan, critical path | Explicit skill | |
| [claude-code-time-estimator](https://github.com/arte-ermel/claude-code-time-estimator) | 4 | Manual: user tells it actuals; JSONL log | low/best/high, correction ratios (90d weighted 2x) | Long keyword-heavy skill description (always listed); tells agent to offer estimates unprompted | Priors are human-scale. |
| [CostGuard](https://github.com/adommeti/CostGuard) | 0 | Hooks + Haiku call per prompt to classify | Predicted vs actual **dollar cost**, learned per kind/size/model | **High**: extra model call per prompt | Only automatic estimate-vs-actual loop, but for cost, not time. |

## Prompt-only estimators (no data loop)

- [agent-estimation](https://github.com/ZhangHanDong/agent-estimation) (96 stars, most popular): estimate in tool-call **rounds** (~2-4 min), modules, projects; convert to wall clock at the end. agentpace's backtest: "fixed 3 min per round" baseline is decent, beaten by measured data.
- [web-dev-estimation](https://github.com/ecappa/web-dev-estimation) (5): decomposition into 5-120 agent-minute subtasks, static agent-vs-human multipliers; Agent Skills format, progressive disclosure.
- [at-what-cost](https://github.com/xSubahx/at-what-cost) (0): pre-task gate estimating tokens/cost/time.

## Building blocks (measure actuals, no estimates)

- [ccusage](https://github.com/ccusage/ccusage) (19.8k): de facto transcript JSONL parser for tokens/cost. [splitrail](https://github.com/Piebald-AI/splitrail) (235): same, multi-harness (Codex, Cline, Copilot...). Model for per-harness adapters.
- [cctime](https://github.com/dioptx/cctime) (22): offline transcript parsing; splits thinking / tool execution / subagents / waiting-on-user; per-tool p50/p95. Best model for active vs waiting split. Zero overhead.
- [clauc](https://github.com/c3d-gg/clauc) (1): async hooks (no stdout) → SQLite beats; elapsed vs active via 30-min gap rule; `import` backfills from old transcripts. Best low-overhead capture design.
- [claude-code-wakatime](https://github.com/wakatime/claude-code-wakatime) (102): hook heartbeats, cloud.
- [disler/claude-code-hooks-multi-agent-observability](https://github.com/disler/claude-code-hooks-multi-agent-observability) (1.6k), [Claude-Code-Agent-Monitor](https://github.com/hoangsonww/Claude-Code-Agent-Monitor) (1.2k): live dashboards for sessions/subagents/parallelism. No estimates.
- Claude Code OpenTelemetry export: `claude_code.active_time.total`, token and cost metrics, events via logs (snippet).
- Langfuse / Helicone / AgentOps: per-trace latency/tokens/cost; none compare against a prior estimate.

## Evidence on the problem

- **Garikaparthi, "Can LLMs Perceive Time?"** (ICLR 2026 workshop, [arXiv 2604.00010](https://arxiv.org/abs/2604.00010)): pre-task estimates overshoot 4-7x; 5-10x in multi-step agentic settings. Cause: models know human durations, have no grounding in their own speed.
- **LessWrong, "Your agents are not time-aware"** ([link](https://www.lesswrong.com/posts/eAbuPXbjakop5rSJx/your-agents-are-not-time-aware), 2026-08): 235 tasks. Fable ~3x over, GPT-5.6 ~7-10x, Opus 4.8 calibration ratio 1.16x. With clock/timestamps, retrospective estimates nearly always right; stripping timestamps doubles error. Transcript length correlates with runtime r=0.91. "Human expert" estimates 3-4x the agent's self-estimate.
- **AgentTime** ([arXiv 2610.09944](https://arxiv.org/abs/2610.09944), Ofengenden & Andriushchenko): title/authors only; not read.
- **METR**: time horizon doubles every ~7 months (Nov 2026 update suggests ~3.6 months, snippet); horizons are in human time, not agent time. 2025 RCT: devs 19% slower with AI while believing 20% faster, so measure, don't ask.
- **claude-code GitHub issues** #7419, #8952, #16046, #55576, #106379, #107727, #112335/6: overestimates (weeks for 30-min tasks), estimates causing agents to bail out of work, padded check-in intervals; some underestimates for waits. #20270: banning estimates made Claude refuse small changes. No Anthropic responses.
- Blogs: [Monperrus](https://www.monperrus.net/martin/coding-agents-sense-of-time) ("anthropocentric time bias"; lists workarounds), [TDS/Kjosbakken](https://towardsdatascience.com/why-claude-code-time-estimates-are-poor/), [agentpatterns.ai](https://agentpatterns.ai/human/agent-time-estimates-not-schedules/) (estimates rank effort r≈0.4, don't schedule; few-shot local examples help a bit).
- Reddit / HN: essentially nothing substantive found via search (one empty Ask HN). Reddit was not fetched directly.

## Method prior art

- Reference-class forecasting (Kahneman/Lovallo, Flyvbjerg): outside view, distribution of similar past cases.
- **Evidence-based scheduling** (Spolsky/FogBugz, 2007): per-estimator velocity history (estimate/actual), Monte Carlo by sampling ratios, confidence curve, drop old data, wide fake history for newcomers. Maps directly onto agents (per model/harness/task type).

## Gaps no one fills (wallpace's possible niche)

1. **Zero-overhead capture of main-conversation work.** agentpace only measures subagent runs; claude-eta covers the main conversation but injects context every prompt.
2. **External waiting split** (CI, test suites, deploys, builds) vs agent active vs human wait. cctime splits user wait only; agentpace leaves the human part out.
3. **Parallel wall time vs summed agent time** tied to an estimate (agentpace has learned throughput; nobody else).
4. **Automatic estimate capture**: catch the estimate the agent states (in plans, TodoWrite, text) and link it to the measured actual without the user logging anything. agentpace/agent-estimate need an explicit record step.
5. **Cross-harness** is early everywhere (agentpace: Codex verified, Gemini/OpenCode/Cline experimental).

## Design ideas worth taking

- Ranges (P50/P80/P90) with n, reference class and data age; warn on thin cells; hierarchical shrinkage to broader cells (agentpace).
- Per-model baselines; decay/window history (models change every few months).
- Async silent hooks + transcript backfill on install (clauc); offline parsing where possible (cctime, ccusage).
- Short skill description to keep always-loaded footprint tiny; heavy logic in a CLI.
- Record forecasts before work; score only forecasts issued before work started (agent-estimate receipts).
- Don't ban estimates; change what grounds them (#20270).
- Tool-call rounds / transcript length as a cheap secondary predictor.
- Strict privacy schema: no prompts/code/paths in shareable rows (agentpace).
