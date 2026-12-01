---
name: cut-a-build
description: "Use when preparing, rehearsing or checking a Delorun release build from `main`: changelog fragments, the runtime closure, a local release into a scratch channel, journey and rehearsal runs, dry-run cuts. Signing and publishing stay the owner's."
---

# Cut a build

The release tooling in `delorun/apps/release` turns a commit into signed, installable runtime files. [Its README](../../../delorun/apps/release/README.md) is the reference for every command; this skill is how an agent uses it.

## What is yours and what is the owner's

You may build a closure, run the journey and the rehearsal, and run any cut command with `--dry-run`. The rehearsal tools (`local-smoke.ts`, `rehearsal.ts`) sign with keys they generate themselves, for a scratch channel. Any other signing, any real key, production and publishing need the owner first ([rule 6](../../../AGENTS.md#rules-no-check-can-enforce)), and then only a runbook the owner approved for that release applies. The tooling refuses production trust material, and you never pass a key file from a person's own folders. Secrets are never printed or copied ([conduct](../../../AGENTS.md#conduct-on-a-shared-machine)).

## Before you build

1. Work in a clean worktree at the commit you mean to build: `--commit` must be `HEAD` and tracked files clean for every cut.
2. Check the changelog: `node_modules/.bin/tsx delorun/apps/release/src/changelog/check.ts --base <rev>`, and `node_modules/.bin/tsx delorun/apps/release/src/changelog/assemble.ts --version <version> --dry-run`, which prints the notes and writes nothing.
3. Use the toolchain the recipe pins. The runner checks use the Node major in `.nvmrc`, but the build toolchain pins an exact Node patch release and an exact pnpm in `delorun/apps/release/toolchain.json`, and the build refuses any other. Fetch what it asks for; do not edit the pin to match your machine.
4. The native step needs a Docker engine. Run builds [through the queue](../share-the-machine/SKILL.md) with `--disk`, one at a time: a release-grade build holds a machine-wide lock and a second build refuses and names the holder.

## Build a closure

```sh
node_modules/.bin/tsx delorun/apps/tools/src/with-slots.ts --slots 4 --disk -- \
  node_modules/.bin/tsx delorun/apps/release/src/build-closure.ts --version <version> --out <dir> --platform linux-x64 [--commit <rev>] [--artifacts build|existing]
```

An inner tool's default is not the caller's. `build-closure.ts` builds every release platform when you name none, while `local-release.ts` and `cut-rc.ts` carry `linux-x64` alone when none is named and pass the list down. Name `--platform` on every call so the build and the signing agree on the platforms, and read the release's `runtime` list before you trust it.

`--artifacts build` (the default of the closure build) builds in a fixed root so paths match on every builder. `cut-rc.ts` defaults to `existing` instead, and signing refuses that without `--allow-builder-paths`, so pass `--artifacts build` on every cut and dry run (`cut-nightly.ts` takes only `build`). `--artifacts existing` copies the artifacts already built in the worktree: faster, and the closure then embeds the worktree's paths. That is for a local iteration only. `local-release.ts` refuses it before signing unless `--allow-builder-paths` says it is a local candidate, and a public cut never uses the flag. `node_modules/.bin/tsx delorun/apps/release/scripts/home-path-gate.ts <directory>...` names each file that carries a builder's path.

## Test what a person does

"Checks pass" is not "installs": test the real install and the real upgrade from the previous version. A green unit run says nothing about a launcher that cannot fetch, a signed file list that does not match, or an update that cannot roll back. Use all three, from the cheapest:

- **Installed smoke.** `node_modules/.bin/tsx delorun/apps/release/scripts/local-smoke.ts --closure <dir> --version <v> [--previous-closure <dir> --previous-version <v>]` signs the candidate (and the previous release) with throwaway keys into a new channel and updates the previous release to the candidate through the real updater. Give it the previous release whenever one exists.
- **Rehearsal.** `node_modules/.bin/tsx delorun/apps/release/scripts/rehearsal.ts [--work <dir>] [--closure <dir>] [--only <id>,...] [--keep]` walks install, setup, update, rollback, a tampered archive, an expired clock, repair and a by-hand install as a person would, on loopback, with no Docker machine and no model key. Each release unpacks to about 1.5 GB, so check the disk first.
- **Journey.** `node_modules/.bin/tsx delorun/apps/tools/src/run-checks.ts --only journey` installs a release built from the worktree in a clean container and walks a person's whole use of it. It is a merge-only check, needs Docker and a committed worktree, and takes the longest.

A step that fails because the product does not do what it promises is a finding to report with its output, not a flake to retry. A failure of the harness itself is [read as one](../diagnose-a-check/SKILL.md).

## Cuts and the log

`cut-rc.ts` and `cut-nightly.ts` turn the runbook's steps into one command. Run each with `--dry-run` first: it prints the plan and the commands and runs nothing. A real cut is the owner's act. Every step is logged, a failure names the step and the next action, and the channel keeps serving what it served. A cut never tags, pushes or touches an installed home. If signing failed after a good build, run again with `--closures-from` at the same commit rather than rebuilding.

An external log can stop releases; a throwaway probe entry tells its fault from yours. When a cut stops at the log step, ask the log first: `node_modules/.bin/tsx delorun/apps/release/scripts/probe-log.ts --root <root file> --log-submit <url>` submits one entry over random bytes for each entry-key type the newest root lists, each signed by a key made for the probe, and prints `accepted` or `refused` for each. Exit 0 means the log accepts a listed type, 1 that it accepts none (the fault is the log's or the root's, not your build), 2 a usage error. Each probe leaves one entry in the log, so it is an act on that log: run it against a stand-in or a log you run, and ask the owner before you aim it at a public one.

## Publishing and deploying

Both are the owner's, from an approved runbook. These lessons are for whoever carries the runbook out, and for an agent who reads its output.

An object store's create-only write can answer 409 rather than 412 and drop the connection mid-upload; retry create-only writes. A refused create on a locked key can mean "already there", and a dropped connection leaves nothing half-published because the writes are create-only or conditional, so repeating one cannot publish twice. Never retry a plain refusal as though it were a dropped connection. A deployed service older than a new file format refuses it, so check that the deployed service is new enough before you publish a file in a new format, and read its refusal as a version gap, not as bad bytes.

A deployment tool's dry run can pass on an expired session; test with a call that needs deploy rights. A dry run proves the plan, not the login, so make one small call the tool cannot make without the right to deploy before the real step. A worktree without `lefthook-local.yml` cannot push tags: the pre-push hook refuses every push, tags included, and names `setup-worktree.ts`. Run `node delorun/apps/tools/src/setup-worktree.ts` in the worktree that will tag, and never skip the hook ([conduct](../../../AGENTS.md#conduct-on-a-shared-machine)).
