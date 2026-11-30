# Flake diagnosis

Use this workflow only to investigate a probabilistic test failure that has already happened. Keep to the scope you were given: a diagnosis does not authorise a fix, a rerun of other people's work or a change to the check runner's configuration.

## Freeze the evidence

Record the commit, the check id, the exact failing test or command, the time, the run's grant (`run-checks.ts --queue` while it is live, `report.json` afterwards) and the first stable failure signature. Keep messages from the machine (disk, memory, a killed process) apart from test output.

Compare several failing and passing runs, preferably of one commit. When that is impossible, confirm the test and the configuration are identical across the commits you compare. One passing rerun does not prove a machine fault, and one timeout does not prove a product race.

Check whether the failures overlap in time with other runs on the host: the queue's report, the log of the neighbouring run and the disk pressure `report.json` records at the start and end of a run.

## Classify the failure

Classify from the recorded evidence, not from the fix you expect:

- **Host-resource collision:** two independent processes acquire the same port, socket, database, predictable path, cache or external name.
- **Incomplete lifecycle:** teardown returns before children, workers, streams, servers or callbacks are quiet, and later output or changes appear in another test.
- **Process-global contamination:** the outcome depends on order or on leaked `process.env`, `cwd`, fake timers, globals, mocks, locale or module state.
- **Load-sensitive synchronisation:** a sleep, a polling interval or an assumed event-loop turn stands in for an observable signal, or a limit was sized for a quiet machine.
- **Build state:** a stale or missing build, which [diagnose-a-check](../../diagnose-a-check/SKILL.md) covers.
- **Platform or entry-path mismatch:** the failure follows an operating system, a shell, a file-system rule, source or built mode, or one entry point.
- **Product concurrency defect:** the test controls its resources, reproduces on demand with explicit overlap and exposes a race in shipped behaviour.
- **Live-provider transience:** the failure belongs to a live API or network boundary and matches its documented retry policy.
- **Machine fault:** disk, memory pressure or a killed process, independent of the test command. Ask for direct evidence before you assign this class; one signature repeating across unrelated branches is evidence of shared-host contention even when the host cannot be inspected.

When the evidence supports more than one fact, report each. Do not merge a timeout, a signal, an exit code and an assertion into one inferred outcome.

## Reproduce the smallest topology

Start with the owning file or test name. Add concurrency only up to the first level that shows the signature:

1. one test process;
2. concurrent tests or files;
3. several independent test processes;
4. the owning check with its configured workers, through the queue;
5. another run sharing the implicated host resource.

Match the active configuration, environment variables, source or built mode and platform. Do not lower a production timeout or add random load to produce a different failure. Where the signature belongs to a platform this host cannot run, stop at the last rung you can reach and record that limit rather than substituting a pass elsewhere.

For a suspected race, replace probabilistic timing with a barrier at the contested transition. For a suspected collision, show two simultaneous acquisitions of one identifier, or show that atomic unique allocation removes the conflict.

## Fix at the owner

When a fix is authorised, change the component that allocates, publishes readiness, mutates global state or owns teardown. Do not hide the failure in a snapshot normaliser, a retry wrapper, a longer timeout, a global serialisation setting or a weaker assertion. Keep stable fixture data apart from live resource allocation: a recorded URL can stay stable while the fixture maps its transport to an operating-system-assigned port.

## Close the investigation

The evidence is complete when:

- the original signature has a supported classification;
- the smallest topology reproduces it, or the external evidence suffices and the reproduction limit is stated;
- an authorised fix fails under a negative control or the pre-fix state and passes under the same topology afterwards;
- any concurrent-run, restoration or quiescent-teardown proof the resource owner needs passes;
- every other check you name is reported as passing, pending, skipped or failing from its observed state.

Do not run until a test happens to pass and call that stable. Stop when the evidence settles the conclusion, or report the fact that blocks the classification.
