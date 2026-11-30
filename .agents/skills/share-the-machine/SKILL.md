---
name: share-the-machine
description: "Use when running builds, checks or tests for Delorun work toward `main` on a machine that several agents and a person share: slots, memory, disk, holds, stuck queues, shell start-up changes, and container or network oddities."
---

# Share the machine

Other agents and the owner work on this machine while you do. Heavy commands wait their turn in one queue, and the [conduct rules for a shared machine](../../../AGENTS.md#conduct-on-a-shared-machine) hold whatever this skill says: no `sudo`, no stopping processes by a name pattern, no `git stash`, no scripts in a scratch folder. The queue's full rules are in the [tools README](../../../delorun/apps/tools/README.md#local-checks); this skill is how to live with it.

## Put every heavy command through the queue

The queue grants CPU slots, memory and disk-heavy places, first come, first served. `run-checks.ts` asks for them itself. Your own builds, compiler runs and focused test runs ask through `with-slots.ts`:

```sh
node_modules/.bin/tsx delorun/apps/tools/src/with-slots.ts --slots 4 --disk -- <command> [args...]
node_modules/.bin/tsx delorun/apps/tools/src/with-slots.ts --slots 2 -- node_modules/.bin/vitest run --config delorun/vitest.config.ts --maxWorkers=2 <spec>
```

- `--slots <n>` is the number of slots (default 4). The command runs with the grant in `DELORUN_SLOTS`; hand it to a test runner as `--maxWorkers=$DELORUN_SLOTS`.
- `--disk` takes a disk-heavy place. Use it for an install, a build, a generator, the documentation site and the fork suite, because a shared disk saturates before the CPUs do.
- `--memory-gib <n>` declares the memory the command needs. Without it the queue reserves the slots' share of the budget.
- `DELORUN_CHECKS_SLOTS`, `DELORUN_CHECKS_MEMORY_GIB` and `DELORUN_CHECKS_DISK_RUNS` override the machine's budget. Leave them as the machine sets them: a figure above the machine's real memory is how it runs out.
- Keep the repository, its worktrees and the package store on the Linux file system. The conduct rules forbid work under `/mnt/c` from WSL.

A run of a few small checks, the pre-commit tier and `run-checks.ts --preflight` take no slots. `node_modules/.bin/tsx delorun/apps/tools/src/run-checks.ts --queue` prints the machine hold, the budget and its derivation, the holders with their slots, memory and how long each has held, and the waiting requests in serving order. A waiting run prints why it waits and its place.

## Holds and the quiet queue

A hold stops the queue from granting anything new, so one person can have the machine for a measurement or a fix:

```sh
node_modules/.bin/tsx delorun/apps/tools/src/run-checks.ts --hold "<reason>" --allow <worktree>
node_modules/.bin/tsx delorun/apps/tools/src/run-checks.ts --unhold
```

Every request waits with `machine held: <reason>` unless it runs inside an allowed worktree (repeat `--allow`). Holders already running are not interrupted. Write the reason so a waiting agent can tell whose hold it is and what ends it.

A message reaches an agent running in another process only between its tool calls; a hold it took can outlive the message asking it to stop, so stop it by process id. List the process ids first (`ps -eo pid,etime,args` and read the result), stop the one that runs the work by its id, and lift the hold with `--unhold` once the person who asked for it, or the lead, agrees. Never match by a name pattern.

## A stuck queue

The check queue has no liveness check: a hung spec can hold slots for a long time, and a changed budget can leave a stale slot file behind. The queue removes the files of a dead process by itself, but not the files of a live one that has stopped making progress, and a file written under an older budget keeps its old figures.

When a run waits far longer than the holders in `--queue` explain, compare each holder's age with the checks it runs. Open its log under `node_modules/.cache/delorun-checks/logs/`. If the process id is alive and the log has not moved, tell the lead or the owner with the holder's id, its age and the log's last line. Do not delete another run's slot files, and do not stop its process unless the person who owns the run, or the owner, asks. A budget change that strands a file is the owner's to clear.

## Shell start-up changes reach later processes only

A change to a shell's start-up file reaches only processes started afterwards. An agent, a hook, a watcher or a long build that already runs keeps the old `PATH` and variables. Restart the tree that needs the change, or export the variable on the one command (`PATH="<dir>:$PATH" <command>`). A symlink into a directory already on the running `PATH` also works. Read what a running process holds (`tr '\0' '\n' < /proc/<pid>/environ`) before you assume it saw your edit.

## Locks and polling writers

A lock timeout that names your own process id is re-entry, not contention. Waiting longer, or hunting for another holder, cannot help: some path of yours takes a lock it already holds, and the lock is not reentrant. Find the second acquisition and remove it. Polling writers can starve each other: two writers that retry on a fixed pause meet again at the same moment, and one never wins. Give a poll a growing pause with a random part, or let the queue's first-come order decide.

## Containers and networks

A VPN exit node can route container replies into the wrong routing table. A request reaches the container, the reply leaves by another route and the client times out, so the container looks dead. Check routing before blaming the container: `ip route get <address of the container>` and `ip rule` show which table answers, and a request from inside the container to the host shows whether the replies return. Report a routing fault to the owner; changing routes needs root.

Membership of the `docker` or `lxd` group is root-equivalent: each hands its member a daemon that runs as root. Never add an account to one, and never use one to get past a refusal. A step that needs root goes to the owner. The release tooling's [runner isolation check](../../../delorun/apps/release/README.md#the-runners-account) refuses such an account near a signing key for the same reason.

A remote command gets no terminal. A command sent to another computer in one line cannot prompt, page or ask for a password: it hangs or fails, and a tool that tests for a terminal behaves differently from the way it does in your session. Give it its answers as flags, turn pagers off and read its exit status.

A check that a fix ignores reports too late. The lighter tiers leave checks out, and a check your change's selection skipped runs later, at the merge tier, where a failure costs a full turn of the queue. `pnpm check -- --plan` lists what a lighter tier left out as "left for the merge tier". Run each of those with `run-checks.ts --only <id>` through the queue while the change is still yours.
