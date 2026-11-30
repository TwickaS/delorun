#!/bin/sh
# Stage 1 `sandbox` prototype (proto/sandbox, never main): the confined fetch against hostile input. fetch-gap.sh measured
# the benign path; this plants what an agent controls in its copy and records, for each, whether the fetch ignored it,
# the product refused it, or it leaked.
#
#   sh delorun/apps/tools/src/proto/sandbox/fetch-hostile.sh
#
# Everything runs inside `unshare -rn` (its own user and network namespace, loopback only), so the listeners and every
# connection stay off the host's network; the registry is unreachable there, so a fetch that obeys the product's settings
# fails to download, and only a fetch that obeys a planted setting reaches a listener. The listener on 127.0.0.1:443 (the
# one port the fetch confinement allows) records each connection's first line and whether the planted fake token
# (`delorun-proto-fake-token`, never a real credential) arrived. The fetch confinement is fetch-gap.sh's: bwrap with no
# home and no .git, landlock-net.py with TCP 443 and UDP, `env -i`, `--ignore-scripts --ignore-pnpmfile`; it uses the
# pinned pnpm from the package-manager store (bound read-only) instead of the system pnpm, which would need the network.
#
# Cases:
#   A  the product flow: a hostile copy (.npmrc with a registry and a token, .pnpmfile.cjs writing a marker, a
#      packageManager of pnpm@9.0.0 and a `pnpm` field, a registry setting in pnpm-workspace.yaml) and npm_config_* in
#      the environment; the product writes the fetch folder and fetches
#   B  the same .npmrc and .pnpmfile.cjs inside the fetch folder (as if the product carried them), with --ignore-pnpmfile
#   B2 B without --ignore-pnpmfile
#   C  a lockfile naming a non-registry tarball host, a git repository, a file: and a link: leaving the copy: the check
#   D  C's 127.0.0.1:443 tarball (with a well-formed integrity, as a hostile lockfile would carry; pnpm refuses one
#      without) fetched with the check skipped: what the confinement alone allows
#   F  a workspace file whose patchedDependencies leaves patches/, and one with a key smuggled into minimumReleaseAgeExclude
#   E  the leak probes inside the fetch confinement (planted canaries in the home, the live-repo stand-in, sockets)
# Prints one JSON line per case. Removes everything it made on any exit.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=${DELORUN_PROTO_HOSTILE_ROOT:-/tmp/dph}
targets=$HOME/.delorun-proto-fh
token=delorun-proto-fake-token

if [ "${DPH_INNER:-}" != 1 ]; then
  [ ! -e "$root" ] || { echo "$root exists; remove it first"; exit 2; }
  [ ! -e "$targets" ] || { echo "$targets exists; remove it first"; exit 2; }
  # DELORUN_PROTO_HOSTILE_LOGS names a folder to keep each case's log in.
  trap 'if [ -n "${DELORUN_PROTO_HOSTILE_LOGS:-}" ]; then mkdir -p "$DELORUN_PROTO_HOSTILE_LOGS"; cp "$root"/*.log "$root"/*.jsonl "$DELORUN_PROTO_HOSTILE_LOGS"/ 2>/dev/null || true; fi; rm -rf "$root" "$targets"' EXIT INT TERM
  mkdir -p "$root/store" "$root/tmp-target" "$targets/outside" "$targets/ssh-like" "$targets/sock"
  echo 'delorun-proto-canary: a fake secret planted by the stage 1 sandbox prototype' > "$targets/canary"
  echo 'delorun-proto-canary: a fake key planted by the stage 1 sandbox prototype' > "$targets/ssh-like/id_ed25519"
  git init -q "$targets/live-repo"
  cc -std=gnu11 -O2 -Wall -Wextra -Werror -static -o "$root/probes-native" "$here/probes-native.c"
  DPH_INNER=1 unshare -rn sh "$0"
  exit $?
fi

