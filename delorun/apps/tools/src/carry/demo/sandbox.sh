#!/bin/sh
# Stage 1 demo (proto/carry only): one run of the `sandbox` prototype's bench from a proto/sandbox checkout, under
# bubblewrap with the build policy: the offline install, one package's build, a trial start of the Host and the leak
# probes. Its work copy sits outside every repository; its planted stand-ins are removed at the end.
# Usage, inside a with-slots grant (--slots 4 --disk): sandbox.sh <proto/sandbox checkout> <work root> <out file>
set -eu
CHECKOUT=$(realpath "$1") ROOT=$2 OUT=$(realpath "$3")
cd "$CHECKOUT"
export DELORUN_PROTO_SANDBOX_ROOT="$ROOT"
# The bench's own cleanup also removes Docker objects by name, which another run may own; remove only what this run made.
trap 'rm -rf "$HOME/.delorun-proto-canary" "$HOME/.delorun-proto-ssh" "$HOME/.delorun-proto-targets" "$ROOT"' EXIT
B="node_modules/.bin/tsx delorun/apps/tools/src/proto/sandbox/bench.ts"
$B prepare > "$OUT.prepare.log" 2>&1
$B prepare-probes >> "$OUT.prepare.log" 2>&1
$B run bwrap 1 > "$OUT" 2> "$OUT.err" || true
