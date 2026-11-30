#!/bin/sh
# Stage 1 `measure`: the measured runs, one after another, each through the machine's queue (L367).
# Usage, from the repository root: sh delorun/apps/benchmarks/proto/measure-runs.sh <closure dir> <root base> <results dir>
# Prerequisites: the base closure (pnpm run benchmark:delorun -- --prepare) and the prepared plugins (prepare-plugins.sh).
set -u
closure=$1; base=$2; out=$3
queue() { ~/delorun/code/node_modules/.bin/tsx ~/delorun/code/delorun/apps/tools/src/with-slots.ts --slots 2 --memory-gib 4 -- "$@"; }
mkdir -p "$out"
stamp() { echo "== $1 $(date -u +%H:%M:%S) | $(uptime | sed 's/.*load/load/') | $(free -g | awk '/Mem:/ {print "avail " $7 " GiB"}')"; }
stamp edit-live
queue pnpm run benchmark:delorun -- --closure-from "$closure" --root-base "$base" --repeat 5 --suite edit-live --out "$out/edit-live.json"
stamp existing
queue pnpm run benchmark:delorun -- --closure-from "$closure" --root-base "$base" --repeat 5 --plugins 3 \
  --suite update --suite start --suite install --suite plugins \
  --scenario same-format --scenario many-plugins --scenario warm-store --scenario installed --scenario first-run --scenario lifecycle \
  --out "$out/existing.json"
stamp done
