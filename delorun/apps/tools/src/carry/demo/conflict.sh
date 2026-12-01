#!/bin/sh
# Stage 1 demo (proto/carry only): replay one recorded chain conflict as a readable transcript. In a throwaway clone of
# the lab, carry a change's previous result onto the next weekly point with the chain's merge settings, show git's
# report and the conflicting hunk, then apply the stored redo instead and show its diff.
# Usage, from the worktree root: conflict.sh <change> <point commit> <carried commit> <redo patch> <scene dir>
set -eu
CHANGE=$1 POINT=$2 CARRIED=$3 REDO=$(realpath "$4") SCENE=$5
rm -rf "$SCENE"
git clone -q --shared --no-checkout .proto/lab "$SCENE"
cd "$SCENE"
git checkout -q --detach "$POINT"
say() { printf '\n$ %s\n' "$*"; }
say "git log -1 --format='%h %cs %s'   # the new weekly point"
git log -1 --format='%h %cs %s' | cut -c1-90
say "git cherry-pick --no-commit ${CARRIED%"${CARRIED#??????????}"}   # carry $CHANGE onto it"
git -c merge.renames=true -c merge.directoryRenames=true -c rerere.enabled=false cherry-pick --no-commit "$CARRIED" 2>&1 | cut -c1-110 || true
say "git diff   # what the person would have to resolve"
git diff | grep -vE '^(diff --cc|index )' | cut -c1-110
git cherry-pick --abort 2>/dev/null || git reset -q --hard
say "git apply redo.patch   # redo the request on the new point instead"
git apply "$REDO"
git diff --stat | cut -c1-110
git diff | grep -E '^[-+][^-+]' | cut -c1-110
