# wallpace

Plugin (Claude Code first, portable to other agent harnesses) that helps agents make evidence-based estimates. Agents log estimate vs. actual (wall time, active time, tokens, parallelism, waiting) per task type. Future estimates are grounded in that history instead of a prompt.

**Status:** research and discussion. No implementation yet.

## Layout

- `docs/` — public-facing documentation only.
- `_docs/` — internal maintenance docs: `NEXT-SESSION.md`, spikes, plans, research notes.
- Skill, tools and data store: not started.

## Goals

- Store estimate-vs-actual records in plain files (JSONL) or a simple DB, building evidence over time.
- Break records down by task nature and subtask.
- Cover parallelism (multiple agents, sub-agents) and real waiting time (test suites, deploys, CI, external systems).
- Produce a baseline that agents query before estimating.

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
