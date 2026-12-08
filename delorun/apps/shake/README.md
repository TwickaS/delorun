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

## Planted faults

`pnpm run shake -- faults <dir> --base <commit>` tests the shake test itself with faults planted in the product's source, one at a time ([PLAN.md](../../../PLAN.md) §7). It adds one throwaway worktree of the base and prepares it with `setup-worktree.ts`. For each patch in the folder, in name order, it resets the worktree to the base and applies the patch. It commits the patch with the hooks; the commit names the faults' author from `--model`.

The run-checks lane tier then runs over the commit, without the gates that judge the commit rather than its code; `--checks merge` runs the merge tier instead. The runner builds what the shake check needs and runs the `pr` set, then `nightly`'s other scenarios only when `pr` missed the fault. A set that caught it runs its failed scenarios once more to confirm the catch. The layers run cheapest first and the round stops at the first confirmed catch: when the checks catch a fault and catch it again running on their own, neither the build nor a set runs for it.

A patch that does not apply, or that a commit hook changes, is recorded as `rejected`, and so is one that a typecheck, lint or the build catches, since that proves nothing about the shake test. One JSON line per fault goes to `--out`, which defaults to `.cache/delorun-shake/faults/<base>.jsonl`.

- `--baseline <n>` runs the unplanted base `n` times instead.
- `--every-layer` runs the build and the sets after the checks caught a fault as well.
- `--check-slots <n>` is the queue share the checks and the build hold, eight slots when left out, so a round leaves room for other runs.
- `--resume` leaves out the faults the file already holds, so an interrupted round goes on where it stopped.
- `--summary <file>` prints the round's three numbers: caught by `pr`, caught by the checks and not by `pr` (with those `pr` did not run on under the first catch beside), and landed, with the `nightly` catches of landed faults beside.

The heavy steps go through the machine's queue, and SIGINT or SIGTERM stops the step in flight and removes the worktree.

## Scenarios

A scenario is a module in `scenarios/` and a line in `scenarios/index.ts`. It declares its id, its title, its sets, the exact number of times it waits on the person's decision, and the model's replies, and its `run` gets the installed home, `delorun`, `restart()` (`delorun stop`, `delorun start` and a new sign-in, with the changes a person makes while Delorun is stopped run between them), `whileHostRestarts(action)` (an action such as `delorun update` that starts another Host, with the person's watch closed during it and a new sign-in for the studio client and the person after it), `freshInstall(name)` (the launcher's first run into a new Delorun home inside the scenario's root), `trust` (the run's release log switched to silent or contradicting, and the channel switched to a release whose archive was changed after signing, to release 0.5.1, or to release 0.5.2 after it, whose Host never answers an update's health check; the harness puts both back after every scenario), the signed-in studio (whose `begin` and `prompt` send a message without waiting for the turn's end, and whose `post` sends to one of its routes as the page does), `page()` (a headless Chromium page signed in to the studio), the model, `step()` to name the step a failure reports, `pending()` to record a step a later stage builds, `person`, and `terminal()` to run `delorun` on a terminal as a person types it. Every pending mark is listed in `src/pending.ts`, and the issue that builds a step deletes its mark there. Scenarios assert with `node:assert/strict`.

The person is the only thing that answers when Delorun waits on a decision. A scenario declares each ask it meets with `person.expect(kind, match)` and its answer (`allow()`, `deny()` or `answer(value)`). The first unexpected ask stops the scenario with its kind and text. At the end, the run fails unless the count equals the declared number, every expectation was met, and the count agrees with the `approval/asked` records in the home's session logs. The report gives both numbers. The person's own messages and the onboarding form are not counted.

