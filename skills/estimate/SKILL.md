---
name: estimate
description: Estimate how long a task will take, grounded in your own past sessions.
---

# Estimate a task with wallpace

Use this before you give the user a time estimate for a piece of work. The estimate is in **task time**: how long the work itself takes in the session (agent work plus waits on tests, builds, CI or deploys). Time spent waiting on the user (reading, approving, answering questions, replying between turns) is not part of it, and neither are breaks. The user's involvement is predicted separately as a number of prompts. Never answer in engineer-days.

## 1. Lock your inputs before you see any history

Decide these four things first and do not revise them after step 2:

- **scope**: one line, at most 120 characters, naming the task ("Add auth middleware to the API"). No secrets, paths or customer names.
- **guess**: your unaided guess in minutes of task time.
- **size**: `S` (one or two files, quick change), `M` (multi-file feature or debugging), `L` (cross-cutting or multi-step).
- **prompts**: how many messages from the user you expect until the task is done (1 if you expect to finish without further input).

Optionally pick the **kind** yourself (`feature`, `bugfix`, `refactor`, `test`, `docs`, `ops`, `research`, `chore`); otherwise it is classified from the scope.

## 2. Get the baseline

```bash
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" estimate --scope "<scope>" --guess <minutes> --size <S|M|L> --prompts <n> [--kind <kind>]
```

The first run reads all transcripts (about 30 s); later runs take about a second. The output names a receipt id and the baseline's P50/P80 from similar past work, with the history it is based on and any warnings.

If the output starts with **pending receipts**, ask the user about each one in a single question (done / merge next / paused / abandoned), then record each answer:

```bash
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" close <receipt> done|merge|paused|abandoned
```

## 3. Give the estimate and record it

**The estimate is the baseline, not a compromise with your guess.** Agents' unaided guesses run several times too high; the output shows your own track record. Your guess is already recorded as such, so don't fold it into the estimate: a number between your guess and the baseline is the most common way estimates go wrong.

The final is computed, not typed. Pick one:

```bash
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" final <receipt>                                 # baseline P50 as is (the default)
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" final <receipt> --p80                           # a named risk makes the slow case likely
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" final <receipt> --adjust build:+20 --adjust known-fix:-5
```

Adjust only for a concrete, checkable fact about this task, with a fixed code and the minutes it adds or removes (`final --codes` lists them: waits on builds, CI, deploys, long test runs, external systems, browser passes, migrations, several separate parts; or less time for a one-line change, an already identified fix, mechanical edits, work partly done). Size the minutes from the fact ("two native builds of about 10 minutes" → `build:+20`), not from how big the task feels. Each code is scored against the actual time.

The command prints the sentence to give the user. Use it as is: it states the estimate, the worst case, and your unaided guess next to how far your guesses have been off, so the user sees your gut and the evidence side by side.

The actual time is measured from the transcript; you don't track it.

## 4. Close the receipt when the task is done

As soon as the task is finished, close the receipt yourself:

```bash
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" close <receipt> done
```

Closing right away freezes the exact window, so the measured time is the cleanest it can be. Close once the user has accepted the work (they approved it, confirmed it works, or asked you to commit) if they work that way; if they leave it to you, close when the work is complete and checked. Use `abandoned` if the task is dropped. If it stops unfinished and will continue later (another day, another session), close it `paused` and note the receipt id wherever the next session will find it (handoff notes, task list).

**Continuing a paused task:** don't estimate it again. Run `bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" resume <receipt>` in the session that continues the work; the time from both sessions adds up in one receipt. Resume before you start the work; if you already started in this session, add `--from-start` to count from the start of the session's current stretch of work. `receipts` lists recently paused receipts with their ids. A paused task that turned into something different gets a new estimate instead.

If the work continued in a later chunk (after a break of more than 15 minutes that no open sub-task covered), run `close <receipt> merge` once per later chunk before `done`. Receipts left open are asked about at the next estimate.

**Fixing a receipt you recorded wrong** (corrections are logged, nothing is rewritten; estimates can't be changed, only the window and status):

- closed too early, or with the wrong status: `bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" reopen <receipt>`, then close it again;
- the window starts or ends at the wrong time (e.g. you resumed after the work was already done): `bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" amend <receipt> --from <HH:MM>` and/or `--to <HH:MM>`; the time is measured again over the new window;
- the receipt doesn't measure the estimated task at all: `bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" exclude <receipt> --reason scope-changed|mismeasured|test|duplicate`.

`receipts --history <receipt>` shows every event of a receipt, corrections included.

## 5. Hand parts of the task to other agents (optional)

When you give part of this task to an agent in **another session** (a teammate agent, another CLI, another machine), declare it as a sub-task first, with your own estimate for that part:

```bash
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" subtask <receipt> --scope "<one line>" --guess <minutes>
```

Put the line it prints into your hand-off message, so the other agent claims the sub-task when it starts and closes it when it finishes. While sub-tasks are open, your receipt keeps running through your waits for them; you don't need to `merge`. Close your own receipt after the sub-tasks are closed.

Don't declare sub-tasks for sub-agents you start inside this session: their work is already measured in your receipt.
