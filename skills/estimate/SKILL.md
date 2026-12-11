---
name: estimate
description: Estimate how long a task will take, grounded in your own past sessions. Also use when starting, continuing or finishing a task that has a wallpace receipt (r-…), e.g. the go for a planned task or resuming a paused one.
---

# Estimate a task with wallpace

Use this before you give the user a time estimate for a piece of work. The estimate is in **task time**: how long the work itself takes in the session (agent work plus waits on tests, builds, CI or deploys). Time spent waiting on the user (reading, approving, answering questions, replying between turns) is not part of it, and neither are breaks. The user's involvement is predicted separately as a number of prompts. Never answer in engineer-days.

## 1. Lock your inputs before you see any history

Decide these four things first and do not revise them after step 2:

- **scope**: one line, at most 120 characters, naming the task ("Add auth middleware to the API"). No secrets, paths or customer names.
- **guess**: your unaided guess in minutes of task time.
- **size**: `S` (one or two files, quick change), `M` (multi-file feature or debugging), `L` (cross-cutting or multi-step).
- **prompts**: how many messages from the user you expect until the task is done, counting the one that started it (1 if you expect to finish without further input; 0 if another agent handed you the task).

Optionally pick the **kind** yourself (`feature`, `bugfix`, `refactor`, `test`, `docs`, `ops`, `research`, `chore`); otherwise it is classified from the scope.

## 2. Get the baseline

```bash
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" estimate --scope "<scope>" --guess <minutes> --size <S|M|L> --prompts <n> [--kind <kind>] [--start]
```

**`--start` or not:** if the user has already asked you to do the work, add `--start` and run it right when the task starts, before exploring: measurement starts at the user's message that started the task (work since then counts), but only within the current stretch of work. Without `--start` the receipt is **planned**: no clock runs until the go (see below). Use that when the user asked for an estimate or a plan first. The first run reads all transcripts (about 30 s); later runs take about a second. The output names a receipt id, the baseline's P50/P80 from similar past work, your track record, and the measured waits in this project (tests, builds, deploys) when there are some.

If the output starts with **pending receipts**, ask the user about each one in a single question (done / merge next / paused / abandoned), then record each answer:

```bash
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" close <receipt> done|merge|paused|abandoned
```

**Preparing tasks before the user says go** (estimates and hand-offs first, work only after approval): leave out `--start`. A planned receipt records your guess, the baseline and the forecast (step 3), and you can declare its sub-tasks (step 5), but no clock runs. When the user gives the go, before any work:

```bash
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" start <receipt>
```

The window starts at the user's go message. A planned task that is dropped: `close <receipt> abandoned`.

## 3. Issue the forecast

**The forecast is the baseline, not a compromise with your guess.** Agents' unaided guesses run several times too high; the output shows your own track record. Your guess is already recorded as such, so don't fold it into the forecast: a number between your guess and the baseline is the most common way estimates go wrong.

The forecast is computed, not typed, and it is issued **once**. For a team task (parts handed to other agents), skip to step 5 and issue it with `--path` once the parts are declared. Otherwise pick one:

```bash
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" final <receipt>                    # baseline P50 as is (the default)
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" final <receipt> --p80              # a named risk makes the slow case likely
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" final <receipt> --adjust build:+12 # a wait known to take minutes
```

Adjust only for waits known to take minutes: builds, CI runs, deploys, external systems (`final --codes`). Size the minutes from the measured waits the estimate printed, or from a known duration ("two native builds of about 6 minutes" → `build:+12`). A test run of seconds or a quick browser check is not a wait. Each code is scored against the actual time.

The command prints the sentence to give the user. Use it as is: it states the typical time, the planning bound (P80: plan for up to this, not a worst case), and your unaided guess next to how far your guesses have been off, so the user sees your gut and the evidence side by side.

If the plan changes mid-task (the user adds scope), you may record a new plan with `final <receipt> --replan ...` for reference; the issued forecast stays the one that is scored. If the task became a different task, close this receipt `abandoned` and estimate the new one.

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
- the window starts or ends at the wrong time (e.g. you opened the receipt or resumed after the work had started): `bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" amend <receipt> --from <HH:MM>` and/or `--to <HH:MM>`; the time is measured again over the new window (a parent receipt is re-measured with it);
- the receipt was created by mistake (wrong task, duplicate, a test run): `bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" delete <receipt>` removes it and its sub-tasks from everything;
- the receipt doesn't measure the estimated task at all: `bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" exclude <receipt> --reason scope-changed|mismeasured|test|duplicate`.

`receipts --history <receipt>` shows every event of a receipt, corrections included.

## 5. Hand parts of the task to other agents (optional)

A session holds one running receipt at a time: two receipts running at once in the same session share its time and can't be measured apart. To run several tasks as a team at once, open **one** receipt for the batch and declare each task as a sub-task (`--after` where one waits for another); prepared ahead of a go, that is one planned `estimate` and one `start`.

For a team task, your receipt's forecast is the **elapsed time until the whole task is done** (your own parts plus waiting on the longest chain of hand-offs), not the sum of everyone's work. So hold the forecast (step 3) until the parts are declared, your own part included, then issue it from the planned critical path:

```bash
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" final <receipt> --path [--adjust <code>:+<min>]
```

It schedules the sub-tasks' estimates (`--after` chains, `--serial` stretches one at a time); the planning bound is the same path over their P80s. `--adjust` only for a multi-minute wait outside the sub-tasks (e.g. a deploy after all parts).

When you give part of the task to an agent in **another session** (a teammate agent, another CLI, another machine), declare it as a sub-task first. Its estimate is computed the same way: the baseline for that kind of part, `--p80` or `--adjust` only as above; your `--guess` is recorded separately. If the part can only start after another part finishes, add `--after <subtask>`. If the end of the part needs something only one agent can use at a time (a shared verify or test run on one tree, a deploy lock), add `--serial <minutes>` for that last stretch: the planned critical path then queues those stretches one after another instead of counting them in parallel. Give your own part's final check `--serial` too when it uses the same resource:

```bash
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" subtask <receipt> --scope "<one line>" --guess <minutes> [--after <subtask>] [--serial <minutes>]
```

Put the line it prints into your hand-off message, so the other agent claims the sub-task when it starts and closes it when it finishes. Its window starts at your hand-off message. While sub-tasks are open, your receipt keeps running through your waits for them; you don't need to `merge`. Close your own receipt after the sub-tasks are closed (`close` refuses while one is open).

**Your own part of a team task:** declare it as a sub-task too, then claim it in this session yourself (`claim <subtask>`) when you start on it, and close it as soon as that part is done: its window ends at the close. It is measured inside your receipt and counted once; the rest of your time shows as coordination. One own part at a time; a part that waits for another still takes `--after`, so the critical path includes it.

Don't declare sub-tasks for sub-agents you start inside this session: their work is already measured in your receipt.