- `restart-keeps-chats` (pr, nightly): two chats with answers survive `delorun stop` and `delorun start`, are listed with their history, and one continues. A studio page left open on the first chat reconnects by itself with no reload, lists both chats and shows the continued chat's new answer; the scenario keeps the studio on its port across the restart, as a person's install does.
- `studio-restart-continues-turn` (pr, nightly): a chat's turn is inside a `bash` call when the studio's Restart now asks for a restart with `resumeChats`; the restart pauses the turn, a new Host takes over and continues it, each step's command runs once and the turn ends once, completed, and the home log shows the pause and the continuation.
- `dsh-plugin` (pr, nightly): `delorun plugin add deep-view --registry=<stand-in>` installs an unmodified DeepSeek Harness 0.2.2 plugin while Delorun runs, and the stand-in registry is asked for nothing beyond the vendored package except pnpm's check for a newer version of itself. The plugin's row becomes active, the Host offers the plugin's `show_view` tool, and the model's call returns the tool's own text. The studio page loads and starts the plugin's client half, with no page error and no entry the web boot's audit says did not activate. After a restart the row is active again and the tool still runs, checked through the studio's Web API. It declares that the install asks the person nothing (prompts 0).
- `install-trust` (nightly): with the release log silent a fresh install warns and records the release unchecked, and with the log contradicting it the install is refused and nothing is installed. A release whose archive was changed after signing is refused on a fresh install and on update, with the runtimes unchanged. `delorun verify` passes, then names a runtime file changed in place.
- `update-rolls-back` (nightly, release): release 0.5.0 with a chat, `delorun update --yes` to 0.5.1, and the chat is listed with its history and continues. An update to 0.5.2, which lacks the studio's index, fails its health check (`H2-host-ready`), 0.5.1 runs again by itself, and the chat continues once more. A turn running while an update applies is the update pause's own scenario.
- `update-pauses-chats` (nightly, release): a chat's turn is inside a `bash` call when `delorun update --yes` goes from 0.5.0 to 0.5.1; the update pauses the turn and the new Host continues it, each step's command runs once and the turn ends once, completed. The same chat is paused again by an update to 0.5.2 that fails its health check, and 0.5.1's Host continues it after the rollback. The home log shows each pause and each continuation.
- `settings-by-asking` (pr, nightly): a chat asked for a model provider adds it to the `llm-pi-ai` row through the `delorun_settings` tool with one question, and the profile's `cordis.patch.yml` holds it; asked to take it back, the chat switches to the version the change saved first, with one more question, and the file is byte for byte as it was. The provider points at a loopback address no request reaches. It declares two prompts.
- `plugins-survive` (nightly): two plugins added from files, one of them turned off again, a shipped preset turned off, the theme and a preset of the person's own all load after a restart and the next one, and a skill file stays; a plugin removed again is gone after a restart, and the rest stays. `delorun plugin` runs with a refusing `pnpm` first on its `PATH`, so it passes only with the one its release carries.

The fixture packages `plugins-survive` adds from files are in `scenarios/fixtures`: `engines-plugin`, whose engines range runs on this release only, and `extra-bundle`, the bundle the person turns off.

## Modules

