#!/bin/sh
# One breakages trial at a time: through main's with-slots queue, inside a systemd user scope with a memory cap and no
# swap, so a runaway is killed alone (the scope's processes) instead of the machine's out-of-memory killer choosing.
#
#   delorun/apps/release/scripts/breakages/trial.sh <fault> [memory cap, default 4G]
#
# Run from the worktree's root. Writes .proto/trial-<fault>.log, and one line before and one after into
# .proto/trials.log with the memory available and the load. MAIN_CLONE names the clone whose with-slots runs (L367).
set -u
fault=$1
cap=${2:-4G}
main=${MAIN_CLONE:-$HOME/delorun/code}
with_slots=$main/delorun/apps/tools/src/with-slots.ts
tsx=$main/node_modules/.bin/tsx
log=".proto/trial-$fault.log"
state() { free -g | awk '/^Mem/{printf "available %s GiB", $7}'; printf '; '; uptime | sed 's/.*load/load/'; }
echo "$(date -u +%FT%TZ) $fault start (cap $cap); $(state)" >> .proto/trials.log
"$tsx" "$with_slots" --slots 2 --memory-gib 4 -- \
  systemd-run --user --scope -q --unit="breakages-trial-$fault-$$" -p MemoryMax="$cap" -p MemorySwapMax=0 -- \
  sh -c 'node_modules/.bin/tsx delorun/apps/release/scripts/breakages/run.ts --work .proto/home "$1"; status=$?
    echo "breakages: scope memory peak $(cat "/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/memory.peak" 2>/dev/null || echo unknown) bytes"
    exit $status' sh "$fault" > "$log" 2>&1
status=$?
peak=$(sed -n 's/^breakages: scope memory peak \([0-9]*\) bytes$/\1/p' "$log" | awk '{printf "%.2f GiB", $1 / 1073741824}')
echo "$(date -u +%FT%TZ) $fault exit $status; memory peak ${peak:-unknown}; $(state)" >> .proto/trials.log
echo "$fault exit $status"
