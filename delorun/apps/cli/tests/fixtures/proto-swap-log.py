#!/usr/bin/env python3
# Stage 1 `swap` prototype (proto/swap only): print a throwaway home's Host log from the last start of one experiment.
# Usage: proto-swap-log.py <home.log> <experiment> <source|built>
import sys, json
# print the Host log lines after the last start of an experiment+mode, minus stdout echoes and known noise
path, exp, mode = sys.argv[1:4]
lines = open(path).read().splitlines()
start = 0
for i, l in enumerate(lines):
    if f'\\"experiment\\":\\"{exp}\\",\\"mode\\":\\"{mode}\\",\\"started' in l: start = i
for l in lines[start:]:
    try: r = json.loads(l)
    except Exception: continue
    if r.get('logger') == 'stdout' or 'spill-local' in r.get('msg','') or 'model listing' in r.get('msg',''): continue
    print(r.get('level'), r.get('logger'), r.get('msg','')[:400])
