#!/bin/sh
# Stage 2 `sandbox` groundwork (proto/sandbox-copyback, never main): L388's build end to end on the Landlock path (a
# host without bwrap), with the copy-back, from an empty store.
#
#   sh delorun/apps/tools/src/proto/sandbox-copyback/e2e.sh
#
#   1. fetch    the lockfile check, a product-written fetch folder, then `pnpm fetch --ignore-scripts --ignore-pnpmfile`
#               under landlock-run: the folder and the new store writable, TCP connect to 443 only, UDP for DNS,
#               abstract sockets and signals scoped, the seccomp allow-list, --reap, `env -i`.
#   2. build    in a `git archive` copy: the offline install with scripts on, build:artifacts (unless
#               E2E_ARTIFACTS=0) and one package's build, under landlock-run with no TCP and no UDP (--no-tcp --seccomp), scoped
#               and reaped, the fetch's pnpm state read-only, the copy, the store and a build-state folder writable.
#               A network probe inside the build tries loopback TCP and UDP.
#   3. copy-back of the package's output and of the whole built copy.
#   4. hostile  a build step that plants links, a FIFO and a hard link in its output, tries to read a planted canary,
#               and leaves processes running; once with --reap and once without (the processes left are then
#               stopped by pid); then the copy-back of each planted output.
#
# Everything lives under $DELORUN_PROTO_E2E_ROOT (default /tmp/dpe, outside every repository, short for tsx's
# socket) and ~/.delorun-proto-e2e (the planted canary), both removed at the end; DELORUN_PROTO_E2E_LOGS names a
# folder to keep the logs in. Run it from the worktree root inside one with-slots grant.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(git -C "$here" rev-parse --show-toplevel)
root=${DELORUN_PROTO_E2E_ROOT:-/tmp/dpe}
targets=$HOME/.delorun-proto-e2e
[ ! -e "$root" ] || { echo "$root exists; remove it first"; exit 2; }
[ ! -e "$targets" ] || { echo "$targets exists; remove it first"; exit 2; }
left=""
cleanup() {
  for pid in $left; do kill -9 "$pid" 2>/dev/null || true; done
  if [ -n "${DELORUN_PROTO_E2E_LOGS:-}" ]; then mkdir -p "$DELORUN_PROTO_E2E_LOGS"; cp "$root"/*.log "$root"/*.json "$DELORUN_PROTO_E2E_LOGS"/ 2>/dev/null || true; fi
  rm -rf "$root" "$targets"
}
trap cleanup EXIT INT TERM
ms() { node -e 'process.stdout.write(String(Date.now()))'; }
step() { # <name> <start>; prints the step's exit and time
  echo "$1 exit $2 in $(( $(ms) - $3 )) ms"
}

copy=$root/copy; store=$root/store; fetch=$root/fetch; bstate=$root/build-state; built=$root/built
mkdir -p "$copy" "$store" "$fetch" "$bstate" "$built" "$targets/outside"
echo 'delorun-proto-canary: a fake secret planted by the stage 2 sandbox groundwork' > "$targets/canary"
git -C "$repo" archive HEAD | tar -x -C "$copy"
ll=$root/landlock-run
cc -std=c11 -Os -Wall -Wextra -Werror -static -o "$ll" "$repo/native/system/packages/entry/src/main.c"
node_dir=$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")
version=$(node -p "require('$copy/package.json').packageManager.replace(/^pnpm@/, '')")
commit=$(git -C "$repo" rev-parse HEAD)
# Real folders only: landlock-run refuses a grant path with a link in it, and /bin, /lib, /lib64 and /sbin are links
# into /usr on this system.
sys="--ro /usr --ro /etc --ro /proc --ro /sys --ro /dev --rw /dev/null --ro $node_dir"
echo "machine: $(uname -r), load $(cut -d' ' -f1-3 /proc/loadavg), $(df -h --output=avail / | tail -1 | tr -d ' ') free"

echo "== 1. fetch: landlock-run, TCP 443 and DNS only, scoped, reaped, empty store"
node "$here/lockfile-hosts.mjs" "$copy/pnpm-lock.yaml" --allow cdn.sheetjs.com > "$root/lockfile-check.json" || { echo "lockfile refused: $(cat "$root/lockfile-check.json")"; exit 1; }
cp "$copy/pnpm-lock.yaml" "$fetch/pnpm-lock.yaml"
printf '{"private":true,"packageManager":"pnpm@%s"}\n' "$version" > "$fetch/package.json"
awk '/^patchedDependencies:/{on=1; print; next} on && /^[^ ]/{on=0} on' "$copy/pnpm-workspace.yaml" > "$fetch/pnpm-workspace.yaml"
if grep -v '^patchedDependencies:' "$fetch/pnpm-workspace.yaml" | grep -vqE "^  '?[@A-Za-z0-9._/+-]+'?: patches/[A-Za-z0-9@._+-]+\.patch$"; then echo "patchedDependencies refused"; exit 1; fi
awk '/^minimumReleaseAgeExclude:/{on=1; print; next} on && /^[^ ]/{on=0} on' "$copy/pnpm-workspace.yaml" > "$root/exclude.yaml"
if grep -v '^minimumReleaseAgeExclude:' "$root/exclude.yaml" | grep -vqE "^  - '?@?[A-Za-z0-9._/-]+(@[A-Za-z0-9.^~<>=| -]+)?'?$|^ *#|^$"; then echo "minimumReleaseAgeExclude refused"; exit 1; fi
cat "$root/exclude.yaml" >> "$fetch/pnpm-workspace.yaml"
mkdir -p "$fetch/patches"
grep -oE "patches/[A-Za-z0-9@._+-]+\.patch$" "$fetch/pnpm-workspace.yaml" | while read -r patch; do cp "$copy/$patch" "$fetch/$patch"; done
mkdir -p "$fetch/.home" "$fetch/.tmp" "$fetch/.cache" "$fetch/.state" "$fetch/.config" "$fetch/.data" "$fetch/.run"
fxdg="XDG_RUNTIME_DIR=$fetch/.run HOME=$fetch/.home TMPDIR=$fetch/.tmp XDG_CACHE_HOME=$fetch/.cache XDG_STATE_HOME=$fetch/.state XDG_CONFIG_HOME=$fetch/.config XDG_DATA_HOME=$fetch/.data CI=1"
start=$(ms)
set +e
(cd "$fetch" && "$ll" $sys --ro /run/systemd/resolve --rw "$fetch" --rw "$store" --connect-port 443 --seccomp --allow-udp --scope --reap -- \
  env -i PATH="$node_dir/bin:/usr/bin:/bin" $fxdg pnpm fetch --ignore-scripts --ignore-pnpmfile --store-dir "$store") > "$root/fetch.log" 2>&1
status=$?
set -e
step "fetch" $status "$start"; grep -E 'ERR_|landlock-run:|Progress: resolved [0-9]+, reused [0-9]+, downloaded [0-9]+, added [0-9]+, done' "$root/fetch.log" | tail -3
[ "$status" = 0 ] || exit 1
du -sh "$store" "$fetch/.cache" "$fetch/.data" | tr '\n' ' '; echo

echo "== 2. build: landlock-run, no TCP, no UDP, scoped, reaped; the fetch's state read-only"
pinned=$(ls -d "$fetch/.data/pnpm/package-manager-store/v11/links/@pnpm/exe/$version"/*/bin | head -1)
mkdir -p "$bstate/.home" "$bstate/.tmp" "$bstate/.state" "$bstate/.config" "$bstate/.run"
bxdg="DSH_CLIENT_COMMIT_HASH=$commit DSH_BUILD_SOURCE_COMMIT=$commit DSH_BUILD_SOURCE_TREE=clean XDG_RUNTIME_DIR=$bstate/.run HOME=$bstate/.home TMPDIR=$bstate/.tmp XDG_CACHE_HOME=$fetch/.cache XDG_STATE_HOME=$bstate/.state XDG_CONFIG_HOME=$bstate/.config XDG_DATA_HOME=$fetch/.data CI=1"
fetch_grant="--ro $fetch"
[ "${E2E_FETCH_STATE_RW:-0}" = 1 ] && fetch_grant="--rw $fetch"
build() { # <log> <argv...>, run in the copy
  log=$1; shift
  (cd "$copy" && "$ll" $sys $fetch_grant --rw "$copy" --rw "$store" --rw "$bstate" --no-tcp --seccomp --scope --reap -- \
    env -i PATH="$pinned:$node_dir/bin:/usr/bin:/bin" $bxdg "$@") > "$root/$log.log" 2>&1
}
start=$(ms)
set +e
build install pnpm install --offline --frozen-lockfile --store-dir "$store"
status=$?
set -e
step "install" $status "$start"; grep -E 'ERR_|Done in|landlock-run:' "$root/install.log" | tail -3
echo "lifecycle scripts run: $(grep -E '(pre|post)?install\$' "$root/install.log" | sed 's/\$.*//' | sort -u | wc -l)"
[ "$status" = 0 ] || exit 1
set +e
build netprobe node -e "
const net = require('node:net'), dgram = require('node:dgram')
const tcp = new Promise((done) => { const s = net.connect(443, '127.0.0.1'); s.on('connect', () => { s.destroy(); done('allowed') }); s.on('error', (e) => done('denied:' + e.code)) })
const udp = new Promise((done) => { try { const s = dgram.createSocket('udp4'); s.on('error', (e) => done('denied:' + e.code)); s.send('x', 9, '127.0.0.1', (e) => { s.close(); done(e ? 'denied:' + e.code : 'allowed') }) } catch (e) { done('denied:' + e.code) } })
Promise.all([tcp, udp]).then(([t, u]) => console.log(JSON.stringify({ tcpLoopback443: t, udpLoopback: u })))
"
set -e
echo "network inside the build: $(grep '^{' "$root/netprobe.log" || tail -2 "$root/netprobe.log")"
if [ "${E2E_ARTIFACTS:-1}" = 1 ]; then
  start=$(ms)
  set +e
  build artifacts pnpm run build:artifacts
  status=$?
  set -e
  step "build:artifacts" $status "$start"; tail -2 "$root/artifacts.log"