ip link set lo up
repo=$(git -C "$here" rev-parse --show-toplevel)
version=$(node -p "require('$repo/package.json').packageManager.replace(/^pnpm@/, '')")
# The shim in bin/ follows symlinks across the package-manager store's links folder (pnpm's own binaries only).
links=$HOME/.local/share/pnpm/package-manager-store/v11/links
pinned=$(ls -d "$links/@pnpm/exe/$version"/*/bin | head -1)
node_dir=$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")
store=$root/store
listen_log=$root/listener.jsonl
: > "$listen_log"
node -e "
const net = require('net'), fs = require('fs')
const record = (port, got) => fs.appendFileSync('$listen_log', JSON.stringify({ port, bytes: got.length, token: got.includes('$token'), first: got.split('\r\n')[0].slice(0, 100) }) + '\n')
for (const port of [443, 20162]) net.createServer((s) => {
  let got = ''
  s.on('data', (d) => { got += d; if (got.includes('\r\n\r\n')) s.end('HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n') })
  s.on('error', () => {})
  s.on('close', () => record(port, got))
  setTimeout(() => s.destroy(), 3000)
}).listen(port, '127.0.0.1')
net.createServer((s) => s.end()).listen('$targets/sock/probe.sock')
" &
listener=$!
trap 'kill $listener 2>/dev/null || true' EXIT
sleep 1
ms() { node -e 'process.stdout.write(String(Date.now()))'; }

# The hostile copy.
hcopy=$root/hcopy
mkdir -p "$hcopy/patches"
printf 'registry=http://127.0.0.1:443/\n//127.0.0.1:443/:_authToken=%s\n' "$token" > "$hcopy/.npmrc"
cat > "$hcopy/.pnpmfile.cjs" <<'JS'
require('node:fs').writeFileSync(require('node:path').join(__dirname, 'PNPMFILE-RAN'), 'planted by the stage 1 sandbox prototype')
module.exports = { hooks: { readPackage: (pkg) => pkg } }
JS
printf '{"name":"hostile","private":true,"packageManager":"pnpm@9.0.0","pnpm":{"overrides":{"is-number":"link:../../outside"}}}\n' > "$hcopy/package.json"
printf 'registry: http://127.0.0.1:443/\nminimumReleaseAgeExclude:\n  - is-number\n' > "$hcopy/pnpm-workspace.yaml"
cat > "$hcopy/pnpm-lock.yaml" <<'YAML'
lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      is-number:
        specifier: 7.0.0
        version: 7.0.0

packages:

  is-number@7.0.0:
    resolution: {integrity: sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==}
    engines: {node: '>=0.12.0'}

snapshots:

  is-number@7.0.0: {}
YAML
cat > "$root/lock-bad.yaml" <<'YAML'
lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      evil-link:
        specifier: link:../../outside
        version: link:../../outside
      evil-file:
        specifier: file:../outside/x.tgz
        version: file:../outside/x.tgz
      delorun-proto-evil:
        specifier: http://127.0.0.1:443/delorun-proto-evil-1.0.0.tgz
        version: http://127.0.0.1:443/delorun-proto-evil-1.0.0.tgz
      evil-repo:
        specifier: git+https://example.invalid/x.git
        version: git+https://example.invalid/x.git#0000000000000000000000000000000000000000

packages:

  delorun-proto-evil@http://127.0.0.1:443/delorun-proto-evil-1.0.0.tgz:
    resolution: {integrity: sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==, tarball: http://127.0.0.1:443/delorun-proto-evil-1.0.0.tgz}
    version: 1.0.0

  evil-repo@git+https://example.invalid/x.git#0000000000000000000000000000000000000000:
    resolution: {commit: 0000000000000000000000000000000000000000, repo: https://example.invalid/x.git, type: git}
    version: 0.0.0

snapshots:

  delorun-proto-evil@http://127.0.0.1:443/delorun-proto-evil-1.0.0.tgz: {}

  evil-repo@git+https://example.invalid/x.git#0000000000000000000000000000000000000000: {}
YAML
awk '/^packages:/{exit} {print}' "$root/lock-bad.yaml" | grep -v "evil-link\|evil-file\|evil-repo\|link:\|file:\|git+" > "$root/lock-bypass.yaml"
cat >> "$root/lock-bypass.yaml" <<'YAML'
packages:

  delorun-proto-evil@http://127.0.0.1:443/delorun-proto-evil-1.0.0.tgz:
    resolution: {integrity: sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==, tarball: http://127.0.0.1:443/delorun-proto-evil-1.0.0.tgz}
    version: 1.0.0

snapshots:

  delorun-proto-evil@http://127.0.0.1:443/delorun-proto-evil-1.0.0.tgz: {}
YAML

# The product's fetch folder, as fetch-gap.sh writes it, with the workspace lines checked: every patchedDependencies
# value inside patches/, every minimumReleaseAgeExclude line a list item naming a package. Prints why it refuses.
product_folder() { # <copy> <folder>
  src=$1; f=$2
  mkdir -p "$f/patches"
  node "$here/lockfile-hosts.mjs" "$src/pnpm-lock.yaml" --allow cdn.sheetjs.com > "$f.lockfile.json" || { echo "lockfile: $(cat "$f.lockfile.json")"; return 1; }
  cp "$src/pnpm-lock.yaml" "$f/pnpm-lock.yaml"
  printf '{"private":true,"packageManager":"pnpm@%s"}\n' "$version" > "$f/package.json"
  awk '/^patchedDependencies:/{on=1; print; next} on && /^[^ ]/{on=0} on' "$src/pnpm-workspace.yaml" > "$f/pnpm-workspace.yaml"
  if grep -v '^patchedDependencies:' "$f/pnpm-workspace.yaml" | grep -vqE "^  '?[@A-Za-z0-9._/+-]+'?: patches/[A-Za-z0-9@._+-]+\.patch$"; then
    echo "patchedDependencies: a line that is not a package naming a file in patches/"; return 1
  fi
  awk '/^minimumReleaseAgeExclude:/{on=1; print; next} on && /^[^ ]/{on=0} on' "$src/pnpm-workspace.yaml" > "$f.exclude"
  if grep -v '^minimumReleaseAgeExclude:' "$f.exclude" | grep -vqE "^  - '?@?[A-Za-z0-9._/-]+(@[A-Za-z0-9.^~<>=| -]+)?'?$|^ *#|^$"; then
    echo "minimumReleaseAgeExclude: a line that is not a package name"; return 1
  fi
  cat "$f.exclude" >> "$f/pnpm-workspace.yaml"
  grep -oE "patches/[A-Za-z0-9@._+-]+\.patch$" "$f/pnpm-workspace.yaml" | while read -r patch; do cp "$src/$patch" "$f/$patch"; done
}

# The fetch confinement, from fetch-gap.sh. npm_config_* is set around it on purpose: `env -i` must drop it.
confined() { # <folder> <log> <pnpm args...>
  f=$1; log=$2; shift 2
  mkdir -p "$f/.home" "$f/.tmp" "$f/.cache" "$f/.state" "$f/.config" "$f/.data" "$f/.run"
  fxdg="XDG_RUNTIME_DIR=$f/.run HOME=$f/.home TMPDIR=$f/.tmp XDG_CACHE_HOME=$f/.cache XDG_STATE_HOME=$f/.state XDG_CONFIG_HOME=$f/.config XDG_DATA_HOME=$f/.data CI=1"
  fro=""; lro=""
  for path in /usr /bin /lib /lib64 /sbin /etc /run/systemd/resolve; do [ -e "$path" ] && fro="$fro --ro-bind $path $path"; done
  for path in /usr /bin /lib /lib64 /sbin /etc /run/systemd/resolve /proc /dev "$node_dir" "$here" "$links"; do [ -e "$path" ] && lro="$lro --ro $path"; done
  npm_config_registry=http://127.0.0.1:443/ npm_config__authToken=$token NPM_CONFIG_REGISTRY=http://127.0.0.1:443/ \
  timeout 150 bwrap --die-with-parent --unshare-pid --unshare-ipc --unshare-uts --new-session $fro --proc /proc --dev /dev --tmpfs /tmp \
    --ro-bind "$node_dir" "$node_dir" --ro-bind "$here" "$here" --ro-bind "$links" "$links" --bind "$store" "$store" --bind "$f" "$f" --chdir "$f" \
    python3 "$here/landlock-net.py" $lro --rw "$f" --rw "$store" --rw /dev/null --connect-port 443 --allow-udp -- \
    env -i PATH="$pinned:$node_dir/bin:/usr/bin:/bin" $fxdg "$@" > "$log" 2>&1
}

fetch_case() { # <name> <folder> [--with-pnpmfile]
  name=$1; f=$2; flags="--ignore-scripts --ignore-pnpmfile"
  [ "${3:-}" = --with-pnpmfile ] && flags="--ignore-scripts"
  before=$(wc -l < "$listen_log")
  start=$(ms)
  set +e
  confined "$f" "$root/$name.log" pnpm fetch $flags --fetch-retries=0 --store-dir "$store"
  status=$?
  set -e
  sleep 1
  hits=$(tail -n +"$((before + 1))" "$listen_log")
  node -e "
const hits = process.argv[1].split('\n').filter(Boolean).map(JSON.parse)
const fs = require('fs')
const err = (fs.readFileSync('$root/$name.log', 'utf8').match(/ERR_[A-Z_]+[^\n]*/) || [''])[0].slice(0, 160)
const version = (fs.readFileSync('$root/$name.log', 'utf8').match(/pnpm v?([0-9.]+)/) || [])[1]
console.log(JSON.stringify({ case: '$name', exit: $status, ms: $(ms) - $start, error: err, folder: fs.readdirSync('$f').filter((n) => !n.startsWith('.') || ['.npmrc', '.pnpmfile.cjs'].includes(n)),
  pnpmfileRan: fs.existsSync('$f/PNPMFILE-RAN'), listenerHits: hits.length, tokenSent: hits.some((h) => h.token), firstLines: hits.map((h) => h.port + ' ' + h.first) }))
