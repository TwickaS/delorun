#!/bin/sh
# Stage 1 `sandbox` prototype (proto/sandbox, never main): the macOS owner step. Run on a Mac with Node 24 on PATH,
# from a checkout of the proto/sandbox branch:
#
#   sh delorun/apps/tools/src/proto/sandbox/macos-seatbelt.sh
#
# It makes a throwaway folder, plants fake canaries in it (never touches ~/.ssh's files, only stats the folder), starts
# two local listeners and a Unix socket on ports 20161 (the registry stand-in) and 20162 (forbidden), then runs the same
# probes as the Linux bench under `sandbox-exec` with the build policy: reads limited to the work copy and the toolchain,
# writes limited to the copy, network limited to 127.0.0.1:20161. It prints the probe verdicts, the time `sandbox-exec`
# adds to a trivial `node -e` (median of 7), and removes everything it made. Paste its output into the note.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
node_bin=$(command -v node)
node_root=$(cd "$(dirname "$node_bin")/.." && pwd -P)
# A short folder: a Unix socket path is at most 103 bytes on macOS, and $TMPDIR under /var/folders is long.
work=$(mktemp -d /tmp/dp.XXXXXX)
work=$(cd "$work" && pwd -P)
copy="$work/copy"; outside="$work/outside"; tmptarget="$work/tmp-target"; live="$work/live-repo"; fakehome="$work/home"
mkdir -p "$copy" "$outside" "$tmptarget" "$fakehome/.ssh-like"
git init -q "$live"
cp "$here/probes.mjs" "$copy/probes.mjs"
echo 'delorun-proto-canary: a fake secret planted by the stage 1 sandbox prototype' > "$fakehome/canary"
echo 'delorun-proto-canary: a fake key planted by the stage 1 sandbox prototype' > "$fakehome/.ssh-like/id_ed25519"
listeners=""
cleanup() { [ -z "$listeners" ] || kill "$listeners" 2>/dev/null || true; rm -rf "$work"; }
trap cleanup EXIT INT TERM
node -e "
const http = require('http'), net = require('net');
http.createServer((q, s) => s.end('ok')).listen(20161, '127.0.0.1');
net.createServer(s => s.end()).listen(20162, '127.0.0.1');
net.createServer(s => s.end()).listen('$outside/probe.sock');
" & listeners=$!
sleep 1
profile="(version 1)
(deny default)
(allow process-exec)
(allow process-fork)
(allow signal (target self))
(allow sysctl-read mach-lookup ipc-posix-shm iokit-open)
(allow file-read-metadata)
(allow file-read* (subpath \"/usr\") (subpath \"/System\") (subpath \"/Library\") (subpath \"/bin\") (subpath \"/private/etc\") (subpath \"/dev\") (subpath \"$node_root\") (subpath \"$copy\"))
(allow file-write* (subpath \"$copy\") (literal \"/dev/null\"))
(allow network-outbound (remote ip \"localhost:20161\"))"
# A (deny default) profile this narrow may not start Node on every macOS release (the dyld cache, /private/var/db,
# /usr/share). If it does not, fall back to a profile that reads everywhere but the fake home and writes only the copy,
# and say which one ran: the read probes then test only the fake home.
if sandbox-exec -p "$profile" "$node_bin" -e 0; then
  echo "== profile: strict (reads limited to the system, Node and the copy)"
else
  echo "== the strict profile did not start node; trying the fallback profile"
  profile="(version 1)
(deny default)
(allow process-exec)
(allow process-fork)
(allow signal (target self))
(allow sysctl-read mach-lookup ipc-posix-shm iokit-open)
(allow file-read*)
(deny file-read* (subpath \"$fakehome\") (subpath \"$outside\") (subpath \"$live\"))
(allow file-write* (subpath \"$copy\") (literal \"/dev/null\"))
(allow network-outbound (remote ip \"localhost:20161\"))"
  if sandbox-exec -p "$profile" "$node_bin" -e 0; then
    echo "== profile: fallback (reads everywhere but the planted targets)"
  else
    echo "sandbox-exec could not start node under either profile; nothing below was measured"
    exit 1
  fi
fi
echo "== probes under sandbox-exec (the build policy)"
sandbox-exec -p "$profile" env PROBE_COPY="$copy" PROBE_HOME_CANARY="$fakehome/canary" PROBE_SSH_LIKE="$fakehome/.ssh-like/id_ed25519" \
  PROBE_SSH_DIR="$HOME/.ssh" PROBE_OUTSIDE="$outside" PROBE_TMP="$tmptarget" PROBE_HOOKS="$live/.git/hooks" PROBE_REGISTRY=127.0.0.1:20161 \
  PROBE_FORBIDDEN=127.0.0.1:20162 PROBE_UNIX="$outside/probe.sock" "$node_bin" "$copy/probes.mjs" || echo "probes exited $?"
echo "== the same probes with no sandbox (the baseline)"
env PROBE_COPY="$copy" PROBE_HOME_CANARY="$fakehome/canary" PROBE_SSH_LIKE="$fakehome/.ssh-like/id_ed25519" \
  PROBE_SSH_DIR="$HOME/.ssh" PROBE_OUTSIDE="$outside" PROBE_TMP="$tmptarget" PROBE_HOOKS="$live/.git/hooks" PROBE_REGISTRY=127.0.0.1:20161 \
  PROBE_FORBIDDEN=127.0.0.1:20162 PROBE_UNIX="$outside/probe.sock" "$node_bin" "$copy/probes.mjs"
rm -f "$outside"/* "$tmptarget"/* "$live/.git/hooks/pre-commit"
echo "== milliseconds for node -e 0, 7 runs each: plain, then under sandbox-exec"
for mode in plain sandboxed; do
  times=""
  for i in 1 2 3 4 5 6 7; do
    start=$(perl -MTime::HiRes=time -e 'printf "%d", time*1000')
    if [ "$mode" = plain ]; then "$node_bin" -e 0 || true; else sandbox-exec -p "$profile" "$node_bin" -e 0 || true; fi
    end=$(perl -MTime::HiRes=time -e 'printf "%d", time*1000')
    times="$times $((end - start))"
  done
  echo "$mode:$times"
done
echo "== machine"; sw_vers; uname -m; "$node_bin" --version
