#!/bin/sh
# Stage 1 `sandbox` prototype (proto/sandbox, never main): does a scriptless fetch, with the network, fill an EMPTY store
# and pnpm's caches so that the build's offline, scripts-on install then succeeds with no network and no home?
#
#   sh delorun/apps/tools/src/proto/sandbox/fetch-gap.sh <fetch|fetch-ignore-scripts|ignore-scripts|confined>
#
# Phase 1 (host network, no lifecycle scripts, the system pnpm, empty store, empty caches, HOME and XDG in the copy):
#   fetch                 pnpm fetch (pnpm 11 imports into the virtual store and RUNS the allowed dependency builds)
#   fetch-ignore-scripts  pnpm fetch --ignore-scripts
#   ignore-scripts        pnpm install --frozen-lockfile --ignore-scripts, then every node_modules removed
#   confined              the fetch the build policy proposes: lockfile-hosts.mjs checks the lockfile first; the fetch
#                         runs in a folder of its own holding only that lockfile, a package.json the product writes
#                         (the pinned pnpm) and a pnpm-workspace.yaml with only the checked patchedDependencies and
#                         minimumReleaseAgeExclude, plus the patches, so no agent-written .npmrc, .pnpmfile.cjs or workspace settings are read,
#                         with --ignore-scripts --ignore-pnpmfile, under bwrap (no home, no .git, the host network) and
#                         inside it landlock-net.py (TCP connect to 443 only, UDP for DNS, abstract sockets scoped).
#                         The build phases then use that folder's pnpm caches and pinned pnpm.
# Phase 2, inside `unshare -rn` (no network) and the bench's bwrap build policy (no home, the copy and the new store
# writable): pnpm install --offline --frozen-lockfile with scripts on, using the pinned pnpm phase 1 left in the copy's
# package-manager store, listing the lifecycle scripts it ran; then build:artifacts and one package's build.
# Phase 3, the same install under landlock-net.py with no connect or bind ports at all.
# It prints each phase's exit and time, and the sizes phase 1 filled. It removes nothing: `rm -rf "$root"` afterwards.
set -eu
mode=${1:?fetch or ignore-scripts}
here=$(cd "$(dirname "$0")" && pwd)
repo=$(git -C "$here" rev-parse --show-toplevel)
root=${DELORUN_PROTO_FETCH_ROOT:-/tmp/dpf}
[ ! -e "$root" ] || { echo "$root exists; remove it first"; exit 2; }
copy=$root/copy; store=$root/store
mkdir -p "$copy" "$store"
git -C "$repo" archive HEAD | tar -x -C "$copy"
mkdir -p "$copy/.home" "$copy/.tmp" "$copy/.cache" "$copy/.state" "$copy/.config" "$copy/.data"
node_dir=$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")
version=$(node -p "require('$copy/package.json').packageManager.replace(/^pnpm@/, '')")
commit=$(git -C "$repo" rev-parse HEAD)
xdg="DSH_CLIENT_COMMIT_HASH=$commit DSH_BUILD_SOURCE_COMMIT=$commit DSH_BUILD_SOURCE_TREE=clean HOME=$copy/.home TMPDIR=$copy/.tmp XDG_CACHE_HOME=$copy/.cache XDG_STATE_HOME=$copy/.state XDG_CONFIG_HOME=$copy/.config XDG_DATA_HOME=$copy/.data CI=1"
ms() { node -e 'process.stdout.write(String(Date.now()))'; }

echo "== phase 1: $mode, network on, scripts off, empty store"
start=$(ms)
cd "$copy"
set +e
if [ "$mode" = fetch ]; then
  env -i PATH="$node_dir/bin:/usr/bin:/bin" $xdg pnpm fetch --store-dir "$store" > "$root/phase1.log" 2>&1
