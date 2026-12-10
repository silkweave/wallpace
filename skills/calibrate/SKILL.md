---
name: calibrate
description: Review wallpace receipts and tune its task-kind rules against your history.
---

# Calibrate wallpace

Run when the user asks to calibrate or review wallpace. CLI: `bun "${CLAUDE_SKILL_DIR}/../../src/cli.ts" <command>` (written `wallpace <command>` below).

## 0. Reconcile receipts

Run `wallpace receipts`. For every receipt marked `[d]one / [m]erge next / [p]aused / [a]bandoned`, ask the user (one question, all receipts) and record each answer with `wallpace close <receipt> done|merge|paused|abandoned`. If the output ends with **Check these**, look at each flagged receipt (`wallpace receipts --history <receipt>`), propose the printed correction to the user (`amend --from/--to`, `reopen`, or `exclude --reason ...`) and apply it only after they agree. Then show `wallpace score`: each estimate (unaided guess, issued forecast, calibrated guess) against the baseline P50 on the receipts that have both, with bias (too high or too low) and how often the P50 was closer. With few receipts it is a direction, not a result: say how many receipts it rests on.

## 1. Digest (only if the user asks to tune the rules)

Run `wallpace digest` (this project; add `--all` only if the user asks for all projects). It shows how the current rules label prompts and a sample of unclassified ones. Prompt samples are shown to you only for this task: do not copy them into files, commits or messages.

## 2. Draft rules

Run `wallpace rules show` for the current rules file. Copy it to `~/.wallpace/rules.candidate.yaml` and edit the copy:

- Add or adjust rules (`id`, `kind` and/or `size`, `any` patterns, optional `none`, `weight`) so recurring kinds of work are recognized. Patterns are case-insensitive JS regular expressions over the first 500 characters; no nested quantifiers, backreferences or lookbehind.
- Prefer few, general rules. Don't encode project names, people or secrets in patterns.
- Keep existing rule ids stable; a rename relabels history anyway.

## 3. Diff

Run `wallpace rules diff ~/.wallpace/rules.candidate.yaml` (about 30 s). It reports unclassified coverage, label changes (counts) and the backtest score of the baseline key (lower is better). Fewer unclassified chunks is not a goal by itself: keep a change only if the score holds or improves. Show the user the diff and your rule changes.

## 4. Apply (only after the user approves)

Run `wallpace rules apply ~/.wallpace/rules.candidate.yaml`. It installs the rules as `~/.wallpace/rules.yaml` (keeping a backup), rebuilds the index and writes `baseline.json`.
