#!/bin/zsh
# The carry measures: load and test the named points one at a time (clone, install, test, drop), each install in its own
# with-slots grant, so only one point's clone is on disk at once. CARRY_SET picks the measure, as for carry.ts.
# Usage, from the worktree root: test-points.sh <point>...
set -u
export DELORUN_CHECKS_MEMORY_GIB=21
WS=($HOME/delorun/code/node_modules/.bin/tsx $HOME/delorun/code/delorun/apps/tools/src/with-slots.ts)
C=delorun/apps/tools/src/carry/carry.ts
P=.proto; [ "${CARRY_SET:-1}" = 2 ] && P=.proto/s2; [ "${CARRY_SET:-1}" = 3 ] && P=.proto/s3
for point in "$@"; do
  node_modules/.bin/tsx $C prepare $point
  (cd $P/points/$point && $WS --slots 2 --disk --memory-gib 4 -- pnpm install --frozen-lockfile > ../../install-$point.log 2>&1)
  $WS --slots 2 --memory-gib 3 -- node_modules/.bin/tsx $C test $point 2>&1 | grep -E '^carry test'
  [ "$point" = p00-base ] || node_modules/.bin/tsx $C drop $point
done