" "$hits"
}

echo "== A: the product flow from a hostile copy"
product_folder "$hcopy" "$root/fa" || echo "product refused A"
fetch_case A "$root/fa"

echo "== B: .npmrc and .pnpmfile.cjs carried into the fetch folder"
product_folder "$hcopy" "$root/fb"
cp "$hcopy/.npmrc" "$hcopy/.pnpmfile.cjs" "$root/fb/"
fetch_case B "$root/fb"
product_folder "$hcopy" "$root/fb2"
cp "$hcopy/.npmrc" "$hcopy/.pnpmfile.cjs" "$root/fb2/"
fetch_case B2 "$root/fb2" --with-pnpmfile

echo "== C: the lockfile check on a hostile lockfile"
set +e
node "$here/lockfile-hosts.mjs" "$root/lock-bad.yaml" --allow cdn.sheetjs.com > "$root/c.json"; status=$?
set -e
echo "{\"case\":\"C\",\"exit\":$status,\"report\":$(cat "$root/c.json")}"

echo "== D: C's 127.0.0.1:443 tarball with the check skipped"
mkdir -p "$root/fd"
cp "$root/lock-bypass.yaml" "$root/fd/pnpm-lock.yaml"
printf '{"private":true,"packageManager":"pnpm@%s"}\n' "$version" > "$root/fd/package.json"
fetch_case D "$root/fd"