- `src/harness/` holds the harness: throwaway roots that refuse the real home (`roots.ts`), the loopback-only network namespace a run re-runs itself in (`isolation.ts`), child processes with timed output lines (`processes.ts`) and the machine's facts (`machine.ts`).
- `src/fixtures/` holds the install fixtures: the base runtime closure built from the tree and the release closures derived from it, one of them without the studio's index (`closure.ts`), a run's local signed channel, stand-in release log and launcher (`channel.ts`), whose throwaway root is shaped as release root 3: version 3, signed by its own root key alone, with the ECDSA P-256 log-entry key listed first, installed homes with the commands run in them (`home.ts`), the vendored npm packages with their records (`registry-packages.ts`), and the fixture packages packed for a scenario to add (`packages.ts`).
- `src/standins/` holds the stand-ins: `model.ts`, a loopback model that answers from a script. It speaks the DeepSeek Messages wire and the OpenAI Chat Completions wire, streamed with tool-call deltas or answered whole, and it serves the models listing an `openai-compatible` provider and onboarding's search for a local server ask. It takes no key unless it is given one, binds the port it is given (such as 11434 inside the namespace), and records each request's wire, path, model, tools, tool results and whether a key header came, never its value. `request-details.ts` reads the tools each request offered and the text of its tool results on either wire; and `registry.ts`, a loopback npm registry that serves the vendored packages, records every request and answers anything else with a 404.
- `src/studio-client.ts` drives the studio's Web API: signing in with the start link, opening a chat and recording a turn. `src/studio.ts` is the studio as a scenario uses it: chats created, sent to, listed and read back, and the Host's plugin rows listed with their phase.
- `src/run.ts` is the command; `src/options.ts` its command line, `src/scenario.ts` the scenario format, `src/report.ts` the report, `src/pending.ts` the pending marks, `src/trust.ts` what a scenario may change about the release log and channel, `src/held-turns.ts` the `bash` calls a scenario holds open across a restart or an update and what it reads back, and `src/interrupt.ts` how SIGINT and SIGTERM stop a run.
- `src/faults/` holds the planted-fault runner: its command line (`command.ts`), the round (`runner.ts`), the steps it runs in the fault's worktree (`steps.ts`) and the result lines and their count (`results.ts`).
- `src/person/` holds the person (`person.ts`) and the channels its asks arrive through:
  - `events.ts`: the studio's `$events` stream, which carries the approval service's requests and the model's questions;
  - `cards.ts`: the cards the studio polls: a device's pairing request or request to unlock, and an MCP server's start waiting for consent. The person reads them once more when the scenario ends, but a card created after that last read is not seen, and cards have no log to check the count against;
  - `person.confirm`: confirmations a scenario sends to studio routes. Nothing stops a scenario sending a confirmation without it, so a reviewer checks that each one goes through it;
  - `terminal.ts`: CLI questions on a pseudo-terminal.
  `watch.ts` signs the person in to a running studio. `sessions.ts` cross-checks the count against the session logs, leaving out records the home held before the scenario. `seams.ts` finds by rule every place in the tree that asks the person, and its spec fails on one its table does not list.
- `tests/` holds the specs of the harness, the stand-in model and registry, the vendored packages, the studio client, the trust handle, the command, the person and the planted-fault runner, which runs over a small repository with stand-in steps.

Each module is imported by its path, such as `@delorun/shake/harness/roots`. The package depends on `@delorun/release` for the closure and signing tools, so `@delorun/cli`, which the release's runtime closure contains, never depends on it.

## Vendored packages

`fixtures/registry/` holds third-party npm packages, unmodified, for the stand-in npm registry a scenario installs a plugin from. Each package is the tarball the npm registry serves, byte for byte, with the licence file it carries beside it. Together they make up each package's whole production dependency closure, so an install from the stand-in needs nothing else. `src/fixtures/registry-packages.ts` records each one's source, publish time and integrity. `tests/registry-packages.spec.ts` rechecks the tarball against them, and checks that the release's runtime closure does not reach this package and that no vendored package is in the release's list of shipped packages, which the third-party notices are made from, so none of them ships.

| Package | Licence | Source | Closure |
|---|---|---|---|
| `deep-view@0.1.2` | Apache-2.0 (`deep-view-0.1.2.LICENSE`; the package has no NOTICE file) | [npm](https://www.npmjs.com/package/deep-view/v/0.1.2), published 2026-11-05T06:16:48.223Z, integrity `sha512-hOOWWAcdqtQ0M1/+Dg7vfE+qDhqaTcrao+3jwsWQskCJjVSl8NN7stfvPLP9pnNK5nrW3fLTxWTNMdK1hiFdcQ==` | 1 package: no dependencies and no install scripts. Its peers are packages the Host provides, which a profile never installs. |

`deep-view` is a DeepSeek Harness 0.2.2 plugin with a tool the model calls (`show_view`) and a client half that shows the tool's card in the studio.
