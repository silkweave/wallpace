---
name: subtask
description: Track a wallpace sub-task someone handed to you. Use when a hand-off message names a wallpace sub-task id (r-…).
---

# Track a wallpace sub-task

Another agent split a task and handed part of it to you, with a sub-task id. Tracking it measures how long your part takes in this session; it costs two commands.

1. **Before you start the work**, claim it for this session:

   ```bash
   bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" claim <subtask-id>
   ```

   It prints the estimate from the hand-off. Your part is measured from the hand-off message, so claim right away, but a short delay loses nothing. You don't need to estimate anything yourself.

2. **When your part is finished** (and checked, or accepted if the hand-off asks for review), close it:

   ```bash
   bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" close <subtask-id> done
   ```

   Close it as soon as the part is done, before reporting back: messages after the close aren't part of it. Use `abandoned` if the part is dropped. If you stop unfinished and continue later, close it `paused` and run `resume <subtask-id>` in the session that picks it up (add `--from-start` if you already started there). If you took a break of more than 15 minutes in the middle, run `close <subtask-id> merge` once per break before `done`.

If `claim` says this session already holds the parent receipt, the work is measured there: skip both steps. If it says the parent is planned, not started, ask the lead to run `start` first.
