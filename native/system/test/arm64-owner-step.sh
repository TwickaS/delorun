#!/bin/sh
# Stage 2 `sandbox` groundwork (proto/sandbox-copyback, never main): the arm64 kernel check, an owner step. Run on an
# arm64 Linux machine (kernel 6.7 or later for Landlock's TCP rules, 6.12 or later for scoping), with git, a C
# compiler with static glibc (Debian and Ubuntu: `gcc` and `libc6-dev`), Node 20 or later, and `unshare` and `ip`.
# No sudo, no keys, no network beyond the clone.
#
#   sh native/system/test/arm64-owner-step.sh
#
# It builds landlock-run and runs the policy table, the kernel network test and the reap test against it, and prints
# the machine, the Landlock ABI and each test's last line. Where unprivileged namespaces are refused (stock Ubuntu
# 24.04), the network test runs on the machine's own loopback instead (ports 20171 to 20173, while it runs). It
# removes what it built.
set -u
here=$(cd "$(dirname "$0")" && pwd)
system=$(cd "$here/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT INT TERM
echo "== machine: $(uname -srm); $(node --version 2>&1); $(cc --version 2>&1 | head -1)"
[ "$(uname -m)" = aarch64 ] || echo "note: this is $(uname -m), not aarch64; the results below are for $(uname -m)"
cc -std=c11 -Os -Wall -Wextra -Werror -static -o "$work/landlock-run" "$system/packages/entry/src/main.c" || { echo "build failed"; exit 1; }
cc -std=c11 -Wall -Wextra -Werror -o "$work/seccomp-policy.test" "$here/seccomp-policy.test.c" || { echo "policy test build failed"; exit 1; }
echo "== landlock: $("$work/landlock-run" --probe 2>&1)"
echo "== policy table: $("$work/seccomp-policy.test" 2>&1 | tail -1)"
loopback=""
unshare -rn true 2>/dev/null || { loopback=1; echo "== unprivileged namespaces refused: the network test uses this machine's loopback"; }
echo "== network test:"
NALR_LAUNCHER="$work/landlock-run" NALR_REQUIRE_LANDLOCK=1 NALR_HOST_LOOPBACK="$loopback" node "$here/launcher-network.test.js" 2>&1 | tail -4
echo "== reap test:"
NALR_LAUNCHER="$work/landlock-run" NALR_REQUIRE_LANDLOCK=1 node "$here/launcher-reap.test.js" 2>&1 | tail -4
