#!/usr/bin/env python3
# Stage 1 `swap` prototype (proto/swap only): summarise proto-swap-all.sh and proto-swap-browser.sh results.
# Run 0 of each experiment is the cold swap (the first after the Host started); runs 1..n are warm, reported as a median.
# Usage: proto-swap-summary.py <results-dir>
import glob, json, os, statistics, sys

FIELDS = ['tscMs', 'bundleMs', 'placeMs', 'swapMs', 'editToLiveMs', 'loadMs', 'composerMs']

def rows(path):
    out = []
    for line in open(path):
        try: out.append(json.loads(line))
        except ValueError: pass
    return out

def fmt(v):
    return '-' if v is None else f'{v:.0f}'

for path in sorted(glob.glob(os.path.join(sys.argv[1], '*.jsonl'))):
    name = os.path.basename(path)[:-6]
    machine = open(path[:-6] + '.machine').read().split('\n') if os.path.exists(path[:-6] + '.machine') else ['', '']
    groups = {}
    for r in rows(path):
        if 'run' not in r: continue
        groups.setdefault(r.get('part', r.get('experiment')), []).append(r)
    print(f'## {name}  [{machine[0].strip()}]  [{machine[1].strip() if len(machine) > 1 else ""}]')
    for group, runs in groups.items():
        runs.sort(key=lambda r: r['run'])
        cold, warm = runs[0], runs[1:]
        parts = []
        for f in FIELDS:
            if f not in cold and not any(f in r for r in warm): continue
            values = [r[f] for r in warm if isinstance(r.get(f), (int, float))]
            missing = sum(1 for r in warm if r.get(f) is None)
            med = statistics.median(values) if values else None
            parts.append(f'{f} cold {fmt(cold.get(f))} warm {fmt(med)} (n={len(values)}{", " + str(missing) + " none" if missing else ""})')
        print(f'  {group}: ' + '; '.join(parts))
        flags = {}
        for r in runs:
            for k in ('heldStreamAborted', 'followUpCarriesNewDescription', 'pageReloaded', 'draftKept', 'serviceReplaced', 'newClass', 'oldRowStopped'):
                if k in r: flags.setdefault(k, []).append(r[k])
            if 'turn' in r: flags.setdefault('turn', []).append(r['turn'].get('reason'))
            if 'secondTurn' in r: flags.setdefault('secondTurn', []).append(r['secondTurn'].get('reason'))
            if 'toolResultErrors' in r: flags.setdefault('toolResultErrors', []).append(r['toolResultErrors'])
            if 'nodesKept' in r: flags.setdefault('nodesKept', []).append(r['nodesKept'])
            if 'domRemoved' in r: flags.setdefault('domRemoved/added', []).append(f"{r['domRemoved']}/{r['domAdded']}")
            if 'llmCopiesLoaded' in r: flags.setdefault('llmCopies', []).append(len(r['llmCopiesLoaded']))
        for k, v in flags.items():
            print(f'    {k}: {v}')
    for r in rows(path):
        if 'failed' in r: print('  FAILED:', str(r['failed'])[:300])
        if r.get('loaderExit'): print('  loader.exit() called at', fmt(r.get('at')))
        if 'inHostGraph' in r: print('  in host graph:', [u.split('/packages/')[-1] for u in r['inHostGraph']], 'of', r.get('hostGraphSize'))