elif [ "$mode" = confined ]; then
  fetch=$root/fetch
  mkdir -p "$fetch/.home" "$fetch/.tmp" "$fetch/.cache" "$fetch/.state" "$fetch/.config" "$fetch/.data" "$fetch/.run"
  node "$here/lockfile-hosts.mjs" "$copy/pnpm-lock.yaml" --allow cdn.sheetjs.com > "$root/lockfile-check.json" || { echo "lockfile refused: $(cat "$root/lockfile-check.json")"; exit 1; }
  echo "lockfile check: $(cat "$root/lockfile-check.json")"
  cp "$copy/pnpm-lock.yaml" "$fetch/pnpm-lock.yaml"
  printf '{"private":true,"packageManager":"pnpm@%s"}\n' "$version" > "$fetch/package.json"
  # The product's own workspace file: only the copy's patchedDependencies (pnpm applies them while fetching; a patch is
  # a diff, not code) and minimumReleaseAgeExclude, and the patch files themselves. No other setting.
  awk '/^patchedDependencies:/{on=1; print; next} on && /^[^ ]/{on=0} on' "$copy/pnpm-workspace.yaml" > "$fetch/pnpm-workspace.yaml"
  # Each line checked (fetch-hostile.sh case F): a patchedDependencies value names a file inside patches/, and a
  # minimumReleaseAgeExclude line is a list item naming a package, so no other setting can be smuggled in.
  if grep -v '^patchedDependencies:' "$fetch/pnpm-workspace.yaml" | grep -vqE "^  '?[@A-Za-z0-9._/+-]+'?: patches/[A-Za-z0-9@._+-]+\.patch$"; then
    echo "patchedDependencies: a line that is not a package naming a file in patches/"; exit 1
  fi
  # The release-age policy's exclusions change which metadata pnpm fetches (abbreviated or full); the offline build
  # verifies the same policy, so the fetch must use the same list. FETCH_POLICY=none leaves it out (the failing case).
  if [ "${FETCH_POLICY:-copy}" = copy ]; then
    awk '/^minimumReleaseAgeExclude:/{on=1; print; next} on && /^[^ ]/{on=0} on' "$copy/pnpm-workspace.yaml" > "$root/exclude.yaml"
    if grep -v '^minimumReleaseAgeExclude:' "$root/exclude.yaml" | grep -vqE "^  - '?@?[A-Za-z0-9._/-]+(@[A-Za-z0-9.^~<>=| -]+)?'?$|^ *#|^$"; then
      echo "minimumReleaseAgeExclude: a line that is not a package name"; exit 1
    fi
    cat "$root/exclude.yaml" >> "$fetch/pnpm-workspace.yaml"
  fi
  mkdir -p "$fetch/patches"
  grep -oE "patches/[A-Za-z0-9@._+-]+\.patch$" "$fetch/pnpm-workspace.yaml" | while read -r patch; do cp "$copy/$patch" "$fetch/$patch"; done
  echo "fetch folder: $(ls "$fetch" | tr '\n' ' ')+ $(ls "$fetch/patches" | wc -l) patches"
  # pnpm keeps its store-operation locks under XDG_RUNTIME_DIR (on the host /run/user/<uid>), else the temporary folder.
  fxdg="XDG_RUNTIME_DIR=$fetch/.run HOME=$fetch/.home TMPDIR=$fetch/.tmp XDG_CACHE_HOME=$fetch/.cache XDG_STATE_HOME=$fetch/.state XDG_CONFIG_HOME=$fetch/.config XDG_DATA_HOME=$fetch/.data CI=1"
  fro=""; lro=""
  for path in /usr /bin /lib /lib64 /sbin /etc /run/systemd/resolve; do [ -e "$path" ] && fro="$fro --ro-bind $path $path"; done
  # /sys is not mounted inside this bwrap, so it is not granted.
  for path in /usr /bin /lib /lib64 /sbin /etc /run/systemd/resolve /proc /dev "$node_dir" "$here"; do [ -e "$path" ] && lro="$lro --ro $path"; done
  bwrap --die-with-parent --unshare-pid --unshare-ipc --unshare-uts --new-session $fro --proc /proc --dev /dev --tmpfs /tmp \
    --ro-bind "$node_dir" "$node_dir" --ro-bind "$here" "$here" --bind "$store" "$store" --bind "$fetch" "$fetch" --chdir "$fetch" \
    python3 "$here/landlock-net.py" $lro --rw "$fetch" --rw "$store" --rw /dev/null --connect-port 443 --allow-udp -- \
    env -i PATH="$node_dir/bin:/usr/bin:/bin" $fxdg pnpm fetch --ignore-scripts --ignore-pnpmfile --store-dir "$store" > "$root/phase1.log" 2>&1
elif [ "$mode" = fetch-ignore-scripts ]; then
  env -i PATH="$node_dir/bin:/usr/bin:/bin" $xdg pnpm fetch --ignore-scripts --store-dir "$store" > "$root/phase1.log" 2>&1
else
  env -i PATH="$node_dir/bin:/usr/bin:/bin" $xdg pnpm install --frozen-lockfile --ignore-scripts --store-dir "$store" > "$root/phase1.log" 2>&1
