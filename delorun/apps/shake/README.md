# Delorun shake test

English | [中文](README.zh.md)

`@delorun/shake` is the shake test's package, a private package in `delorun/apps/shake`: scripted scenarios against a real Delorun install in a throwaway home, with stand-ins for the model and the other programs Delorun meets ([PLAN.md](../../../PLAN.md) §7). It also holds the install harness that the shake test and the wait-time benchmarks (`delorun/apps/benchmarks`) share, so there is one way to install a release built from the tree into a throwaway home.

## Running it

`pnpm run shake` builds a runtime closure from the tree (cached per commit under `.cache/delorun-shake/`), then re-runs itself in a loopback-only network namespace. There it signs a release into a local channel with throwaway keys, installs it into a template home with the launcher as a person does, and runs each selected scenario in its own copy of that home against its own stand-in model. It writes a JSON report and exits 1 when a scenario failed. When the harness itself fails (the channel, the template home's install, a stand-in), the report's status is `error`, naming the step, and the run exits 2, as it does on a usage mistake. SIGINT or SIGTERM stops the step in flight, stops Delorun and the stand-ins, removes the throwaway roots, writes the report as `interrupted` and exits 130. A cleanup step that fails is a warning in the report. A scenario fails when the stand-in model got a turn request past its script or has replies left unused, and a studio call or chat follow that waits more than a minute fails it too.

- `--set pr|nightly|release|<scenario ids>` picks the scenarios, comma-separated or repeated; `pr` when left out.
- `--closure <dir>` installs from a closure built elsewhere.
- `--keep` keeps a failed scenario's throwaway root.
- `--report <file>` writes the report there instead of `.cache/delorun-shake/reports/`.
- `--list` lists the scenarios; `--prepare` builds the closure and stops.

Installing from a signed channel folder (`--channel`, `--launcher`) comes with #319.

## Scenarios

A scenario is a module in `scenarios/` and a line in `scenarios/index.ts`. It declares its id, its title, its sets, the exact number of times it waits on the person's decision, and the model's replies, and its `run` gets the installed home, `delorun`, `restart()` (`delorun stop`, `delorun start` and a new sign-in), the signed-in studio, `page()` (a headless Chromium page signed in to the studio), the model, `step()` to name the step a failure reports, `pending()` to record a step a later stage builds, `person`, and `terminal()` to run `delorun` on a terminal as a person types it. Every pending mark is listed in `src/pending.ts`, and the issue that builds a step deletes its mark there. Scenarios assert with `node:assert/strict`.

The person is the only thing that answers when Delorun waits on a decision. A scenario declares each ask it meets with `person.expect(kind, match)` and its answer (`allow()`, `deny()` or `answer(value)`). The first unexpected ask stops the scenario with its kind and text. At the end, the run fails unless the count equals the declared number, every expectation was met, and the count agrees with the `approval/asked` records in the home's session logs. The report gives both numbers. The person's own messages and the onboarding form are not counted.

- `restart-keeps-chats` (pr, nightly): two chats with answers survive `delorun stop` and `delorun start`, are listed with their history, and one continues.

## Modules

- `src/harness/` holds the harness: throwaway roots that refuse the real home (`roots.ts`), the loopback-only network namespace a run re-runs itself in (`isolation.ts`), child processes with timed output lines (`processes.ts`) and the machine's facts (`machine.ts`).
- `src/fixtures/` holds the install fixtures: the base runtime closure built from the tree and the release closures derived from it (`closure.ts`), a run's local signed channel, stand-in release log and launcher (`channel.ts`), and installed homes with the commands run in them (`home.ts`).
- `src/standins/` holds the stand-ins: `model.ts`, a loopback model that answers from a script on the DeepSeek Messages wire.
- `src/studio-client.ts` drives the studio's Web API: signing in with the start link, opening a chat and recording a turn. `src/studio.ts` is the studio as a scenario uses it: chats created, sent to, listed and read back.
- `src/run.ts` is the command; `src/options.ts` its command line, `src/scenario.ts` the scenario format, `src/report.ts` the report, `src/pending.ts` the pending marks and `src/interrupt.ts` how SIGINT and SIGTERM stop a run.
- `src/person/` holds the person (`person.ts`) and the channels its asks arrive through:
  - `events.ts`: the studio's `$events` stream, which carries the approval service's requests and the model's questions;
  - `cards.ts`: the cards the studio polls: a device's pairing request or request to unlock, and an MCP server's start waiting for consent. The person reads them once more when the scenario ends, but a card created after that last read is not seen, and cards have no log to check the count against;
  - `person.confirm`: confirmations a scenario sends to studio routes. Nothing stops a scenario sending a confirmation without it, so a reviewer checks that each one goes through it;
  - `terminal.ts`: CLI questions on a pseudo-terminal.
  `watch.ts` signs the person in to a running studio. `sessions.ts` cross-checks the count against the session logs, leaving out records the home held before the scenario. `seams.ts` finds by rule every place in the tree that asks the person, and its spec fails on one its table does not list.
- `tests/` holds the specs of the harness, the stand-in model, the studio client, the command and the person.

Each module is imported by its path, such as `@delorun/shake/harness/roots`. The package depends on `@delorun/release` for the closure and signing tools, so `@delorun/cli`, which the release's runtime closure contains, never depends on it.
