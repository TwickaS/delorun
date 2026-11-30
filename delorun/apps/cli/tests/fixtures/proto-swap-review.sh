#!/bin/sh
# Stage 1 `swap` prototype (proto/swap only): the runs the method review asked for, one Host per run, each through
# with-slots. The service swaps (the session controller's row, and `workingDirectory`, a small service a tool injects),
# the host graph from the CLI's real entry, the services a running turn holds, and cold figures: a fresh Host per run,
# so each run's swap is that Host's first.
# Usage, from the worktree root: proto-swap-review.sh <home> <out-dir> [cold-runs]. Writes <out-dir>/<name>.jsonl.
set -u
H=$1; OUT=$2; COLD=${3:-5}
REPO=$(git rev-parse --show-toplevel)
RUN="$REPO/delorun/apps/cli/tests/fixtures/proto-swap-run.sh"
WS="$HOME/delorun/code/node_modules/.bin/tsx $HOME/delorun/code/delorun/apps/tools/src/with-slots.ts"
mkdir -p "$OUT"
one() { # <name> <mode> <experiment> <runs> [overlay]
  n=$1; m=$2; e=$3; r=$4; o=${5:-}
  { date -u +%H:%M:%S; uptime; free -g | sed -n 2p; } > "$OUT/$n.machine"
  PROTO_MODE=$m DELORUN_CHECKS_MEMORY_GIB=21 timeout 1200 $WS --slots 2 --memory-gib 3 -- "$RUN" "$H" "$e" --runs "$r" ${o:+--patch "$REPO/.proto/$o"} > "$OUT/$n.jsonl" 2> "$OUT/$n.err"
  echo "$n exit $?"
}
one host-graph-real-source source host-graph-real 1
one host-graph-real-built built host-graph-real 1
one held-services built held-services 1
one controller-by-hash built controller-by-hash 5
one service-leaf-by-hash built service-leaf-by-hash 5
i=1
while [ "$i" -le "$COLD" ]; do
  one "cold-tool-in-place-source-$i" source tool-in-place 1 hmr-src-tool-working-directory.yml
  one "cold-tool-in-place-built-$i" built tool-in-place 1 hmr-lib-tool-working-directory.yml
  one "cold-tool-by-hash-$i" built tool-by-hash 1
  one "cold-llm-by-hash-$i" built llm-by-hash 1
  i=$((i + 1))
done
