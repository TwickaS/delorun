---
name: test-reliability
description: Use when writing, changing, reviewing or diagnosing Delorun tests, fixtures, benches or snapshots that can fail under load, shared ports and paths, clocks, global state, subprocesses or teardown, before a change reaches `main`.
---

# Reliable tests

Write tests that stay correct on the machine they really run on: several agents share it, the fork suite runs files side by side, and the check queue gives each run only part of the CPUs. This skill owns isolation and reliability; [docs/testing.md](../../../docs/testing.md) owns which tier of evidence a change needs, and [diagnose-a-check](../diagnose-a-check/SKILL.md) owns reading a failure already in front of you.

## Read the owning rules

- [The testing policy](../../../docs/testing.md) selects the kind of evidence a change needs.
- [The defensive patterns](../../../docs/defensive-patterns/general.md) and [Delorun's](../../../delorun/docs/defensive-patterns/README.md) cover lifecycle, subprocess, cancellation and teardown; [the snapshot instructions](../../../snapshots/AGENTS.md) cover recorded-session scenarios.
- The lanes are in the [tools README](../../../delorun/apps/tools/README.md#local-checks): a unit spec has 10 s per test, a client component spec 30 s, an integration spec 60 s, and a spec that starts a process is an `*.integration.spec.ts`. Every `spawnSync` or `execFileSync` in a spec carries a `timeout`.

## Model the execution topology

Assume tests in one file, files in separate workers, independent check runs and other agents' runs can overlap unless the configuration proves otherwise. A process boundary does not isolate host ports, predictable paths, sockets, databases or inherited children. For each resource a test acquires, know its owner, atomic allocation, readiness signal, registered cleanup and the signal that cleanup is finished.

Do not serialise a suite for one fixture: narrow the exclusive part or change the allocation.

## Allocate atomically

- Bind loopback servers with `listen(0)` and read the address after the server reports it is listening. Never scan for a free port and bind it later.
- Make a private root per test with `mkdtemp`. Give shared databases, sockets and output locations a unique namespace per test, and create with exclusive flags where the path must be new.
- Keep recorded identifiers apart from live transport addresses, and translate inside the fixture.

## Contain process-global state

`process.env`, `cwd`, fake timers, locale, timezone, module mocks, registries, console hooks, `globalThis` and global `fetch` interception are exclusive mutable resources. Prefer an injected dependency. When you must mutate one: record whether it was absent or present, restore exactly that, register the restoration at once, keep the mutation in the smallest `try/finally` with an `afterEach` fallback, and intercept only the exact call the fixture owns.

## Respect platform-owned semantics

The suite runs on Windows and POSIX hosts, and a value the operating system owns may not come back as written.

- File-time precision differs: a modification time can lose precision on a round trip, so take an expected value from a fresh read.
- Windows matches environment variable names case-insensitively, so `http_proxy` and `HTTP_PROXY` seeded as two keys are one entry there.
- Windows releases file handles asynchronously, so a rename or removal that completes at once on POSIX needs a bounded retry.
- Windows has no POSIX permission or signal semantics. A case that depends on them takes an explicit platform skip naming the reason, not an assertion weakened everywhere.

## Size limits to the hazard

Timing assertions flake under load; size a limit to the real hazard, not to a quiet machine. Ask what the limit protects against (a hang, a runaway loop, a missed deadline) and set it between the normal time and that hazard.

- A case timeout overrides the runner's budget. A value below the lane's budget lowers what the lane granted, so a suite bound by process creation takes the lane budget, and a tighter value carries its reason.
- Raise the hook budget with the case budget; setup and teardown pay the same contention.
- Where a timeout is the subject, keep the outer wait far larger than the timeout under test, so load does not decide which fires first.
- Bound a measurement by the timestamps of the system you measure, not by when your own command returned.

## Synchronise on state

A fixed sleep is not evidence that setup finished or cleanup settled. Wait for a readiness event, a state change, an owned promise or an observable condition; use a deferred promise or a barrier to put a race at a known point. A timeout only bounds the wait; it never makes the assertion true. Do not assert scheduler-dependent ordering unless that ordering is the behaviour under test. When time itself is the subject, inject or fake the clock and restore real timers.

## Dispose to quiescence

Register cleanup straight after acquisition. Cleanup stops new callbacks, detaches listeners, restores global hooks and awaits the child's exit, the server's close or the worker's termination. Calling `abort()`, `close()` or `kill()` without awaiting the completion signal is incomplete. When late completion is possible, prove disposal stops it changing another test.

## Prove the regression

- Watch a regression test fail before the fix; for a new guard, introduce the rejected case and watch the intended failure. For a race, prove the overlap with barriers: repeating a run is not a race test.
- Check external state (files, logs, exits, disposal), not the component's report about itself. Where a fixture spawns with its own deadline, assert that no signal or timeout ended the child before you assert its exit status, so a killed child reads as a timeout and not as a status mismatch.
- Stress runs supplement a deterministic regression test and never replace it.

## Reject flake-masking fixes

None of these is a root-cause fix: a longer timeout with no named awaited state, a retry, serialising every file, swallowing an error, a weaker assertion, normalising the unstable part away, a sleep before cleanup. Retries stay valid for documented transient live-provider tests, kept at that boundary. Restoring a budget the lane already granted is not masking.

## Read the harness before the verdict

A bench that classifies its own breakage as the subject's gives confident wrong verdicts. A bench that says "the plugin is slow" may be reporting its own failed setup: a missing build, a port it could not bind, a timeout it set. Read how it starts the subject and what it counts as a failure, then run it on a known-good and a known-bad subject; if it cannot tell them apart, fix the harness.

## After updating snapshots

After updating snapshots, confirm only the intended lines changed. Run `git diff --stat` and read the diff of every changed fixture. A refresh, a record or a runner's `-u` rewrites everything that differs, including a timestamp or an error you did not mean to accept. A line you did not set out to change is a finding, not noise. Use refresh when replay input is still valid and record when the model transcript changes ([testing policy](../../../docs/testing.md)).

## Diagnose an existing flake

For a probabilistic failure that already happened, follow [the flake diagnosis workflow](references/flake-diagnosis.md). A request to diagnose only is read-only: report the cause and change nothing unless asked to fix it.

## Validate and report

Run the smallest focused regression [through the queue](../share-the-machine/SKILL.md). Add evidence where the change owns the risk: restoration for global mutation, quiescent teardown for subprocesses, concurrent runs for ports and shared paths, a negative control for a new guard. Report exact commands and results; never call a retry, a skip or a pending check a pass.
