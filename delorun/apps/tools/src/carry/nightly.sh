#!/bin/sh
# One night of the nightly carry (nightly.ts beside this file). Usage: nightly.sh <state dir> [<commit>]
#
# Outside the sandbox, with the network: it keeps a clone of the repository's main (`<state>/source`, from
# $DELORUN_CARRY_REMOTE or the public repository) and takes the night's commit: the argument, or main's first-parent
# head at 14:00 UTC today. It makes `<state>/check` afresh from that commit every night and installs it with no
# lifecycle scripts and no pnpmfile, so nothing a check wrote there last night reaches a git or pnpm run outside the sandbox.
# Inside the sandbox: nightly.ts runs under bubblewrap with no network, no home and a cleared environment. Only
# `<state>/carry` and `<state>/check` are writable; the source clone, this checkout, the system and Node are read-only.
# Each check then runs in a sandbox of its own where only `<state>/check` is writable (nightly.ts, `sandboxed`).
set -eu
[ $# -ge 1 ] || { echo 'usage: nightly.sh <state dir> [<commit>]' >&2; exit 2; }
mkdir -p "$1"
STATE=$(realpath "$1")
exec 9>"$STATE/.lock"
flock -n 9 || { echo 'nightly.sh: another night holds the lock' >&2; exit 1; }
REMOTE=${DELORUN_CARRY_REMOTE:-https://github.com/TwickaS/delorun.git}
ROOT=$(git -C "$(dirname "$(realpath "$0")")" rev-parse --show-toplevel)
NODE_DIR=$(dirname "$(dirname "$(realpath "$(command -v node)")")")

[ -d "$STATE/source/.git" ] || git clone --quiet --no-checkout "$REMOTE" "$STATE/source"
# The lab borrows this clone's objects, so it never collects garbage: a rewritten main must not prune a carried commit.
git -C "$STATE/source" config gc.auto 0
git -C "$STATE/source" fetch --quiet origin main
TO=${2:-$(git -C "$STATE/source" rev-list -1 --first-parent --before="$(date -u +%F)T14:00:00Z" origin/main)}
TO=$(git -C "$STATE/source" rev-parse "$TO^{commit}")

# A check may have left a directory it cannot be removed from; make it removable first.
[ ! -e "$STATE/check" ] || chmod -R u+rwX "$STATE/check"
rm -rf "$STATE/check"
git clone --quiet --shared --no-checkout "$STATE/source" "$STATE/check"
git -C "$STATE/check" checkout --quiet --detach "$TO"
# Copied, not hard-linked from pnpm's shared store: a check can write node_modules, and a hard link would let it change
# the same file in every other install on the machine. Refuse the night if any shared link remains.
(cd "$STATE/check" && pnpm install --silent --frozen-lockfile --ignore-scripts --ignore-pnpmfile --package-import-method=copy)
LINKED=$(find "$STATE/check" -xdev -type f -links +1 -print -quit)
[ -z "$LINKED" ] || { echo "nightly.sh: $LINKED is hard-linked outside the check clone" >&2; exit 1; }
mkdir -p "$STATE/carry"

exec bwrap --unshare-all --die-with-parent --new-session --clearenv \
  --setenv HOME /tmp --setenv PATH "$NODE_DIR/bin:/usr/bin:/bin" \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/sbin /sbin \
  --ro-bind /etc /etc --proc /proc --dev /dev --tmpfs /tmp \
  --ro-bind "$NODE_DIR" "$NODE_DIR" --ro-bind "$ROOT" "$ROOT" --ro-bind "$STATE/source" "$STATE/source" \
  --bind "$STATE/carry" "$STATE/carry" --bind "$STATE/check" "$STATE/check" --chdir "$ROOT" \
  -- "$NODE_DIR/bin/node" "$ROOT/node_modules/tsx/dist/cli.mjs" "$ROOT/delorun/apps/tools/src/carry/nightly.ts" \
  --source "$STATE/source" --to "$TO" --state "$STATE/carry" --checks "$STATE/check"
