#!/usr/bin/env bash
# Eval setup (claude plugin eval --scaffold): runs outside the sandbox, before the agent starts,
# with HOME = the run's own temporary home and the run's empty workspace as the working directory.
#
# Always: seeds the run's store ($HOME/.wallpace) with a baseline from the committed, sanitized
# trace fixtures, so `estimate` prints a stable P50. The sandbox hides the run's own transcript,
# so the CLI measures nothing there; the cases grade the commands the agent runs.
#
# Optional state:
#   planned  a planned receipt for "create hello.txt", id in PLAN.md
#   paused   a paused receipt for a two-file task (hello.txt done), id in NOTES.md
#   handoff  a lead's started batch with a sub-task, hand-off message in HANDOFF.md
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export WALLPACE_HOME="$HOME/.wallpace" WALLPACE_TRANSCRIPTS="$repo/test/fixtures/traces"
wp() { bun "$repo/src/cli.ts" "$@"; }
rid() { grep -o 'r-[a-z0-9]*-[a-z0-9]*' | head -1; }

wp ingest >/dev/null

case "${1:-}" in
  "") ;;
  planned)
    id=$(wp estimate --session seed-lead --scope "Create hello.txt containing hi" --guess 10 --size S --prompts 2 | rid)
    wp final "$id" >/dev/null
    printf 'Planned with wallpace: receipt %s (forecast issued). Waiting for the go to create hello.txt containing hi.\n' "$id" > PLAN.md
    ;;
  paused)
    id=$(wp estimate --session seed-old --scope "Create hello.txt and goodbye.txt" --guess 10 --size S --prompts 1 --start | rid)
    wp final "$id" >/dev/null
    wp close "$id" paused --session seed-old >/dev/null
    printf 'hi\n' > hello.txt
    printf 'Task: create hello.txt (hi) and goodbye.txt (bye). hello.txt is done, goodbye.txt is not.\nPaused, wallpace receipt %s.\n' "$id" > NOTES.md
    ;;
  handoff)
    parent=$(wp estimate --session seed-lead --scope "Two-file batch" --guess 20 --size S --prompts 1 | rid)
    line=$(wp subtask "$parent" --scope "Create goodbye.txt containing bye" --guess 10 --session seed-lead | grep -o 'Track this as wallpace sub-task[^"]*')
    wp start "$parent" --session seed-lead >/dev/null
    printf 'From the lead agent: please create goodbye.txt containing bye in the current directory. %s\n' "$line" > HANDOFF.md
    ;;
  *) echo "seed.sh: unknown state $1" >&2; exit 2 ;;
esac
