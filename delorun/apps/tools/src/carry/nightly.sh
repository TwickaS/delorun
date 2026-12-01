#!/bin/sh
# One night of the nightly carry (nightly.ts beside this file). Usage: nightly.sh <state dir> [<commit>]
#
# Outside the sandbox, with the network: it keeps a clone of the repository's main (`<state>/source`, from
# $DELORUN_CARRY_REMOTE or the public repository), takes the night's commit (the argument, or main's first-parent head at
# 14:00 UTC today), and checks out and installs `<state>/check` at that commit with no lifecycle scripts.
# Inside the sandbox: nightly.ts runs under bubblewrap with no network, no home, only `<state>` writable and this
# checkout, the system and Node read-only.
set -eu
[ $# -ge 1 ] || { echo 'usage: nightly.sh <state dir> [<commit>]' >&2; exit 2; }
mkdir -p "$1"
STATE=$(realpath "$1")
REMOTE=${DELORUN_CARRY_REMOTE:-https://github.com/TwickaS/delorun.git}
ROOT=$(git -C "$(dirname "$(realpath "$0")")" rev-parse --show-toplevel)
NODE_DIR=$(dirname "$(dirname "$(realpath "$(command -v node)")")")

[ -d "$STATE/source/.git" ] || git clone --quiet --no-checkout "$REMOTE" "$STATE/source"
git -C "$STATE/source" fetch --quiet origin main
TO=${2:-$(git -C "$STATE/source" rev-list -1 --first-parent --before="$(date -u +%F)T14:00:00Z" origin/main)}
TO=$(git -C "$STATE/source" rev-parse "$TO^{commit}")

[ -d "$STATE/check/.git" ] || git clone --quiet --shared --no-checkout "$STATE/source" "$STATE/check"
git -C "$STATE/check" fetch --quiet origin
git -C "$STATE/check" checkout --quiet --force --detach "$TO"
git -C "$STATE/check" clean -fdq
(cd "$STATE/check" && pnpm install --silent --frozen-lockfile --ignore-scripts)

exec bwrap --unshare-all --die-with-parent --new-session \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/sbin /sbin \
  --ro-bind /etc /etc --proc /proc --dev /dev --tmpfs /tmp \
  --ro-bind "$NODE_DIR" "$NODE_DIR" --ro-bind "$ROOT" "$ROOT" --bind "$STATE" "$STATE" \
  --setenv HOME /tmp --setenv PATH "$NODE_DIR/bin:/usr/bin:/usr/sbin" --chdir "$ROOT" \
  -- "$NODE_DIR/bin/node" "$ROOT/node_modules/tsx/dist/cli.mjs" "$ROOT/delorun/apps/tools/src/carry/nightly.ts" \
  --source "$STATE/source" --to "$TO" --state "$STATE/carry" --checks "$STATE/check"