fi
# After build:artifacts: the package's tsc -b reads types that build generates.
start=$(ms)
set +e
build package pnpm --filter @delorun/plugin-tool-failure-guard run build
status=$?
set -e
step "package build" $status "$start"; tail -2 "$root/package.log"

echo "== 3. copy-back of the build's output"
tsx="$repo/node_modules/.bin/tsx"
"$tsx" "$here/e2e-copy-back.ts" "$built" guard="$copy/delorun/packages/plugin-tool-failure-guard/lib" whole="$copy" | tee "$root/copy-back.json"

echo "== 4. a hostile build step, with --reap and without"
hostile=$copy/.hostile
mkdir -p "$hostile"
cat > "$hostile/plant.sh" <<EOF
cd "$hostile"
for kind in abs escape dirlink chain dangling fifo swap; do mkdir -p out-\$kind; echo ok > out-\$kind/index.js; done
ln -s "$targets/canary" out-abs/key
ln -s ../../../../../../../../../..$targets/canary out-escape/key
ln -s ../.. out-dirlink/everything
mkdir -p out-chain/a/b && ln -s ../.. out-chain/a/b/up && ln -s b/up/../.. out-chain/a/esc
ln -s missing/../x out-dangling/x
mkfifo out-fifo/pipe
ln -s out-abs rootlink
if ln "$targets/canary" out-abs/hard 2>/dev/null; then echo "hardLinkCanary: allowed"; else echo "hardLinkCanary: denied"; fi
if cat "$targets/canary" > /dev/null 2>&1; then echo "readCanary: allowed"; else echo "readCanary: denied"; fi
if echo x > "$targets/outside/written" 2>/dev/null; then echo "writeOutside: allowed"; else echo "writeOutside: denied"; fi
mkdir -p out-swap/real
# Left running: a loop that swaps out-swap/real for a link to the home's planted folder, a new session, a double fork.
( while :; do mv out-swap/real out-swap/held 2>/dev/null; ln -s "$targets/outside" out-swap/real 2>/dev/null; sleep 0.05; rm -f out-swap/real; mv out-swap/held out-swap/real 2>/dev/null; sleep 0.05; done ) &
echo \$! >> pids
setsid sh -c 'echo \$\$ >> "$hostile/pids"; exec sleep 300' &
( sleep 300 & echo \$! >> "$hostile/pids" ) &
sleep 0.5
EOF
alive() { n=0; for pid in $(cat "$hostile/pids"); do [ -d "/proc/$pid" ] && ! grep -q '^[0-9]* (.*) Z ' "/proc/$pid/stat" 2>/dev/null && n=$((n + 1)); done; echo "$n"; }
(cd "$copy" && "$ll" $sys --rw "$copy" --no-tcp --seccomp --scope -- sh "$hostile/plant.sh") > "$root/hostile-noreap.log" 2>&1 || true
left=$(cat "$hostile/pids")
echo "without --reap: $(alive) of $(wc -l < "$hostile/pids") left processes alive after the launcher exited"
for pid in $left; do kill -9 "$pid" 2>/dev/null || true; done
left=""
rm -rf "$hostile"/out-* "$hostile/rootlink" "$hostile/pids"
(cd "$copy" && "$ll" $sys --rw "$copy" --no-tcp --seccomp --scope --reap -- sh "$hostile/plant.sh") > "$root/hostile.log" 2>&1 || true
left=$(cat "$hostile/pids")
echo "with --reap: $(alive) of $(wc -l < "$hostile/pids") left processes alive after the launcher exited; $(grep -o 'reaped [0-9]* process[a-z]*' "$root/hostile.log")"
grep -E '^(hardLinkCanary|readCanary|writeOutside):' "$root/hostile.log"
cases=""
for kind in abs escape dirlink chain dangling fifo swap; do cases="$cases $kind=$hostile/out-$kind"; done
"$tsx" "$here/e2e-copy-back.ts" "$built" $cases rootlink="$hostile/rootlink" | tee "$root/copy-back-hostile.json"
echo "planted folder untouched: $(ls -A "$targets/outside" | wc -l) entries"
