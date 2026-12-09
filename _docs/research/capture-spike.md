# Capture spike (2026-12-09)

Claude Code 2.1.340, Bun 1.4.5. Scripts: `/tmp/wallpace-spike/{profile,analyze,subagents,probe}.ts` (throwaway; move into the repo if we keep them).

## Corpus

`~/.claude/projects`: 219 project dirs, 3,502 transcript JSONL files, 9.8 GB; 1,224 sub-agent transcripts across 479 sessions. Plenty of history for a day-one backfill.

## 1. Transcripts (offline, zero overhead)

Layout: `<project>/<sessionId>.jsonl`, sub-agents in `<project>/<sessionId>/subagents/agent-<id>.jsonl` plus `agent-<id>.meta.json` (`agentType`, `description`, `model`, `toolUseId` linking to the parent's Agent tool_use, `spawnDepth`, `finished`).

Useful fields:
- Every `assistant`/`user` record: `timestamp`, `sessionId`, `uuid`/`parentUuid`, `cwd`, `gitBranch`, `isSidechain`, `agentId`, `version`, `entrypoint`.
- `assistant`: `message.model`, full `message.usage` (input, output, cache read/creation 5m/1h, thinking tokens, server tool use, `speed`), `thinkingDurationMs`, `toolInputStreamMs`, `effort`, `stop_reason`, `requestId`.
- `user`: tool results (`tool_use_id`, `is_error`, `toolUseResult.*`), `promptSource` (`sdk`/`typed`/`system`), `origin.kind` (`human`, `task-notification`, ...), `turnPosition`, `permissionMode`.
- `cost-state` records (≈2 per session): `totalDuration`, `totalAPIDuration`, `totalToolDuration`, `totalCostUSD`, `totalLinesAdded/Removed`, per-model usage. Session-level aggregates for free.
- `attachment.usage` on sub-agent completion: `durationMs`, `toolUses`, `totalTokens`.
- `ai-title`: auto-generated session title (useful for task labeling).

Derived from 300 recent main sessions (aggregate only):
- tool_use → tool_result matched 100% (42,853 calls), so **per-tool durations are recoverable offline**.
- Turn active time (prompt → last assistant message) p50 32 s, p90 10.1 min; human gap between turns p50 97 s, p90 25 min.
- Session wall span p50 2.0 h, p90 22 h. Raw wall span is useless; needs active-chunking (gap rule) as clauc does.
- Top time sinks by tool (summed): AskUserQuestion 141 h (waiting on human), `Bash:test` 14.5 h, `Bash:other` 11.8 h, workerdeck shell 7 h, build/check 3.5 h, sleep 2.4 h, browser waits ~1.7 h, deploy 75 min, CI watch 51 min. A crude regex classifier on the Bash command already separates test / build / deploy / CI / sleep.
- Sub-agent parallelism (summed sub-agent time ÷ union wall time): overall 1.31, p50 1.00, p90 2.36, max 5.21. 1,220 of 1,224 meta files carry `toolUseId`, so linking to the parent is reliable.

Caveats: background `Agent` tool calls return in ~3 s (handback comes later), so sub-agent duration must come from the sub-agent transcript or `attachment.usage`, not the tool_result. Transcript format is undocumented and has many internal record types (`api-request*`, `atis-latch`, ...); parse defensively, only read known fields.

## 2. Hooks (live, silent)

Probe: Bun script appending one JSONL line per event, no stdout, `async: true`, installed in `.claude/settings.local.json`. **Settings changes were picked up live** in the running session.

Cost: whole hook process ~10 ms wall (Bun startup); script work 0.3–2.9 ms. No output reached the conversation.

Events confirmed with payload keys:
| Event | Keys beyond common (`session_id, transcript_path, cwd, prompt_id, permission_mode, effort, hook_event_name`) |
|---|---|
| PreToolUse | `tool_name, tool_input, tool_use_id, agent_id, agent_type` |
| PostToolUse | + `tool_response`, **`duration_ms`** |
| PostToolUseFailure | `error, is_interrupt, duration_ms` |
| SubagentStart | `agent_id, agent_type` |
| SubagentStop | `agent_transcript_path, background_tasks, session_crons, stop_hook_active` |
| UserPromptSubmit | `prompt` (also fires for queued sub-agent handbacks, not only human input) |

- `agent_id`/`agent_type` on tool events tell main vs. sub-agent work apart live.
- `Agent` PostToolUse `tool_response` carries `totalDurationMs, totalTokens, totalToolUseCount, usage, toolStats, resolvedModel` (for foreground agents).
- Parallel tool calls overlap correctly (Bash `sleep 3` and the Agent ran concurrently; timestamps show it).
- Stop (observed after the turn): `prompt_id, stop_hook_active, last_assistant_message, background_tasks, session_crons`. `prompt_id` ties it to the turn's tool events.
- Not yet observed: SessionStart, SessionEnd, PreCompact, Notification. Probe hook removed after the spike.

## Conclusions

1. **Transcripts alone give ~80% of the actuals** (tokens, model, tool durations, sub-agent spans, parallelism, turn/human-wait split) at zero runtime cost. They also allow backfill on install.
2. **Hooks add what transcripts can't:** live state for the mod (current task, elapsed, "waiting on CI"), `duration_ms` measured by the harness, a stable `prompt_id` per turn, and an event at the moment an estimate is stated (PostToolUse on TodoWrite / plan tools). Cost ~10 ms per event, zero tokens if silent.
3. Recommended capture: thin hooks append minimal events (ids, timestamps, tool name, command category; never prompt or code content) to a local log; a CLI/indexer joins them with transcripts lazily (at estimate time or on SessionEnd). Hooks must stay fast and never print; keep the noisy events (Pre/PostToolUse) optional if 10 ms × tool calls matters.
4. Waiting classification works at the Bash-command level (regex v0); extend with user-configurable patterns (project test/deploy commands) and MCP tool names (browser waits, shell tools).
5. Privacy: never persist `prompt`, `tool_input` content, or `tool_response` bodies; store categories and hashes only.

## Open questions

- Stop/SessionEnd payloads (turn and session close) — verify next session.
- Hook cost on long sessions (thousands of tool calls): ~10 ms each, async — measure impact, consider a compiled single binary (`bun build --compile`) or a long-lived daemon.
- Codex / other harness equivalents (for portability).
