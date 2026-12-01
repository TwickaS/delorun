#!/bin/sh
# Stage 1 demo (proto/carry only): one run of chosen cases of the `resume` prototype from a proto/resume checkout. Each
# case forks a Host, asks it to restart at the case's moment, and forks the successor on the same store. PROTO_KEEP=1
# keeps each run's store, so its session log can be shown.
# Usage, inside a with-slots grant: resume.sh <proto/resume checkout> <out file> <case>...
set -eu
CHECKOUT=$(realpath "$1") OUT=$(realpath "$2"); shift 2
cd "$CHECKOUT"
P=packages/session/session-checkpoint-policy/tests/resume-proto
PROTO_KEEP=1 TSX_TSCONFIG_PATH=tsconfig.json node --import tsx $P/run.ts --runs 1 "$@" > "$OUT" 2> "$OUT.err"
TSX_TSCONFIG_PATH=tsconfig.json node --import tsx $P/summarise.ts < "$OUT" > "$OUT.summary"