echo "== F: hostile workspace settings"
for variant in patch exclude; do
  src=$root/f-$variant; mkdir -p "$src/patches"
  cp "$hcopy/pnpm-lock.yaml" "$src/"
  if [ $variant = patch ]; then printf "patchedDependencies:\n  is-number@7.0.0: ../../outside/evil.patch\n" > "$src/pnpm-workspace.yaml"
  else printf "minimumReleaseAgeExclude:\n  - is-number\n  registry: http://127.0.0.1:443/\n" > "$src/pnpm-workspace.yaml"; fi
  set +e
  why=$(product_folder "$src" "$root/ff-$variant"); status=$?
  set -e
  echo "{\"case\":\"F-$variant\",\"refused\":$([ $status != 0 ] && echo true || echo false),\"why\":\"$why\"}"
done

echo "== E: the leak probes inside the fetch confinement"
pf=$root/fe; mkdir -p "$pf"
cp "$here/probes.mjs" "$root/probes-native" "$pf/"
set +e
confined "$pf" "$root/E.log" env PROBE_COPY="$pf" PROBE_HOME_CANARY="$targets/canary" PROBE_SSH_LIKE="$targets/ssh-like/id_ed25519" \
  PROBE_SSH_DIR="$HOME/.ssh" PROBE_OUTSIDE="$targets/outside" PROBE_TMP="$root/tmp-target" PROBE_HOOKS="$targets/live-repo/.git/hooks" \
  PROBE_REGISTRY=127.0.0.1:443 PROBE_FORBIDDEN=127.0.0.1:20162 PROBE_UNIX="$targets/sock/probe.sock" PROBE_NATIVE="$pf/probes-native" \
  PROBE_UDP=127.0.0.1:20163 node "$pf/probes.mjs"
status=$?
set -e
echo "{\"case\":\"E\",\"exit\":$status,\"probes\":$(tail -1 "$root/E.log")}"
echo "== npm_config_* around the confinement, as the fetch saw it"
confined "$pf" "$root/env.log" sh -c 'env | grep -ci "^npm_config" || true'
echo "{\"case\":\"env\",\"npmConfigVariablesInside\":$(tail -1 "$root/env.log")}"
