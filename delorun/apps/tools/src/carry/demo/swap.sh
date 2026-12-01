#!/bin/sh
# Stage 1 demo (proto/carry only): start `delorun start` from a proto/swap checkout for a throwaway home, inside its own
# network namespace, run swap-browser.ts against its studio with a one-time sign-in link, then stop it.
# Usage, inside with-slots: swap.sh <proto/swap checkout> <throwaway home> <out dir>
set -eu
DEMO=$(cd "$(dirname "$0")" && pwd)
CHECKOUT=$(realpath "$1") H=$(realpath "$2") OUT=$(realpath "$3")
cd "$CHECKOUT"
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
exec unshare -rn sh -c '
  ip link set lo up
  export HOME="$0" USERPROFILE="$0" DEEPSEEK_API_KEY=fixture-key
  unset NODE_PATH DELORUN_HOME DSH_HOME DELORUN_CHECKS_MEMORY_GIB
  D="node --import tsx/esm delorun/apps/cli/src/bin.ts"
  $D start >&2
  LINK=$($D open --print | grep -o "http://[^ ]*" | head -1)
  node --import tsx/esm "$1/swap-browser.ts" "$2" "$LINK" "$3" || true
  $D stop >&2
' "$H" "$DEMO" "$CHECKOUT" "$OUT"
