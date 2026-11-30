---
name: test-reliability
description: Use when writing, changing, reviewing or diagnosing Delorun tests, fixtures, benches or snapshots that can fail under load, shared ports and paths, clocks, global state, subprocesses or teardown, before a change reaches `main`.
---

# Reliable tests

Write tests that stay correct on the machine they really run on: several agents share it, the fork suite runs files side by side, and the check queue gives each run only part of the CPUs. This skill owns isolation and reliability. [docs/testing.md](../../../docs/testing.md) owns which tier of evidence a change needs, and [diagnose-a-check](../diagnose-a-check/SKILL.md) owns reading a failure that is already in front of you.

## Read the owning rules

- [The testing policy](../../../docs/testing.md) selects unit, coverage, expected-output, snapshot, browser or real-API evidence.
- [The defensive patterns](../../../docs/defensive-patterns/general.md) and [Delorun's](../../../delorun/docs/defensive-patterns/README.md) cover lifecycle, subprocess, cancellation and teardown.
- [The snapshot instructions](../../../snapshots/AGENTS.md) cover recorded-session scenarios.
- The lanes and their time limits are in the [tools README](../../../delorun/apps/tools/README.md#local-checks): a unit spec has 10 s per test, a client component spec 30 s, an integration spec 60 s, and a spec that starts a process is an `*.integration.spec.ts` (`gates:spec-lanes` refuses the rest). Every `spawnSync` or `execFileSync` in a spec carries a `timeout`.

## Model the execution topology

Assume these can overlap unless the configuration proves otherwise: tests in one file, files in separate workers, independent runs of the check runner, and other agents' runs on the same host. A process boundary does not isolate host ports, predictable paths, sockets, databases or inherited children. For each resource a test acquires, know its owner, its atomic allocation, its readiness signal, its registered cleanup and the signal that cleanup is finished.

Do not serialise a whole suite because one fixture lacks isolation: narrow the exclusive part or change the allocation.

## Allocate atomically

- Bind loopback servers with `listen(0)` and read the address after the server reports it is listening. Never scan for a free port and bind it later.
- Make a private root per test with `mkdtemp`. Give shared databases, sockets and output locations a unique namespace per test, and create with exclusive flags where the path must be new.
- Keep recorded identifiers apart from live transport addresses, and translate inside the fixture.

A literal path used only as parser input or an expected value is not an acquired resource.

## Contain process-global state

`process.env`, `cwd`, fake timers, locale, timezone, module mocks, registries, console hooks, `globalThis` and global `fetch` interception are exclusive mutable resources. Prefer an injected dependency. When you must mutate one: record whether it was absent or present, restore exactly that, register the restoration at once, keep the mutation in the smallest `try/finally`, keep an `afterEach` fallback, and intercept only the exact call the fixture owns.

A value the operating system owns may not come back as written (a file's modification time can lose precision), so take an expected value from a fresh read.

## Size limits to the hazard

Timing assertions flake under load; size a limit to the real hazard, not to a quiet machine. Ask what the limit protects against (a hang, a runaway loop, a missed deadline) and set it between the normal time and that hazard, with room for load.

- A case timeout overrides the runner's budget instead of yielding to it. A value below the lane's budget lowers what the lane granted, so a suite bound by process creation takes the lane budget, and a tighter value carries its reason.
- Raise the hook budget with the case budget. Setup and teardown pay the same contention.
- Where a timeout is the subject, keep the outer wait far larger than the timeout under test, so load does not decide which deadline reports first.
- Bound a measurement by the timestamps of the system you measure, not by when your own command returned: a loaded host delays the command.
- A unit test that takes 10 s is hung, not slow. Find the awaited state instead of raising the number.

## Synchronise on state

A fixed sleep is not evidence that setup finished or cleanup settled. Wait for a readiness event, a handshake, a state change, an owned promise or an observable condition; use a deferred promise or a barrier to put a race at a known point. A timeout only bounds the wait; it never makes the assertion true. When time itself is the subject, inject or fake the clock and restore real timers. A date fixed in a spec fixes every time it is compared against, file times included; `--only tests:moved-clock` finds the spec that fails once the clock moves.

## Dispose to quiescence

Register cleanup straight after acquisition. Cleanup stops new callbacks, detaches listeners, restores global hooks, ends owned work and awaits the child's exit, the server's close or the worker's termination. Calling `abort()`, `close()` or `kill()` without awaiting the completion signal is incomplete. When late completion is possible, prove disposal stops it changing another test.

## Prove the regression

- Watch an ordinary regression test fail before the fix, when practical. For a new guard, introduce the rejected case and watch the intended failure.
- For a race, use barriers to prove the overlap; repeating a run is not a race test.
- Check external state (files, logs, exits, disposal), not the component's report about itself.

## Reject flake-masking fixes

None of these is a root-cause fix for a deterministic local test: a longer timeout with no named awaited state, a retry, serialising every file, swallowing an error, a weaker assertion, normalising the unstable part away, a sleep before cleanup. Retries remain valid for documented transient live-provider tests, kept at that boundary. Restoring a budget the lane already granted is not masking.

## Read the harness before the verdict

A bench that classifies its own breakage as the subject's gives confident wrong verdicts. A bench that says "the plugin is slow" or "the plugin is broken" may be reporting its own failed setup: a missing build, a port it could not bind, a timeout it set. Read the harness first: how it starts the subject, what it counts as a failure, and what a failure of its own looks like. Run it on a known-good and a known-bad subject; if it cannot tell them apart, fix the harness.

## After updating snapshots

After updating snapshots, confirm only the intended lines changed. Run `git diff --stat` and read the diff of every changed fixture. A refresh, a record or a runner's `-u` rewrites everything that differs, including a timestamp, an ordering or an error you did not mean to accept. A line you did not set out to change is a finding, not noise. Use refresh when replay input is still valid and record when the model transcript changes ([testing policy](../../../docs/testing.md)).

## Diagnose an existing flake

For a probabilistic failure that already happened, follow [the flake diagnosis workflow](references/flake-diagnosis.md). A request to diagnose only is read-only: report the cause and the evidence, and change nothing unless you are also asked to fix it.

## Validate and report

Run the smallest focused regression for the behaviour, [through the queue](../share-the-machine/SKILL.md). Add evidence where the change owns the risk: restoration for global mutation, quiescent teardown for lifecycle or subprocesses, concurrent runs for ports and shared paths, a negative control for a new guard. Report exact commands and results; never call a retry, a skipped test or a pending check a pass.
