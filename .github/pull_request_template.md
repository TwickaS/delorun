<!-- Fill in this description following .agents/skills/make-a-change/references/pull-request.md. -->

## Problem

<!-- One problem only. Reference an issue or discussion in this repository with Refs #N; the Receipt's Task line carries Fixes #N. -->

## Change

<!-- What the pull request changes. -->

## Scope

<!-- What it leaves alone. If a file outside delorun/ changes, say why and name the Delorun feature the change serves, so maintainers can record why Delorun differs from upstream there. -->

## Verification

<!-- How you found the problem, how you checked the fix and what you saw. A change to what people see needs before and after screenshots. -->

- <!-- Test item. -->

  <details>
  <summary>Proof</summary>

  </details>

## Checklist

- [ ] Each commit carries a `Signed-off-by` line from `git commit -s` (a pseudonym is accepted) and one `Model: <model> via <tool>` line, or `Model: none`.
- [ ] A visible change has a recording, or the Verification section says it is a small fix and a maintainer records it at merge.
- Changelog: a fragment path under `delorun/changelog/unreleased/`, or `Changelog: none (reason)`.

## Receipt

<!-- Encouraged, not a gate. A receipt written by hand or by another tool is self-reported; filling it in for work run in Delorun is later harness work. One row per role; leave a row empty when no model took it. -->

| Role | Model | Effort | Tool |
|---|---|---|---|
| Plan | | | |
| Code | | | |
| Tests | | | |
| Review | | | |

- **Accountable person:** <!-- The person who answers for this pull request. -->
- **Task:** Fixes #N

The accountable person answers for the pull request, whether or not an AI agent wrote it. A pull request written with an agent gets the same checks and review as any other.
