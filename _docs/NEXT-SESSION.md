# Next session

## State (2026-12-10, 0.4.6: npm package + plugin, one version)
- P1-P3 committed, plus resume, corrections, computed finals, and the review fixes (`_docs/reviews/2026-12-10-response.md`). Plan: `_docs/plans/design-v1.md`.
- Toolchain: Bun 1.4.5 + TypeScript 7.0.2. `bun run check` + `bun test` (104 tests). No lint/format yet.
- Real store `~/.wallpace` (index rebuilt with `origins.yaml` peer patterns on 2026-12-10). Indexes all of `~/.claude/projects` (the WorkerDeck default profile).
- **Plugin is a copy, not read in place:** `~/.claude/plugins/cache/wallpace/wallpace/<version>/`; skills run that copy's `src/cli.ts`. After skill or CLI changes: bump `.claude-plugin/plugin.json`, `claude plugin marketplace update wallpace && claude plugin update wallpace@wallpace`, then new sessions or `/reload-plugins`. `wallpace` on PATH (`bun link`) runs the repo itself: develop risky changes in a worktree while agents are collecting.

## Receipts review (2026-12-11, 50 receipts, 47 done)
- Tasks (n 22): guess ×8.0 (8× high), P50 ×2.4 (1.5× high), final ×2.5 (2.2× high), calibrated guess ×1.9 with no bias (n 14, best on tasks; on sub-tasks it is 1.7× low vs P50 ×1.4). Sub-task finals ×1.4, bias ~0. Team critical path ×1.4 vs solo P50 ×2.3. P80 coverage ~90% (a bit wide). Moving off the baseline worse in 5 of 7.
- **Gut guesses were never below the actual: 0 of 40** done receipts with a guess. Lowballs come only from the baseline.
- **To fix (rules):** "commit" in a scope labels the part `chore` (P50 2.3m) even with `box verify --full` or real work in it: 3 of 3 such parts ran 6m/12m/9m vs 2m (`r-mxh4loil`, `r-mxh9e7h6`, `r-mxi896n1`). Tweak via `rules diff` first. Offered to Toby, not done.
- Sub-task estimates barely discriminate (nearly all ~9m, actuals 1-23m): the key falls back to kind + opener.
- Watch: Chromium 160 merge `r-mxi9sumf` (paused, forecast 8h14 = P50 14m + `build` +8h): first large adjustment code; on resume check background build waits land in task time, not lost as idle gaps.
- Open flags: `r-mxh2obt7`, `r-mxh6sflo` "closed within 2 min of resuming" need `amend --from` (start times unknown).
- X reply (to a question on lowballs) drafted: wallpace corrects both ways because the number comes from measured durations, not the guess; the low direction is untested in practice.

