#!/usr/bin/env python3
# Stage 1 `swap` prototype (proto/swap only): summarise proto-swap-all.sh and proto-swap-browser.sh results.
# Run 0 of each experiment is the cold swap (the first after the Host started); runs 1..n are warm, reported as a median.
# Usage: proto-swap-summary.py <results-dir>
# Files named cold-<name>-<i>.jsonl are each one fresh Host (or daemon and page) whose first swap is cold; they are
# pooled per <name> into a median, minimum and maximum, with the load each run started under.
import glob, json, os, re, statistics, sys

FIELDS = ['tscMs', 'bundleMs', 'placeMs', 'swapMs', 'editToLiveMs', 'loadMs', 'composerMs']

def rows(path):
    out = []
    for line in open(path):
        try: out.append(json.loads(line))
        except ValueError: pass
    return out

def fmt(v):
    return '-' if v is None else f'{v:.0f}'

def load1(path):
    text = open(path).read() if os.path.exists(path) else ''
    match = re.search(r'load average: ([0-9.]+)', text)
    return match.group(1) if match else '?'

cold_pools = {}
for path in sorted(glob.glob(os.path.join(sys.argv[1], 'cold-*.jsonl'))):
    name = re.sub(r'-[0-9]+$', '', os.path.basename(path)[5:-6])
    first = {}
    for r in rows(path):
        if r.get('run') == 0: first.setdefault(r.get('part', r.get('experiment')), r)
    for group, r in first.items():
        cold_pools.setdefault((name, group), []).append((r, load1(path[:-6] + '.machine')))
for (name, group), runs in sorted(cold_pools.items()):
    parts = []
    for f in FIELDS:
        values = sorted(r[f] for r, _ in runs if isinstance(r.get(f), (int, float)))
        if not values: continue
        parts.append(f'{f} median {fmt(statistics.median(values))} min {fmt(values[0])} max {fmt(values[-1])} (n={len(values)})')
    print(f'## cold {name} / {group}: ' + '; '.join(parts))
    print(f'    load1 per run: {[load for _, load in runs]}')
    for k in ('turn', 'heldStreamAborted', 'pageReloaded', 'draftKept', 'nodesKept', 'toolResultErrors'):
        values = [r[k].get('reason') if k == 'turn' else r[k] for r, _ in runs if k in r]
        if values: print(f'    {k}: {values}')

for path in sorted(glob.glob(os.path.join(sys.argv[1], '*.jsonl'))):
    name = os.path.basename(path)[:-6]
    if name.startswith('cold-'): continue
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
            if 'answers' in r: flags.setdefault('restartReason', []).append([a.get('restartReason') for a in r['answers']])
            if 'rowReplaced' in r: flags.setdefault('rowReplaced', []).append(r['rowReplaced'])
            if 'answeredMs' in r: flags.setdefault('answeredMs', []).append(round(r['answeredMs']) if r['answeredMs'] is not None else None)
        for k, v in flags.items():
            print(f'    {k}: {v}')
    for r in rows(path):
        if 'failed' in r: print('  FAILED:', str(r['failed'])[:300])
        if r.get('loaderExit'): print('  loader.exit() called at', fmt(r.get('at')))
        if 'inHostGraph' in r: print('  in host graph:', [u.split('/packages/')[-1] for u in r['inHostGraph']], 'of', r.get('hostGraphSize'))
        if 'hostModules' in r:
            for k in ('hostModules', 'externals'): print(f"  {k}: {r[k]['modules']} modules in {r[k]['packageCount']} packages")
            print('  host packages:', ' '.join(r['hostModules']['packages']))
            print('  probed packages in hostModules:', r['inHostModules'])
        if 'services' in r:
            print(f"  held services: {r['count']} of {r['providersWithAnyService']} provided:", ', '.join(x['service'] for x in r['services']))
        if r.get('part') == 'guide': print('  guide:', r)
