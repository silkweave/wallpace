# wallpace

Plugin (Claude Code first, portable to other agent harnesses) that helps agents make evidence-based estimates. Agents log estimate vs. actual (wall time, active time, tokens, parallelism, waiting) per task type. Future estimates are grounded in that history instead of a prompt.

**Status:** design approved (`_docs/plans/design-v1.md`). Implementation starts with pilot phase P1. No code yet.

## Layout

- `docs/` — public-facing documentation only.
- `_docs/` — internal maintenance docs: `NEXT-SESSION.md`, spikes, plans, research notes.
  - `_docs/plans/design-v1.md` — **the approved plan** (v0 kept for history).
  - `_docs/research/` — `prior-art.md`, `capture-spike.md`.
  - `_docs/reviews/` — adversarial reviews of v0 and the response.
- Skill, tools and data store: not started.

## Goals

- Store estimate-vs-actual records in plain files (JSONL) or a simple DB, building evidence over time.
- Break records down by task nature and subtask.
- Cover parallelism (multiple agents, sub-agents) and real waiting time (test suites, deploys, CI, external systems).
- Produce a baseline that agents query before estimating.
- Unobtrusive: zero or near-zero token overhead in normal sessions. Capture out of band (hooks, transcript parsing), no always-on context injection. Token cost only during explicit skill runs (e.g. estimating, reviewing a baseline).

## Decisions

- 2026-12-09: Build our own tool (not contribute to agentpace). See `_docs/research/prior-art.md`.
- Stack: Bun + TypeScript 7.
- Optional Claude Code mod (UI: band / status line / panel) on top of the core.
- Capture transcript-first; silent hooks (no stdout) arrive with the statusLine mod (M2).
- 2026-12-09: design-v1 approved: chunks + explicit receipts as units, `wall_engaged` primary clock, `(kind, size, model)` baselines, auto-close receipts with lazy reconciliation, paired scoring (no RCT), issue-time features only. Pilot P1-P3 ≈ 5-6.5 session hours.

## Conventions

- Instruction file is `AGENTS.md` only. Do not create `CLAUDE.md`.
- Start each session by reading `_docs/NEXT-SESSION.md`; update it at wrapup.
- Estimate work in session hours (see the user's global rules), not engineer days.

## Wrapup Config

- check: skip (no code yet)
- test: skip
- push: no (no remote yet)
- version_bump: no
- publish: no
- docs: docs/ for public docs, _docs/ for internal; this AGENTS.md is the index
- frontend_smoke: n/a
- co_authored_by: no
- changelog: no
