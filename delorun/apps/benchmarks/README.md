# Delorun benchmarks

English | [中文](README.zh.md)

`@delorun/benchmarks` measures the points where a person waits on Delorun, a private package in `delorun/apps/benchmarks`. One harness gives every suite throwaway homes, local signed releases of the measured commit, synthetic data, the result format, the table and the budget check; each suite measures one touch point. The install harness (throwaway roots, the isolated network, timed child processes, closures, the local channel, installed homes, the stand-in model and the studio client) lives in `@delorun/shake` ([its README](../shake/README.md)), which the shake test shares. What each suite measures, how to run it and the numbers recorded so far are on the [performance pages](../../docs/performance/README.md).

## Modules

- `src/run.ts` is `pnpm run benchmark:delorun`: it parses the command line, builds the base runtime closure with `--prepare`, re-runs itself inside a loopback-only network namespace, runs the selected suites, writes the JSON result, prints the table and checks the budgets.
- `src/harness/` holds the measuring harness: samples, results and the scrubbing of paths and names (`result.ts`, `stats.ts`), the budgets (`budgets.ts`), the table (`table.ts`), the command line (`options.ts`) and the suite interface (`suite.ts`).
- `src/fixtures/` holds the benchmark fixtures: template homes and the installed release (`releases.ts`), and synthetic chats and plugins (`data.ts`).
- `src/suites/` holds one directory per suite and `index.ts`, the list of suites.
- `budgets.json` holds the ceilings `--check-budgets` enforces.
- `tests/` holds the specs of the harness and of each suite's pure helpers. Running a suite needs an installed runtime closure, so the suites' process-driving code runs only in a measured run.

## Adding a suite

Add `src/suites/<id>/index.ts` exporting a `Suite`, add it to `src/suites/index.ts`, run it, record its first ceilings in `budgets.json` with `--propose-budgets`, and add its page under `delorun/docs/performance/`.
