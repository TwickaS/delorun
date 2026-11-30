#!/bin/sh
# Stage 1 `sandbox` prototype (proto/sandbox, never main): interleaved runs of bench.ts. Each round runs every mechanism
# once, in an order rotated by one each round, so load and order spread over all of them instead of favouring the first.
#
#   sh delorun/apps/tools/src/proto/sandbox/series.sh <rounds> [steps]
#
# steps is passed as DELORUN_PROTO_STEPS (for example `start` for start-only rounds); empty runs every step. Run it from
# the worktree root after `bench.ts prepare`, inside one with-slots grant. Results append to the bench's results.jsonl,
# each record carrying its round.
set -eu
rounds=${1:?rounds}
steps=${2:-}
here=$(cd "$(dirname "$0")" && pwd)
set -- none bwrap confine confine-landlock landlock-net docker
round=1
while [ "$round" -le "$rounds" ]; do
  shift_by=$(( (round - 1) % 6 ))
  order=$(printf '%s\n' none bwrap confine confine-landlock landlock-net docker | awk -v r="$shift_by" '{a[NR-1]=$0} END {for (k = 0; k < NR; k++) print a[(k + r) % NR]}')
  for mechanism in $order; do
    DELORUN_PROTO_STEPS="$steps" DELORUN_PROTO_ROUND="$round" node_modules/.bin/tsx "$here/bench.ts" run "$mechanism" 1 > /dev/null 2>> "${DELORUN_PROTO_SERIES_LOG:-/dev/null}" \
      || echo "round $round $mechanism exit $?"
  done
  echo "round $round done $(date -u +%H:%M:%S) load $(cut -d' ' -f1 /proc/loadavg)"
  round=$(( round + 1 ))
done
