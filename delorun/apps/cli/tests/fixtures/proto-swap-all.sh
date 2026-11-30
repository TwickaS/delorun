#!/bin/sh
# Stage 1 `swap` prototype (proto/swap only): the measured matrix, one Host per experiment, each through with-slots.
# Usage, from the worktree root: proto-swap-all.sh <home> <out-dir>. Writes <out-dir>/<experiment>-<mode>.jsonl.
set -u
H=$1; OUT=$2
REPO=$(git rev-parse --show-toplevel)
RUN="$REPO/delorun/apps/cli/tests/fixtures/proto-swap-run.sh"
WS="$HOME/delorun/code/node_modules/.bin/tsx $HOME/delorun/code/delorun/apps/tools/src/with-slots.ts"
mkdir -p "$OUT"
one() { # <mode> <experiment> [overlay]
  m=$1; e=$2; o=${3:-}
  { uptime; free -g | sed -n 2p; } > "$OUT/$e-$m.machine"
  PROTO_MODE=$m DELORUN_CHECKS_MEMORY_GIB=21 timeout 1200 $WS --slots 2 --memory-gib 3 -- "$RUN" "$H" "$e" --runs 6 ${o:+--patch "$REPO/.proto/$o"} > "$OUT/$e-$m.jsonl" 2> "$OUT/$e-$m.err"
  echo "$e $m exit $?"
}
one source tool-in-place hmr-src-tool-working-directory.yml
one built tool-in-place hmr-lib-tool-working-directory.yml
one source tool-during-turn hmr-src-tool-working-directory.yml
one built tool-during-turn hmr-lib-tool-working-directory.yml
one built tool-by-hash
one built llm-by-hash
one source llm-during-turn hmr-src-llm.yml
one built llm-during-turn hmr-lib-llm.yml
