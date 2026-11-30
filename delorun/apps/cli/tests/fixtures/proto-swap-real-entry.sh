#!/bin/sh
# Stage 1 `swap` prototype (proto/swap only): the second set of review runs. The in-place `llm` swap with hot reload
# reading the CLI's real entry (PROTO_ENTRY=bin), and cold client swaps: a fresh daemon and page per run, with the
# first-run guide closed so the swapped plugin renders.
# Usage, from the worktree root: proto-swap-real-entry.sh <home> <browser-home> <out-dir> [cold-runs].
set -u
H=$1; H2=$2; OUT=$3; COLD=${4:-5}
REPO=$(git rev-parse --show-toplevel)
RUN="$REPO/delorun/apps/cli/tests/fixtures/proto-swap-run.sh"
BROWSER="$REPO/delorun/apps/cli/tests/fixtures/proto-swap-browser.sh"
WS="$HOME/delorun/code/node_modules/.bin/tsx $HOME/delorun/code/delorun/apps/tools/src/with-slots.ts"
mkdir -p "$OUT"
machine() { { date -u +%H:%M:%S; uptime; free -g | sed -n 2p; } > "$OUT/$1.machine"; }
for m in source built; do
  [ "$m" = source ] && o=hmr-src-llm.yml || o=hmr-lib-llm.yml
  machine "llm-in-place-bin-$m"
  PROTO_ENTRY=bin PROTO_MODE=$m DELORUN_CHECKS_MEMORY_GIB=21 timeout 1200 $WS --slots 2 --memory-gib 3 -- "$RUN" "$H" llm-during-turn --runs 6 --patch "$REPO/.proto/$o" \
    > "$OUT/llm-in-place-bin-$m.jsonl" 2> "$OUT/llm-in-place-bin-$m.err"
  echo "llm-in-place-bin-$m exit $?"
done
i=1
while [ "$i" -le "$COLD" ]; do
  machine "cold-browser-$i"
  PROTO_SHOT="$OUT/cold-browser-$i" DELORUN_CHECKS_MEMORY_GIB=21 timeout 900 $WS --slots 2 --memory-gib 4 -- "$BROWSER" "$H2" --runs 1 \
    > "$OUT/cold-browser-$i.jsonl" 2> "$OUT/cold-browser-$i.err"
  echo "cold-browser-$i exit $?"
  i=$((i + 1))
done