fi
status=$?
set -e
echo "phase 1 exit $status in $(( $(ms) - start )) ms"; tail -3 "$root/phase1.log"
echo "phase 1 lifecycle scripts run:"; grep -E '(pre|post)?install\$' "$root/phase1.log" | sed 's/\$.*//' | sort -u || echo "  none"
[ "$status" = 0 ] || exit 1
find "$copy" -path "$copy/.*" -prune -o -name node_modules -type d -prune -exec rm -rf {} +
state=$copy
if [ "$mode" = confined ]; then
  # The build uses the pnpm state the confined fetch left, in its own folder.
  state=$fetch
  xdg="DSH_CLIENT_COMMIT_HASH=$commit DSH_BUILD_SOURCE_COMMIT=$commit DSH_BUILD_SOURCE_TREE=clean HOME=$copy/.home TMPDIR=$copy/.tmp XDG_CACHE_HOME=$fetch/.cache XDG_STATE_HOME=$copy/.state XDG_CONFIG_HOME=$copy/.config XDG_DATA_HOME=$fetch/.data CI=1"
fi
du -sh "$store" "$state/.cache/pnpm" "$state/.data/pnpm" 2>/dev/null || true
pinned=$(ls -d "$state/.data/pnpm/package-manager-store/v11/links/@pnpm/exe/$version"/*/bin 2>/dev/null | head -1)
[ -n "$pinned" ] || { echo "phase 1 left no pinned pnpm $version in the copy's package-manager store"; exit 1; }

ro=""
for path in /usr /bin /lib /lib64 /sbin /etc; do [ -e "$path" ] && ro="$ro --ro-bind $path $path"; done
extra=""; [ "$state" = "$copy" ] || extra="--bind $state $state"
policy="bwrap --die-with-parent --unshare-pid --unshare-net --unshare-ipc --unshare-uts --new-session $ro --proc /proc --dev /dev --tmpfs /tmp --ro-bind $node_dir $node_dir --bind $store $store --bind $copy $copy $extra --chdir $copy"
inner="env -i PATH=$pinned:$node_dir/bin:/usr/bin:/bin $xdg"

echo "== phase 2: offline install, scripts on, no network, bwrap build policy"
start=$(ms)
set +e
unshare -rn sh -c "ip link set lo up && $policy $inner pnpm install --offline --frozen-lockfile --store-dir $store" > "$root/phase2.log" 2>&1
status=$?
set -e
echo "phase 2 install exit $status in $(( $(ms) - start )) ms"; grep -E 'ERR_|Done in' "$root/phase2.log" | tail -3
echo "phase 2 lifecycle scripts run:"; grep -E '(pre|post)?install\$' "$root/phase2.log" | sed 's/\$.*//' | sort -u || echo "  none"
if [ "$status" = 0 ]; then
  start=$(ms)
  set +e
  unshare -rn sh -c "ip link set lo up && $policy $inner pnpm run build:artifacts" > "$root/phase2-artifacts.log" 2>&1
  status=$?
  set -e
  echo "phase 2 build:artifacts exit $status in $(( $(ms) - start )) ms"; tail -2 "$root/phase2-artifacts.log"
fi
if [ "$status" = 0 ]; then
  start=$(ms)
  set +e
  unshare -rn sh -c "ip link set lo up && $policy $inner pnpm --filter @delorun/plugin-tool-failure-guard run build" > "$root/phase2-build.log" 2>&1
  status=$?
  set -e
  echo "phase 2 build exit $status in $(( $(ms) - start )) ms"; tail -2 "$root/phase2-build.log"
fi

echo "== phase 3: the same install under landlock-net.py with no connect or bind ports"
find "$copy" -path "$copy/.*" -prune -o -name node_modules -type d -prune -exec rm -rf {} +
lro3=""
for path in /usr /bin /lib /lib64 /sbin /etc /proc /sys /dev "$node_dir"; do [ -e "$path" ] && lro3="$lro3 --ro $path"; done
start=$(ms)
set +e
lrw="--rw $copy --rw $store"; [ "$state" = "$copy" ] || lrw="$lrw --rw $state"
unshare -rn sh -c "ip link set lo up && cd $copy && python3 $here/landlock-net.py $lro3 $lrw --rw /dev/null -- $inner pnpm install --offline --frozen-lockfile --store-dir $store" > "$root/phase3.log" 2>&1
status=$?
set -e
echo "phase 3 install exit $status in $(( $(ms) - start )) ms"; grep -E 'ERR_|Done in|landlock-net' "$root/phase3.log" | tail -3
