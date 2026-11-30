#!/usr/bin/env python3
"""Stage 1 `measure`: print a benchmark results file (pnpm run benchmark:delorun -- --out) as Markdown tables.

Usage: python3 -I delorun/apps/benchmarks/proto/results-table.py <results.json>...
One table per suite and scenario: each phase's median, min, max and n, in milliseconds or seconds, then the machine
and its load as the run recorded them, and any failures.
"""
import json
import sys


def fmt(ms):
    if ms is None:
        return '-'
    return f'{ms / 1000:.1f} s' if ms >= 10_000 else f'{round(ms):,} ms'


for path in sys.argv[1:]:
    with open(path, encoding='utf-8') as handle:
        result = json.load(handle)
    print(f'<!-- {path}: commit {result.get("commit")}, started {result.get("startedAt")} -->')
    print(f'Machine: {json.dumps(result.get("machine"))}; load: {json.dumps(result.get("load"))}')
    print()
    for suite in result['suites']:
        for scenario in suite['scenarios']:
            print(f'**{suite["suite"]} / {scenario["scenario"]}** ({scenario.get("completed")} completed)')
            print()
            print('| Item | Median | Min | Max | n |')
            print('|---|---:|---:|---:|---:|')
            for phase in scenario['phases']:
                summary = phase['summary']
                if summary['n'] == 0:
                    continue
                print(f'| {phase["phase"]} | {fmt(summary["median"])} | {fmt(summary["min"])} | {fmt(summary["max"])} | {summary["n"]} |')
            for failure in scenario['failures']:
                print(f'\nFailed: {failure[:300]}')
            print()
