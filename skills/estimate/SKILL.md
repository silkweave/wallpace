---
name: estimate
description: Estimate how long a task will take, grounded in your own past sessions.
---

# Estimate a task with wallpace

Use this before you give the user a time estimate for a piece of work. The estimate is in **engaged wall time**: the time the work keeps a session busy (agent work, waits on tests or CI, and the user's replies), idle breaks excluded. Never answer in engineer-days.

## 1. Lock your inputs before you see any history

Decide these four things first and do not revise them after step 2:

- **scope**: one line, at most 120 characters, naming the task ("Add auth middleware to the API"). No secrets, paths or customer names.
- **guess**: your unaided guess in minutes of engaged time.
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

Combine your guess with the baseline. The baseline describes typical past chunks of this kind; lean on it unless you know this task is unusual, and say why if you depart from it. Tell the user a P50 and a P80 ("about 20 minutes, 45 at worst"), in minutes or hours of session time.

Then record the number you told the user (your P50, in minutes):

```bash
bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" final <receipt> <minutes>
```

Nothing else is needed: the actual time is measured from the transcript, and the receipt closes when the user answers it at the next estimate.
