#!/bin/sh
# Stage 1 `measure`: what each compiler adds to an install, per runtime platform.
# Usage: compiler-sizes.sh <scratch dir>. Installs each compiler alone with pnpm (the closure's version, hoisted like
# the closure's app/, install scripts off, a scratch store) for each platform, then prints, tab-separated:
# compiler, platform, files, bytes, gzip-9 bytes of a tar of node_modules (runtime archives are deflate level 9).
# Nothing it downloads is run: --ignore-scripts, and only du, find and tar read the files.
set -eu
scratch=$1
mkdir -p "$scratch"
COMPILERS="typescript@6.0.3 tsdown@0.22.2 esbuild@0.28.1 oxc-transform@0.161.0 vite@8.2.2"
PLATFORMS="linux:x64:glibc linux:arm64:glibc darwin:x64: darwin:arm64: win32:x64:"
printf 'compiler\tplatform\tfiles\tbytes\tgzip9\n'
for spec in $COMPILERS; do
  for platform in $PLATFORMS; do
    os=${platform%%:*}; rest=${platform#*:}; cpu=${rest%%:*}; libc=${rest#*:}
    dir="$scratch/$(echo "$spec" | tr '@/' '__')-$os-$cpu"
    rm -rf "$dir"; mkdir -p "$dir"
    printf '{"name":"size-probe","private":true,"dependencies":{"%s":"%s"}}\n' "${spec%@*}" "${spec##*@}" > "$dir/package.json"
    {
      echo "nodeLinker: hoisted"
      echo "storeDir: $scratch/store"
      echo "supportedArchitectures:"
      echo "  os: [$os]"
      echo "  cpu: [$cpu]"
      [ -n "$libc" ] && echo "  libc: [$libc]"
      true
    } > "$dir/pnpm-workspace.yaml"
    (cd "$dir" && pnpm install --ignore-scripts --reporter=silent > install.log 2>&1) || { printf '%s\t%s-%s\tINSTALL FAILED\n' "$spec" "$os" "$cpu"; continue; }
    files=$(find "$dir/node_modules" -type f | wc -l)
    bytes=$(du -sb --apparent-size "$dir/node_modules" | cut -f1)
    gz=$(tar -C "$dir" -cf - node_modules | gzip -9 | wc -c)
    printf '%s\t%s-%s\t%s\t%s\t%s\n' "$spec" "$os" "$cpu" "$files" "$bytes" "$gz"
  done
done
