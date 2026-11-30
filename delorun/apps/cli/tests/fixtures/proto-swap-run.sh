#!/bin/sh
# Stage 1 `swap` prototype (proto/swap only): run proto-swap-driver.ts for a throwaway home, inside its own network
# namespace with loopback up, so the Host's listeners reach no other lane. Writes hot reload overlays to .proto/.
#
# PROTO_MODE=source (default): tsx follows tsconfig.base.json's `paths`, so every workspace package loads from src/*.ts,
# as a source checkout runs. PROTO_MODE=built: tsx reads a tsconfig with no `paths`, so packages load from their built
# lib/index.js through package exports, as an install does; only the CLI's own entry files stay TypeScript.
#
# Usage, from the worktree root, inside with-slots: proto-swap-run.sh <home> <experiment> [driver args]
set -eu
H=$1; shift
REPO=$(git rev-parse --show-toplevel)
mkdir -p "$REPO/.proto"
for pkg in session/tool-working-directory llm/llm; do
  for dir in lib src; do
    printf -- '- id: hmr\n  config:\n    root:\n      - %s/packages/%s/%s\n' "$REPO" "$pkg" "$dir" > "$REPO/.proto/hmr-$dir-$(basename $pkg).yml"
  done
done
printf '{ "compilerOptions": { "target": "es2024", "module": "nodenext", "moduleResolution": "nodenext", "allowImportingTsExtensions": true, "verbatimModuleSyntax": true } }\n' > "$REPO/.proto/tsconfig.built.json"
TSCONFIG=
if [ "${PROTO_MODE:-source}" = built ]; then TSCONFIG="$REPO/.proto/tsconfig.built.json"; fi
cd "$REPO"
exec unshare -rn sh -c 'ip link set lo up && T=$1 && shift && if [ -n "$T" ]; then export TSX_TSCONFIG_PATH="$T"; fi && exec env -u NODE_PATH -u DELORUN_HOME -u DSH_HOME -u DELORUN_CHECKS_MEMORY_GIB HOME="$0" USERPROFILE="$0" DEEPSEEK_API_KEY=fixture-key node --import tsx/esm delorun/apps/cli/tests/fixtures/proto-swap-driver.ts "$@"' "$H" "$TSCONFIG" "$@"
