#!/bin/sh
# Stage 1 `measure`: prepare the edit-live suite's plugins as a person has them after `delorun plugin new` and
# `pnpm install`. Usage, from the repository root, with the network on (it installs from the npm registry):
#   sh delorun/apps/benchmarks/proto/prepare-plugins.sh <runtime archive .tar.gz> [<installed version, default 0.1.0>]
# The benchmark re-stamps its base closure as release 0.1.0 before installing it, while the archive's own CLI is
# 0.0.0-bench.0, so the scaffold's engines.delorun is set to the range `delorun plugin new` writes on the installed
# release (^<version>-0), as a person scaffolding on that release gets.
# It unpacks the measured release's runtime into .proto/runtime, scaffolds measure-tool (kind tool) and measure-ui
# (kind ui) with that runtime's CLI in an empty scratch home, and installs each with the runtime's own pnpm into
# .proto/plugin-store. The suite then uses .proto/plugin-templates/<name> in place.
set -eu
archive=$1
installed=${2:-0.1.0}
root=$(pwd)
proto="$root/.proto"
runtime="$proto/runtime"
templates="$proto/plugin-templates"
scratch_home="$proto/scaffold-home"
rm -rf "$runtime" "$templates" "$scratch_home"
mkdir -p "$runtime" "$templates" "$scratch_home/.delorun"
tar -xzf "$archive" -C "$runtime"
node="$runtime/node/bin/node"
pnpm_bin=$("$node" -e "const b=require('$runtime/pnpm/package.json').bin; console.log(typeof b === 'string' ? b : b.pnpm)")
for kind in tool ui; do
  env -i PATH=/usr/bin:/bin HOME="$scratch_home" DSH_HOME="$scratch_home/.delorun" DELORUN_HOME="$scratch_home/.delorun" DELORUN_PROFILE=default \
    "$node" "$runtime/app/node_modules/@delorun/cli/src/bin.js" plugin new "measure-$kind" --kind "$kind" --dir "$templates/measure-$kind" > /dev/null
  "$node" -e "const f='$templates/measure-$kind/package.json', fs=require('fs'), p=JSON.parse(fs.readFileSync(f,'utf8')); p.engines.delorun='^$installed-0'; fs.writeFileSync(f, JSON.stringify(p, null, 2)+'\\n')"
  (cd "$templates/measure-$kind" && PATH="$runtime/node/bin:/usr/bin:/bin" "$node" "$runtime/pnpm/$pnpm_bin" install --store-dir "$proto/plugin-store" --reporter=append-only > install.log 2>&1)
  echo "measure-$kind: $(tail -1 "$templates/measure-$kind/install.log")"
done
rm -rf "$scratch_home"
