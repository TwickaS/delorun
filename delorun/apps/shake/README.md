# Delorun shake test

English | [中文](README.zh.md)

`@delorun/shake` is the shake test's package, a private package in `delorun/apps/shake`: scripted scenarios against a real Delorun install in a throwaway home, with stand-ins for the model and the other programs Delorun meets ([PLAN.md](../../../PLAN.md) §7). It also holds the install harness that the shake test and the wait-time benchmarks (`delorun/apps/benchmarks`) share, so there is one way to install a release built from the tree into a throwaway home.

The shake command and its scenarios are not built yet; today the package holds the harness, moved here unchanged from the benchmarks.

## Modules

- `src/harness/` holds the harness: throwaway roots that refuse the real home (`roots.ts`), the loopback-only network namespace a run re-runs itself in (`isolation.ts`), child processes with timed output lines (`processes.ts`) and the machine's facts (`machine.ts`).
- `src/fixtures/` holds the install fixtures: the base runtime closure built from the tree and the release closures derived from it (`closure.ts`), a run's local signed channel, stand-in release log and launcher (`channel.ts`), and installed homes with the commands run in them (`home.ts`).
- `src/standins/` holds the stand-ins: `model.ts`, a loopback model that answers from a script on the DeepSeek Messages wire.
- `src/studio-client.ts` drives the studio's Web API: signing in with the start link, opening a chat and recording a turn.
- `tests/` holds the specs of the harness, the stand-in model and the studio client.

Each module is imported by its path, such as `@delorun/shake/harness/roots`. The package depends on `@delorun/release` for the closure and signing tools, so `@delorun/cli`, which the release's runtime closure contains, never depends on it.
