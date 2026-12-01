#!/bin/zsh
# Stage 1 demo (proto/carry only): standalone shared clones of the proto branches, installed and built one grant at a time.
set -u
D=$HOME/delorun/worktrees/proto-carry/.proto/demo
export DELORUN_CHECKS_MEMORY_GIB=21
WS=($HOME/delorun/code/node_modules/.bin/tsx $HOME/delorun/code/delorun/apps/tools/src/with-slots.ts)
mk() { [ -d $D/$1 ] && return; git clone -q --shared --no-checkout $HOME/delorun/code $D/$1 && git -C $D/$1 checkout -q --detach $2 && git -C $D/$1 remote remove origin; }
step() { local name=$1; shift; local s=$(date +%s); echo "$(date -u +%H:%M:%S) start $name"; "$@" > $D/logs/$name.log 2>&1; local rc=$?; echo "$(date -u +%H:%M:%S) end $name rc=$rc $(( $(date +%s) - s )) s"; }
mk swap 40a6d19563; mk resume 087e4ab2e0
cd $D/swap
step swap-install $WS --slots 2 --disk --memory-gib 4 -- pnpm install --frozen-lockfile
step swap-artifacts $WS --slots 4 --disk --memory-gib 6 -- pnpm run build:artifacts
step swap-delorun-build $WS --slots 4 --disk --memory-gib 6 -- pnpm --filter "./delorun/packages/*" run build
cd $D/resume
step resume-install $WS --slots 2 --disk --memory-gib 4 -- pnpm install --frozen-lockfile
step resume-native $WS --slots 2 --disk --memory-gib 4 -- pnpm run build:native-system
echo "$(date -u +%H:%M:%S) chain done"
