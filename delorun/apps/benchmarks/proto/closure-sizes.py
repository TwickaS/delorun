#!/usr/bin/env python3
"""Stage 1 `measure`: break a runtime closure's size down.

Usage: closure-sizes.py <signed files.json | closure directory>
Prints files and bytes in total, per top-level entry, per package group under app/node_modules
(@deepseek-ai, @delorun, third-party), and by kind of file (TypeScript source, source maps, declarations,
JavaScript, native binaries, other), so a reader can see what a compiler-free install carries that it does not run.
"""
import json, os, sys
from collections import defaultdict

def entries(source):
    if os.path.isdir(source):
        for top, _, files in os.walk(source):
            for name in files:
                path = os.path.join(top, name)
                if os.path.islink(path):
                    continue
                yield os.path.relpath(path, source), os.path.getsize(path)
    else:
        for entry in json.load(open(source))['signed']['files']:
            yield entry['path'], entry['length']

def kind(path):
    name = path.rsplit('/', 1)[-1]
    if name.endswith('.d.ts') or name.endswith('.d.mts') or name.endswith('.d.cts') or name.endswith('.d.ts.map'):
        return 'declarations'
    if name.endswith('.map'):
        return 'source maps'
    if name.endswith('.ts') or name.endswith('.tsx') or name.endswith('.mts') or name.endswith('.cts'):
        return 'TypeScript source'
    if name.endswith('.js') or name.endswith('.mjs') or name.endswith('.cjs'):
        return 'JavaScript'
    if name.endswith('.node') or name.endswith('.wasm') or path == 'node/bin/node':
        return 'native or wasm'
    return 'other'

def group(path):
    parts = path.split('/')
    if parts[0] != 'app' or len(parts) < 3 or parts[1] != 'node_modules':
        return parts[0]
    scope = parts[2]
    if scope == '@deepseek-ai':
        return 'app: @deepseek-ai (upstream)'
    if scope == '@delorun':
        return 'app: @delorun'
    return 'app: third-party'

totals = defaultdict(lambda: [0, 0])
for path, length in entries(sys.argv[1]):
    for key in ('total', 'top: ' + path.split('/')[0], 'group: ' + group(path), 'kind: ' + kind(path)):
        totals[key][0] += 1
        totals[key][1] += length
for key in sorted(totals, key=lambda k: (k.split(':')[0] != 'total', k.split(':')[0], -totals[k][1])):
    files, size = totals[key]
    print(f'{key}\t{files}\t{size}\t{size / 1048576:.1f} MiB')