## Launch (2026-12-10)
- Repo public; npm `wallpace@0.4.6` live (published as tstrebitzer via keybridge; `npx wallpace doctor` verified from the registry). Trusted publishing not set up (offered).
- Brand: dial app icon (direction A) in `docs/logo/` (rejected v1 + the directions contact sheet in `_docs/marketing/`); README banner `docs/banner.svg` with the lockup. Build scripts in /tmp (not kept).
- Promo video v2 by WP-Mythos (peer session, Mythos model): `_docs/marketing/video/` (v1 in `video/v1/`). Source now kept in `_docs/marketing/video/src/` (rebuild notes in its `HANDOFF.md`): cuts `wide`, `square`, and since 2026-12-11 `tall` (1080x1920 portrait, `wallpace-promo-portrait.mp4`, also on the Desktop kit).
- X post plan (2026-12-11 research): one short post + the portrait video (no link in it), details and the GitHub link in a reply; burn in captions, X autoplays muted. Voice-over done 2026-12-11: `_docs/marketing/video/wallpace-promo-portrait-vo.mp4` (voice "Liam" `VCgLBmBjldJmfphyB8sZ`, eleven_v4, v2: no cut artifacts, line 5/6 fixed to the agent's guess corrected with evidence; script, takes and rebuild steps in `video/src/voiceover.md` + `src/vo/`). X kit on the Desktop (`Wallpace-Social/x`: `x-post.md` = one post + link reply + optional build-story reply, the VO video, `.srt` captions, a 14 s thumbnail; the old 7-post thread renamed `x-thread-7-posts-old.md`); copy of the post + srt in `_docs/marketing/x/`. **Posted 2026-12-11** as a chain (post with video → link reply → build-story reply): https://x.com/tstrebitzer/status/2131191694465044973 The ElevenLabs MCP sign-in can expire: re-auth via `/mcp`.
- Reddit post (r/ClaudeAI, "I'm finally getting accurate estimates with Claude"): the first post (https://www.reddit.com/r/ClaudeAI/comments/1yhdmjg/) was rejected 2026-12-10 16:05 SGT by the modbot, Showcase criterion (b): it didn't say how Claude was used to build the tool. Reposted after 17:05 with a "How I built it with Claude Code" section and "100% free" (new URL not recorded). `npx wallpace` without Bun prints install steps and exits 1 (verified, no fix needed). Kit on Toby's Desktop (Wallpace-Reddit), copy in `_docs/marketing/reddit/`.
- Marketing assets live in `_docs/marketing/` (git-ignored, local only); only the README banner and `docs/logo/` are tracked.
- Prior art: github.com/MedAdemBHA/mythical-agent-month (skill + PERT calculator, defaults from one 106-task run, multi-harness, manual calibration, no scoring loop). Ideas worth borrowing: risk class as a feature (high-risk 2.7×), usage-limit forecast, with-vs-without demo, `claude plugin eval` cases, installing skills into other harnesses.

## Repo + npm package (2026-12-10, 0.4.6)
- GitHub `silkweave/wallpace` (private), tag `v0.4.6`. Wrapup now pushes; version bump aligned (`package.json` = `.claude-plugin/plugin.json`).
- `npx wallpace` = `setup` (Node launcher `bin/wallpace.mjs` checks for Bun, runs `src/cli.ts`). `setup [--yes]` / `doctor`: Bun ≥ 1.3, transcripts, `claude` CLI, marketplace (checkout folder, else GitHub `silkweave/wallpace`), plugin install/update, first baseline. README + MIT LICENSE.
- `.claude/gatekeeper.json` allows shipping `src/` etc. in the tarball (no build step).
- npm publish waits for Toby's go (`wallpace@0.0.0` placeholder on npm). While the repo is private, setup's GitHub marketplace only works for people with repo access; the npm tarball exposes the source either way.
- Not tested: a machine without the marketplace (the add + install path), and `npx` from the published tarball.

## Serial slots + path finals (2026-12-10, built, 0.4.5)
- `subtask --serial <min>`: the last minutes of a part's estimate need a shared one-at-a-time resource (Box's `box verify` on the shared tree). `criticalPath` now schedules: parts start at their `after`'s finish, serial slots queue FIFO by ready time.
- `final <team receipt> --path [--adjust]`: forecast = planned critical path; bound = the path over the parts' P80s; basis `path`, excluded from "moved off the baseline". Skill: team leads declare parts (own part included) before the forecast. Evidence so far: trial 2 path 15m vs 12.5m actual (1.2×), solo P50 18m (1.4×).
- `suspicious` was already tuned (work-before-window ≥ 2 min replaced "< 1 min" in the review fixes).
- Tell Box: `/reload-plugins`, then `--serial` for verify slots and `final --path` on the master.

## peerWait (2026-12-10, built, 0.4.4)
- Gaps ending in a peer prompt (structured `origin` peer/coordinator or an `origins.yaml` match) that no sub-task window covers are `peerWait`: excluded from task time like human time; `wall_engaged` keeps them. Delegated > human > peer when spans overlap. Chunks column `peer_wait`, SCHEMA_VERSION 5; `Actual.peerWait` (absent on older closed receipts: they keep their frozen actuals); all task-time maths goes through `clockValue`.
- Effect on 5,910 chunks: 1,960 have peer wait, 14,069 min (17% of the old task time). Pooled P50 13m → 10m, P80 32m → 27m. Backtest kind+opener+model med|log| 0.77 → 0.74, pin50 0.447 → 0.440, bias −0.08 → −0.17 (history over-predicts more: recency weighting more likely needed).
- Box run re-audited: BOX-UX's idle stretch after its part is now 15.6m peer, 0.8m task (was 9.2m task).
- Real index rebuilt at v5. Sessions still on plugin 0.4.3 rebuild it at v4 on their next call (and 0.4.4 back): harmless (~30 s, receipts untouched), gone once agents reload. Tell Box to `/reload-plugins`.

## Approvals applied (2026-12-10, Toby approved all "needs Toby" items)
- **0.4.3:** `estimate` is planned by default; `--start` = the user already asked for the work (window from the prompt that started it); `--plan` still accepted, `--plan --start` refused. Skill step 2 updated. Box told (AGENTS.md updated on their side, uses `--start` for solo tasks).
- Box told about 0.4.2 own parts (claim/close in the lead session, one at a time; `--after` for serial verify slots); Box's AGENTS.md updated.
- WorkerDeck `origin`: only `{kind:'human'}` is possible (master 231917c5, ships in WorkerDeck 5.0, verified live in the transcript). The CLI drops host-sent `peer`/`coordinator` origins unless the frame claims to come from the desktop app, and WorkerDeck won't spoof that. So **keep `origins.yaml`** (the peer-wrapper pattern). After 5.0: verify a real transcript has `origin.kind: human` on typed prompts. Then consider: in a session where any prompt has an explicit human origin, an absent origin is not human (peer/wake/unknown), with no text parsing needed. Codex/Gemini: still no origin field.
- Receipt `scope` text field accepted (AGENTS.md decision).
- Name: GitHub org `wallpace` is already Toby's; npm `wallpace@0.0.0` placeholder published (account tstrebitzer). npm scope `@wallpace` needs the web UI (free org). Domains wallpace.com/.dev/.io/.ai all unregistered: Toby to buy.
- Trace spot-check: still Toby's eyes (`bun scripts/timeline.ts test/fixtures/traces/<name>` vs `expected.json`).

## Box's 4-task run: done, reviewed (`_docs/research/team-trial-2.md`)
- Clean flow, no corrections, 94% of team time inside windows. Master 12.5m vs P50 18m / critical path 15m / guess 60m; sub-tasks 1.1-1.4× high on estimates, 3.3-4.8× on guesses. Parallelism 2.5 (BOX-Review on Codex unmeasured). Summary sent to Box.
- **Decided + built (0.4.2):** a lead may claim its own sub-task in its own session. Nested window from the claim to the close (the CLI freezes `windowTo` at close), excluded from the parent's delegated spans, counted once (`teamEffort`: `selfWork` = own parts, the rest of `own` = coordination). One own part at a time. Skill step 5 says so. Self-tested on `r-mxh1svm5-yvxl` / `r-mxh1usgy-kfcq` (3m master, 0.8m part, the time after its close went to the master). Tell Box/teams on the next run (new session or `/reload-plugins`).
- Critical path should include serial shared-verify slots (the verify queue ended the batch).

## (Done) monitor Box's 4-task run: original steps
Box (silkweave/stack, lead session was `49da7ed8`, the team was reset, so ids may differ) started the first run on the master-receipt model at ~11:50 on 2026-12-10:
- Master `r-mxh0vvbx-aj7s` "Step 1: 4-task batch" (est 18m), sub-tasks `r-mxh0w32b-ivns` (BOX-UX, est 12m), `r-mxh0w35g-ajl9` (BOX-Mythos, 12m), `r-mxh0w3b6-1emm` (BOX-Review, read-only audit, 15m). The 4th task is presumably Box's own part in the master.
Steps:
1. `wallpace receipts --all` and `wallpace receipts --history r-mxh0vvbx-aj7s`: was it `--plan` + `start` (history says "planned", then "started")? Did the claims start at the hand-offs? Were sub-tasks closed before the master? Any `--force`, `replan`, `delete`, `amend`?
2. `bun scripts/window-audit.ts r-mxh0vvbx-aj7s`: task time inside each window vs before/after it in the same stretch (note: "before" starts at the chunk start, so for a second part in one session it includes the first part).
3. Check the flow from Box's side with `peers_peek` (read-only) if anything looks off; Box documents the flow in the Stack's AGENTS.md "Time tracking with wallpace" (9dc31fe7).
4. Compare: master elapsed vs its forecast and the planned critical path; each sub-task vs its computed estimate (baseline-based now) and its locked guess; parallelism; the lead/coordination share.
5. Write `_docs/research/team-trial-2.md` (same shape as team-trial-1) and send Box a short summary for Toby.
Also check:
- (Fixed in 0.4.4 by `peerWait`.) **Peer gaps now count as task time** (side effect of the `origins.yaml` peer patterns): a gap ending in a peer prompt is no longer "human", so it becomes unobserved task time. Worker chunks waiting on their lead between tasks now inflate baselines (e.g. BOX-UX's stretch after D1 closed: 9.2m task, before 1.0m task + 3.0m human). Likely fix: a separate `peerWait` for gaps ending in a peer prompt that no delegated span covers, excluded from task time like human time. Decide before Gate 2.
- Track record so far: moving off the baseline made the estimate worse in 5 of 5; the calibrated guess has 1 receipt.

## Trial run (2026-12-10): QR pairing in WorkerDeck
- Receipt `r-mxguiqqi-b8wp` (lead session, Opus, issued on `wall_engaged`): actual 54 min wall = 35 agent + 3 wait + 16 human (task time 38 min); 4/4 prompts predicted exactly; one chunk, no merge.
- Unaided guess 3 h (3.3× high), baseline P50 23 min (2.4× low, inside P80 59 min), final 2 h (2.2× high). The agent moved away from the baseline and did worse.
- Decisions (Toby): primary clock is `task_time` = `wall_engaged − human_in_loop`; the estimate skill starts from the baseline P50/P80 and adjusts only for a concrete, checkable reason; agents close their own receipts on completion (user approval recommended, depends on the user's way of work).
- Backtest on task_time: pooled med|log| 0.94 (wall 0.82); best key still kind+opener+model, 0.74 (wall 0.76); bias −0.48 (wall −0.26): history over-predicts recent task time.

## Sub-tasks (2026-12-10, built)
- `wallpace subtask <receipt> --scope --guess` (lead) → id in the hand-off → `wallpace claim <id>` (worker, any other session) → `close <id> done`. Skills: estimate step 5 (lead), new `/wallpace:subtask` (worker).
- Parent windows run through gaps covered by claimed sub-tasks' measured windows (`delegatedWait`, part of task_time); a parent can't settle while a sub-task is open. `receipts` shows a tree plus a team roll-up (elapsed, effort, parallelism); `score` reports tasks and sub-tasks separately.
- Not covered: in-session sub-agents (same session id; measured in the parent), workers on harnesses without a transcript adapter (claimable, unmeasured).
- Shell tools are now matched by pattern (`isShellTool`), no harness names in code; fixture renamed to `mcp__host__shell_*`.
- First real test: Box (silkweave/stack) receipt `r-mxgwzzr7-or0h` was issued before sub-tasks existed; next team task there should use them (new session or `/reload-plugins` for the skill text).

## Resume (2026-12-10, built)
- Found in the Box trial: `r-mxgwzzr7-or0h` was closed `paused` and continued in a new session, unmeasured.
- `wallpace resume <id>` (any session) reopens a paused receipt with a new window there; earlier windows are kept as `segments` and summed into the actual. Only `paused` can be resumed; `done`/`abandoned` stay final. `receipts` lists receipts paused in the last 14 days with the resume command. Skill step 4: continuing a paused task = `resume`, not a new estimate.
- `resume --from-start` backdates the new window to the start of the session's current chunk (for work done before resuming). Used once to correct Box's receipt: it had resumed after finishing; the late resume + close were removed from `receipts.jsonl` (backup `receipts.jsonl.bak-2026-12-10`) and re-recorded: 20m task + 14m human, 5 prompts.
- Not handled: a resumed sub-task's combined span (pause included) feeds its parent's delegated spans; rare, revisit if it shows up.

## Scores so far (end of 2026-12-10: 9 done tasks, 3 sub-tasks)
- Tasks, issued clocks: unaided guess ×8.0 off (8.0× high), final ×3.1, **baseline P50 ×2.4** (1.5× high); P50 closer than the guess 9/9, than the final 5/9; P80 covered 9/9 at median width ×3.7; prompts exact 3/9 (older receipts didn't count the opening prompt).
- Sub-tasks: declared guesses ×10.4 high, claim-time P50 ×4.3 high.

## Record corrections (2026-12-10, built)
- `reopen <id>` (undo any close), `amend <id> --from/--to <HH:MM|ISO|ms>` (current window; on a closed receipt the actual is re-measured from the transcript and stored on the amend event, the frozen end stays unless `--to`), `exclude <id> --reason scope-changed|mismeasured|test|duplicate` / `include <id>`, `receipts --history <id>`.
- `receipts` ends with "Check these" for closed receipts with < 1 min measured or a close within 2 min of a resume; calibrate skill step 0 proposes the fix, estimate skill step 4 lists the self-corrections. `close` on a closed receipt points to reopen/amend.
- Fixed on the way: a second resume counted the first window twice (a close freezes the combined actual; resume now replaces segments with it instead of appending). The real store had no double resume.
- `amend --from` may not reach into an earlier (paused) segment; amending older segments isn't supported.

## Planned receipts + delete (2026-12-10, built, 0.4.0)
- From Box's 4-task prep: `estimate` opened windows while Toby was still deciding; Box hand-removed 7 records (backup `/tmp/wallpace-receipts-backup-20261210.jsonl`; log verified intact).
- `estimate --plan` (no window), `start <id>` (window from the go prompt; `--from-now`), claims refused while the parent is planned, `close` of a planned receipt only `abandoned`; `delete <id>` (appended record; drops sub-tasks too). Default flipped to planned in 0.4.3.
- Lead/liaison model (agreed with Toby): one master receipt for the lead, scored on batch elapsed; tasks are sub-tasks (nesting allowed: workers split their part); the lead's own time is reported as coordination, not split per task. Effort = each level's own time once (hand-off latency is elapsed, not effort), so a strict hand-off shows parallelism < 1. Per-task ready times (lead closes each task after its check) only if Toby plans per task.

## Review fixes (2026-12-10, built)
- All WP-Review/WP-Neon findings addressed, Neon preferred on conflicts; table in `_docs/reviews/2026-12-10-response.md`.
- Watch: windows now start at the triggering prompt (prompts count the opener); `final` is issued once; `close <parent> done` refuses with open sub-tasks; `estimate` prints measured waits per project.
- Past receipts keep their recorded actuals (e.g. fomu's 4 "human" prompts were peers); only the baseline was rebuilt.
- Still open from the reviews: receipt-based baselines with size (Gate 2), M2 status line, Codex/Gemini origin markers, WorkerDeck stamping `origin` (Toby to schedule).

## Bias guard (2026-12-10, built)
- Why (Toby): LLMs over-estimate and then split the difference with the baseline (QR: guess 3 h, baseline 23 min, final 2 h).
- `final <id>` takes no number: baseline P50 by default, `--p80` for a named risk, `--adjust <code>:±<min>` with fixed codes (build, ci, deploy, test-suite, external, browser, migration, multi-part: +; small-change, known-fix, mechanical, partly-done: −). Typed finals before this show as "(typed)" in `--history`.
- `estimate` prints the agent's track record (guess ÷ actual, per model once it has 3 done receipts, else pooled; how often moving off the baseline made it worse). `final` prints the sentence for the user, incl. the unaided guess and its factor. `score` lists each code (final vs plain baseline).
- First multi-agent trial done: `_docs/research/team-trial-1.md` (9m elapsed, 17m effort, parallelism 1.8; the solo baseline P50 14m predicted effort, not elapsed). Proposed next: `parallel` (−) code + skill "lead's final = critical path", baseline-grounded `subtask` estimates, parallelism in `score`, wait codes only for multi-minute waits, peer messages ≠ human time.
- (Earlier note) Trial parent `r-mxgyvxkr-fomu`. False alarm: sub-task `r-mxgywndz-b80r` flagged for 53 s but the measurement is right (claim 24 s after the hand-off arrived). Tune `suspicious`: instead of "< 1 min", flag substantial activity in the same chunk before the issue/claim/resume time (work started before the receipt).
- Watch at Gate 2: do adjusted finals beat the plain P50? If the codes never help, drop adjustments and give the P50 only.

## Peer vs human attribution (2026-12-10)
- Peer messages relayed by an orchestrator arrive as plain SDK user prompts with no `origin`, so wallpace counts them as human prompts and human wait (confirmed by WP-Review on the team run).
- Fix belongs to the orchestrator, not wallpace: the agent SDK's user message takes `origin: {kind:'peer', from, name?, fromSession?}` / `{kind:'human'}`; wallpace already maps `origin.kind` peer/coordinator → peer. WorkerDeck agreed; Toby to schedule the WorkerDeck change + a smoke that the injected origin lands in the transcript (native peer records already persist it).
- Wallpace stays orchestrator-neutral: never parse message wrappers. Once hosts stamp `human` explicitly, consider treating absent origin as unknown instead of human.
- Other harnesses (Codex rollouts, Gemini ACP transcripts): no origin marker today.

## Box receipt review (2026-12-10)
- `r-mxgwzzr7-or0h` after correction: 20 min task time (+14 min human), 5 prompts. Guess 3 h (9× high), final 45 min (2.25× high), baseline P50 14 min (1.4× low, inside P80 40 min). Same pattern as the QR trial: baseline closest, the agent adjusted away from it.
- Same baseline (feature+first+Opus, P50 14m / P80 40m) for the L refactor and an S clipping fix (`r-mxgycdjl-p8iz`): size isn't in the key. At Gate 2 check whether agent size explains the error.
- That fix was rule-classified `feature`; agents should pass `--kind` (or the rules mislabel fixes).
- Toby is preparing a multi-agent task with Box: first real sub-task test.

## Next
0. (Done: `peerWait` 0.4.4; serial slots, `final --path`, 0.4.5; `suspicious` and baseline-grounded sub-task estimates were already done.) `score` now compares team elapsed with the planned critical path and the solo P50 (4 runs: path ×1.2 off, P50 ×1.4; both run high). The `parallel` code is superseded by `--path`. Team-trial-1 leftovers done.
1. Keep using `/wallpace:estimate` on real tasks (~2 weeks), in new sessions so they get the current skill. Then **Gate 2**: `wallpace score` (each receipt on its own clock) and `wallpace score --clock task_time`.
2. Watch the bias: if receipts confirm the baseline runs high on task time, do recency weighting.
3. Optional: one `/wallpace:calibrate` pass and a `wallpace digest` in a real project.

## What P3 added
- `src/receipts.ts` + CLI `estimate | final | receipts | close | score`. Receipt fields: scope (one line ≤ 120 chars), kind (explicit or rules on scope), agent size, opener, model, unaided guess (locked: `--guess` is required before any baseline is shown), `predicted_human_prompts`, baseline P50/P80/n/key/path, rule version, data cutoff. Events: `receipt`, `final`, `extend` (merge next), `close` (done/paused/abandoned, with the actual frozen). Events after a close are ignored.
- Receipt window: from issue time to the end of the chunk it was issued in (+1 chunk per merge), cut by the next receipt in the same session. It settles once the chunk is over (a later chunk exists, or idle > 15 min). **Deviation from the plan:** the plan said "idle > 30 min"; we reuse the 15 min chunk cap so receipts and baselines agree.
- `measureWindow` in `clocks/chunks.ts`: the same clocks for any window, engaged time only. The refactor left all 5,742 corpus chunks identical.
- `src/calibrate.ts` + CLI `digest | rules show|diff|apply`. `rules diff` relabels into `<home>/candidate/` (~30 s) and compares unclassified coverage, label transitions (counts) and the kind+opener+model backtest. Example: a test rule turning "continue with" into chore cut unclassified from 26% to 16% with no score gain.
- Plugin: `.claude-plugin/plugin.json`, `skills/estimate/SKILL.md`, `skills/calibrate/SKILL.md`.
- Session id comes from `CLAUDE_CODE_SESSION_ID` (set by Claude Code), else `--session`.

## Decided (2026-12-09, Toby, following WP-Neon's review)
1. Baseline key `(kind, opener, model)` → `(kind, opener)` → `kind` → pooled, units ≥ 60 s. Size is only the agent's judgment on receipts; receipts also record opener.
2. Receipts carry `predicted_human_prompts`, scored against the actual `human_prompts`.
3. Receipts first, calibrate minimal, no more regex tuning.

## Still open
- Repo overrides (`<repo>/.wallpace/rules.yaml`) not done.
- Recency weighting deferred until receipts show a bias (task_time backtest bias −0.48 suggests it will).
- Toby to spot-check hand-verified traces: `bun scripts/timeline.ts test/fixtures/traces/<name>` vs `expected.json`.
- The linter misses overlapping alternatives under a quantifier (`(a|a)+`); revisit if LLM-edited rules cause slow matching.
- M2 (silent hooks + statusLine mod) after collection starts.

## Team notes
- WP-Review (Codex) and WP-Neon (Gemini) are peer reviewers. **Involve WP-Neon only with Toby's approval.**
- Estimate in session hours (global rules).
