# Checks for a change

This page backs step 3 of [make-a-change](../SKILL.md). The [tools README](../../../../delorun/apps/tools/README.md#local-checks) is the home of each check's budget, tier and what it proves; this page says which one to reach for.

## Choose the evidence

Every behaviour change needs the narrowest test or purpose-built check that fails for its regression. Add broader checks only for surfaces the change reaches. `pnpm check -- --plan` prints the selection and the reason for each check, which is usually enough.

| The change touches | Evidence |
| --- | --- |
| Delorun package or app code | The package's specs, through `pnpm check` |
| Upstream package or script behaviour | The owning Vitest file or test name, and the adjacent package tests when a shared contract changes |
| Documentation, Agent Notes or doc-linked comments | `pnpm run doc-sync`, and the documentation gate that `pnpm check` runs |
| Model-, editor-, CLI- or terminal-visible output | The keyless snapshot or runnable example that owns the output, such as `pnpm run test:snapshot snapshots/session/headless.snapshot.ts -t '<name>'`. Check the reported test count before you call a filtered run evidence |
| Package manifests, public exports, build configuration or built runtime paths | `pnpm run build`, and the owning built-artifact smoke |
| TypeScript in repository tests and scripts | `pnpm run build:check` after the latest `pnpm run build:artifacts`, or `pnpm run build`; `build:check` reads the existing output and never rebuilds it |
| Provider or agent behaviour | The matching `pnpm run test:e2e` target when credentials exist; never print them |
| What people see | The user-interface workflow of the [`studio-ux`](../../studio-ux/SKILL.md) skill, with before and after pictures |

Place a test by what it checks. A recorded-session round trip, where the recorded Session is replay input and the expected output is persisted, lives under top-level `snapshots/`; [`snapshots/AGENTS.md`](../../../../snapshots/AGENTS.md) says how. ARIA, geometry, generator, CLI and unit expectations without that round trip stay beside their owning test under `tests/expected/`, not in `snapshots/`. Cross-package behaviour of a shipped profile belongs under `apps/cli/tests/profiles/`. [docs/testing.md](../../../../docs/testing.md) owns the test policy.

An unbuilt remote-mock `any` is a local fallback, not evidence: run `pnpm run typecheck` before you hand off a change to a Remote or its mock, and rebuild missing or stale generated declarations before you diagnose the errors left.

## The test lanes

| Lane | Runs | Selected when |
| --- | --- | --- |
| `tests:fork` | Delorun's unit specs (10 s per test) and client component specs (30 s) | its packages or their dependencies change |
| `tests:fork:integration` | Delorun's `*.integration.spec.ts` specs, which start processes or write real file trees, after `tests:fork`, at 60 s per test on at most 4 workers | its packages or their dependencies change |
| `tests:snapshots` | upstream's recorded-session replay | upstream-owned code changes, in the merge tier |
| `tests:upstream-changed` | the specs of changed upstream packages and their direct dependents | an upstream package changes |

Pass Vitest file and name filters straight after the script name with `pnpm run`; a standalone `--` reaches Vitest and can disable `-t` filtering. Do not use `--passWithNoTests`. When the owning tests are unclear, `pnpm exec vitest related <files> --run` finds candidates; read the selected tests before you treat the run as evidence, because it cannot see behaviour reached only through configuration, subprocesses, workers or built artifacts.

Run one Delorun spec with `pnpm exec vitest run --config delorun/vitest.config.ts <spec>`; the root Vitest configuration does not include Delorun's specs, and a bare `vitest` can find a different pnpm than the workspace's. Integration specs and session readers load built `lib/`, so `--only build:delorun` rebuilds it first; a spec never builds a package itself.

A new spec goes in its package's `tests/` directory. Name it `*.integration.spec.ts` when it runs git, Node or `tsx` children, a real profile, a release build or many durable writes to a real file tree. `gates:spec-lanes` refuses a unit spec that starts a process, and every `spawnSync` or `execFileSync` in a spec needs a `timeout`.

A spec that fixes "now" must fix every time it compares against, file modification times included, or inject the clock into the code under test: a fixed date beside a time the clock or the file system supplies starts failing on the day the real clock passes it. `--only tests:moved-clock` runs the unit specs with the clock moved forward and names such a test; run it after you add dated fixtures.

## Coverage

`node_modules/.bin/tsx delorun/apps/tools/src/coverage.ts <package directory or spec>…` runs the named specs and lists every file in scope with its statements, branches, functions and lines; it exits 1 when a file is below 100 % in any measure. Name both the specs and the source whose coverage they must prove: a spec filter alone leaves the whole tree in the measurement. Never narrow the scope to hide an uncovered file.

For upstream packages, name the source scope the same way:

```sh
pnpm exec vitest run packages/<group>/<package>/tests/<behaviour>.spec.ts --coverage --coverage.include='packages/<group>/<package>/src/**/*.ts'
```

## Skip a check

`DELORUN_PUSH_SKIP=<check or group>,… git push` names checks that a push leaves to a later tier. It is not a hook skip. Use it only when the task or the person running the work says so, and only for a check whose failure has an entry in [`harness-feedback.md`](../../../../delorun/docs/reference/harness-feedback.md) with its reason and the work that will fix it. Record why in the pull request and name the skipped check. When a hook blocks you, fix the cause or stop and report ([conduct](../../../../AGENTS.md#conduct-on-a-shared-machine)).

## Tiers

The `pre-commit` hook runs the staged gates. The `pre-push` hook of a branch runs the lane tier: the pre-flight rules, the typecheck of the changed packages and of every package that depends on one, the changed packages' own specs and the whole-repository registry specs, which every change runs. `pnpm check` runs the agent tier, which adds dependents and leaves out the merge-only checks. `DELORUN_TIER=agent git push` pushes under the agent tier. The whitespace gate repairs itself: `node_modules/.bin/tsx delorun/apps/tools/src/checks/gates/whitespace.ts --base origin/main --fix`.
