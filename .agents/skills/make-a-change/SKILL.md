---
name: make-a-change
description: "Use when you change Delorun code, tests or documentation and take it to `main`: set up a worktree, run the checks the change reaches, commit to the standard and open one pull request per task."
---

# Make a change

One task is one branch, one worktree and one pull request. The conduct rules in [Conduct on a shared machine](../../../AGENTS.md#conduct-on-a-shared-machine) hold at every step; this skill never restates or loosens them. The steps below are the generic loop. [Steps only this repository's process has](#steps-only-this-repositorys-process-has) holds the commands, paths and tooling of this repository.

## 1. Start from the task

Take the task and read what it names. Change the task's owned paths and nothing else; when the work needs another file, stop and report. Change tests with the code, and update each README, guide page and public text that the change makes false, in the same pull request.

## 2. Set up a worktree

Branch off the current base into a worktree of its own, so that no other task shares your files:

```sh
git fetch origin && git worktree add -b <type>/<short-name> ../<short-name> origin/main
```

Run the project's own setup in each new worktree before its first commit, so that its hooks and dependencies are in place.

## 3. Run the checks the change reaches

Run the task's acceptance commands, then the project's checks for the files the change reaches, not the whole suite by default. Run each relevant check once: a passing check is not repeated because a commit or a push comes next, since the hooks check what the change reaches again. When a check fails, read the failure with the [`diagnose-a-check`](../diagnose-a-check/SKILL.md) skill before you change code. Run heavy commands of your own as the [`share-the-machine`](../share-the-machine/SKILL.md) skill describes.

A push hook can take many minutes: let it finish. Never skip a hook; when one blocks you, fix the cause or stop and report.

## 4. Commit to the standard

Commit what you tested and say what you did. A commit has a subject in the project's format, a body that says why, and the disclosures and sign-off the project requires. Inspect any files a commit hook fixed before you go on. A commit message never claims a check you did not run.

## 5. Keep the history honest

The [conduct rules](../../../AGENTS.md#conduct-on-a-shared-machine) say which branches you may rewrite and how to push one. After any rewrite, fetch the branch again and rerun the checks the rewrite invalidates.

- A branch's size is not its contribution. A branch that looks large may carry mostly what `main` already holds, and a rebase that prefers one side silently drops the other side's lines. Before you replace or abandon a branch, check line containment: every line the old branch added is in the new tree or was dropped on purpose. `git range-diff <base> <old-tip> HEAD` shows it, or diff `<base>..<old-tip>` against the new tree; a plain `git diff <old-tip> HEAD` also shows what `main` gained meanwhile.
- A history rewrite that adds trailers can duplicate files. When only messages should change, the new tip's tree must equal the old one: compare `git rev-parse <old-tip>^{tree} <new-tip>^{tree}`, and read the tree after any rewrite.
- Squash merges are never tested together, so two pull requests that each pass can break `main` when both land. After a merge, rebase the next branch on the new `main` and run its checks again before it lands.

## 6. Dependencies

A change to a manifest or lockfile runs the package manager's install and commits the lockfile it writes; on a lockfile conflict take the base's version and install again, never merge it by hand. pnpm skips versions younger than its minimum release age for about a day after they are published, so a bump to a brand-new release resolves to an older one or fails to resolve. Wait, or choose the older version. An exclusion from that age rule needs a reason beside it.

## 7. Open one pull request

Push the branch, then open one pull request for the task. The description says the problem, the change, its scope and the evidence: the commands you ran and what they printed. Update the description when a later commit makes it false.

Ask for a review, on a different vendor's model where one exists, and fix each serious finding in a new commit. Never merge your own pull request; the root [AGENTS.md](../../../AGENTS.md#rules-no-check-can-enforce) says who merges.

## Steps only this repository's process has

These steps belong to Delorun's own development process, not to a change in general. The [coding rules](../../coding-rules.md) say how the code is written, and the [tools README](../../../delorun/apps/tools/README.md) says what each check covers.

- **Task and worktree.** Claim the task as [How to start](../../../AGENTS.md#how-to-start) sets out. Then, at the new worktree's root and on the Node release that `.nvmrc` pins or a later one of its major (`nvm install` reads it), run `node delorun/apps/tools/src/setup-worktree.ts`. It writes the git-ignored `lefthook-local.yml`, installs the dependencies and the git hooks, and sets the merge drivers for the divergence ledger and the translation pairing records in the clone's shared configuration. It is safe to repeat. Without `lefthook-local.yml` none of Delorun's hooks run, and the installed `pre-push` hook refuses every push until the file extends `delorun/lefthook.yml`. Check that `git rev-parse --git-path hooks` holds `commit-msg`, `pre-commit` and `pre-push`. The first `pnpm check` in a new worktree is cold: it typechecks and, when no build exists, builds the artifacts itself.
- **Checks.** `pnpm check` selects the checks the changed files reach and runs them under the machine's budget:

  | To | Run |
  | --- | --- |
  | Catch the rules a change trips first, in seconds | `node_modules/.bin/tsx delorun/apps/tools/src/run-checks.ts --preflight` |
  | Run what the change reaches | `pnpm check` |
  | See the selection and its reasons without running it | `pnpm check -- --plan` |
  | Run the checks for one package or file | `node_modules/.bin/tsx delorun/apps/tools/src/run-checks.ts <path>…` |
  | Rerun one check | `node_modules/.bin/tsx delorun/apps/tools/src/run-checks.ts --only <id>` |

  [references/checks.md](references/checks.md) lists the test lanes, how to run one spec, coverage, and which evidence each kind of change needs.
- **Skipping a check on push.** `DELORUN_PUSH_SKIP` names checks that a push leaves to a later tier. It is not a hook skip. Use it only when the task or the person running the work says so, record why in the pull request, and when a hook blocks you, fix the cause or stop and report ([conduct](../../../AGENTS.md#conduct-on-a-shared-machine)). [references/checks.md](references/checks.md#skip-a-check) has the form.
- **Waiting on a long command.** Wait by its process id (`while kill -0 <pid>; do sleep 5; done`). A `pgrep -f` loop matches itself and never ends.
- **The commit standard.** [`check-commits.ts`](../../../delorun/apps/tools/src/check-commits.ts) holds it, and the `commit-msg` hook and the push gate both run it. A commit has a Conventional Commits subject (`feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert` or `style`), such as `fix(relay): refuse a stale token`; a `Signed-off-by` line, which `git commit -s` adds, with a pseudonym accepted; exactly one `Model:` line in the trailer block, naming the model and the tool, or `Model: none`; and a changelog fragment in the same push, or a `Changelog: none (<reason>)` trailer. Write the trailer with git, so that `Model:` comes last, after the sign-off: `git commit -s --trailer "Model: <model> via <tool>"`. [Rule 7](../../../AGENTS.md#rules-no-check-can-enforce) says who `Co-Authored-By` may name and why no commit links an agent session.
- **The changelog.** A change people can perceive adds one fragment per feature under [`delorun/changelog/unreleased/`](../../../delorun/changelog/README.md), and a later change to the same feature edits that fragment. Its `section` is one of Security, Added, Changed, Fixed, Removed or From upstream, and its `area` is one of the areas in that README. Run `node_modules/.bin/tsx delorun/apps/release/src/changelog/assemble.ts --list-unreleased` first to see where the change belongs. A feature nobody can reach yet goes in `delorun/changelog/pending/` with a `waits:` line. A release summary (`--summary` of a local release) is one plain line of at most 200 characters.
- **Translated pages.** Pairing records make queued branches conflict in turn: each merge that edits a translated page edits its `*.i18n.yaml` record. Resolve the English page, then re-record the pair with `node_modules/.bin/tsx scripts/verify-translation-pairing.ts --write <English file>` instead of merging the record by hand.
- **The pull request.** Open it on [the template](../../../.github/pull_request_template.md): Problem, Change, Scope, Verification, Checklist and Receipt. Write the description in a git-ignored file such as `.artifacts/pr/body.md` and create it with `gh pr create --repo <owner/name> --body-file <file>`; `gh` may default to the upstream remote, so always pass `--repo`. Say `Fixes #<number>` on the Receipt's Task line. [references/pull-request.md](references/pull-request.md) says what each section holds, how to show the tests and how to fill the Receipt.
- **The divergence ledger.** No check requires a ledger entry for a change outside `delorun/` any more, but `security` entries still bind: `gates:security-digests` fails a change to such a file until the lead re-reviews it and [`ledger-record.ts`](../../../delorun/apps/tools/src/ledger-record.ts) re-records its digest, and refuses a range that drops the entry while the file still differs from upstream. `gates:compiled-twins` refuses compiled output beside a TypeScript source in a fork-owned tree. See [The divergence ledger](../../../delorun/apps/tools/README.md#the-divergence-ledger).
- **The merge tier.** `pnpm check:merge` runs the merge-only checks too, and only a merge-tier pass lets a commit reach `main`. A maintainer runs it before merging; a task's author does not need to. `pnpm check:full` runs everything. The [tools README](../../../delorun/apps/tools/README.md#local-checks) gives each tier.
- **The check queue.** Heavy runs share the machine through a slot budget. The [`share-the-machine`](../share-the-machine/SKILL.md) skill covers the queue, the holds and `with-slots.ts`.
