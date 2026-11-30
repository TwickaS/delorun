---
name: diagnose-a-check
description: "Use when a Delorun check, hook or push fails on a branch aimed at `main` and you must read the failure before blaming your code: sandbox refusals, stale builds, gate refusals, hook environment, live measurements."
---

# Diagnose a check

A failed check usually names its own cause. Read it before you change code, loosen a check or retry. The [conduct rules for a shared machine](../../../AGENTS.md#conduct-on-a-shared-machine) hold throughout: a hook that blocks you is fixed at its cause, never skipped.

## Start from the evidence

1. `node_modules/.cache/delorun-checks/report.json` holds each check's status, reason, duration, peak memory and whether a stored pass served it. `node_modules/.cache/delorun-checks/logs/<check>.log` holds its full output. Read the first failure, not the last line.
2. Rerun the one check: `node_modules/.bin/tsx delorun/apps/tools/src/run-checks.ts --only <id>`, through [the queue](../share-the-machine/SKILL.md). A failure that disappears when the check runs alone points to load or order, and [test-reliability](../test-reliability/SKILL.md) takes it from there.
3. `node_modules/.bin/tsx delorun/apps/tools/src/run-checks.ts --list` prints the catalogue, and `pnpm check -- --plan` prints the selection with each reason and cache state, running nothing.
4. Sort the failure into one of the classes below before you edit anything.

## The gate says why it refused

Read the gate's own refusal line before suspecting the hook, the queue or GitHub. The runner and the hooks refuse with a sentence that names the cause and the fix, and most "the hook is broken" reports are that sentence unread. For example, an unknown name in `DELORUN_PUSH_SKIP` fails the hook: the run stops before any check starts with `--only and --skip name no check: <names>; the catalogue is printed by --list`. A push from a worktree without its hooks file is refused and names `setup-worktree.ts`. A push of `main` that leaves checks out is refused and names the variable to unset. Fix what the line names.

## Build state first

Stale build output lies. Some checks fail, or report old signatures, until the artifacts are rebuilt at the commit under test. A rebase, a pull or a branch switch can leave `lib/` folders and the build stamp from another commit.

A spec that needs a build fails with "missing file" in an unbuilt tree; treat that as build state first. The runner's own message names the fix: a spec never builds a package, and one that finds a built package missing names `--only build:delorun`. Rebuild with `--only build:artifacts` for upstream's bundles and `--only build:delorun` for Delorun's packages, then rerun the failing check. The build stamp is `.dsh-build/build-stamp.json`; `journey` and `tests:closure` accept a build only when it names `HEAD` and no tracked file differs. Only when the failure survives a build at the current commit is it a code failure.

## Sandbox specs fail together

A running Docker client holds an abstract Unix socket, and the sandbox then refuses to run under the shared network, failing every sandbox spec running at that moment. The signature is several unrelated sandbox specs failing at once with an abstract-socket refusal, and passing minutes later with no change.

List the abstract sockets with `ss -lx` (their names start with `@`), find the process that holds one and wait for it, or run the specs again once it ends. Do not accept the risk in the spec or weaken the refusal to get a pass: [the rules](../../../AGENTS.md#rules-no-check-can-enforce) forbid weakening a denial assertion. A probe of your own that listens on an abstract name is machine-wide too, so run it only inside a private network namespace (`unshare --net`, with `--map-root-user` when you are not root).

## Measure while the run is live

Measure while the run is live; a port or a kept root checked after the run ended misleads. A server's port is free again and its scratch root is gone or belongs to a later run. While the check runs, read the listening ports with `ss -ltn`, the process tree with `ps`, the run's grant with `run-checks.ts --queue` and the scratch folders it made. Afterwards only `report.json` and the log are evidence, so copy what you need from them before the next run rewrites them.

## Hooks run with git's variables set

Git exports `GIT_DIR` and `GIT_WORK_TREE` to hooks, so `git status` on another checkout from inside a hook reads the pusher's index. The result lists the pusher's own files as that checkout's changes, and a check built on it refuses or passes wrongly. In a hook, or a script a hook starts, run git for another checkout with the variables removed: `env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE git -C <checkout> status`. The runner's shared-checkout guard does this for every read it makes.

## Report what you ran

Name the commands you ran and what they printed ([honest claims](../../../AGENTS.md#rules-no-check-can-enforce)). A class you could not confirm is reported as unconfirmed, with the evidence that is missing.
