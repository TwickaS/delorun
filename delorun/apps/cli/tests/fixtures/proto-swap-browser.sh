#!/bin/sh
# Stage 1 `swap` prototype (proto/swap only): start the real `delorun start` for a throwaway home inside its own network
# namespace, run proto-swap-browser.ts against its studio with a one-time sign-in link, then stop it.
# Usage, from the worktree root, inside with-slots: proto-swap-browser.sh <home> [browser args]
set -eu
H=$1; shift
REPO=$(git rev-parse --show-toplevel)
cd "$REPO"
# Playwright finds its Chromium under HOME, which the run replaces with the throwaway home.
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
exec unshare -rn sh -c '
  ip link set lo up
  export HOME="$0" USERPROFILE="$0" DEEPSEEK_API_KEY=fixture-key
  unset NODE_PATH DELORUN_HOME DSH_HOME DELORUN_CHECKS_MEMORY_GIB
  D="node --import tsx/esm delorun/apps/cli/src/bin.ts"
  $D start >&2
  LINK=$($D open --print | grep -o "http://[^ ]*" | head -1)
  node --import tsx/esm delorun/apps/cli/tests/fixtures/proto-swap-browser.ts "$LINK" "$@" || true
  $D stop >&2
' "$H" "$@"
