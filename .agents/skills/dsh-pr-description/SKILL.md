---
name: dsh-pr-description
description: Use when creating a deepseek-harness pull request, or when updating its description after later changes or a handled review round. Defines each description section, Issue references, verification, change-specific disclosures, and the Receipt with its role table, accountable person, task line and update timing.
user-invocable: false
---

# Writing PR descriptions

This skill defines what a Delorun PR description contains, how to write it, and when to update it. The [PR template](../../../.github/pull_request_template.md) supplies only the section headings and placeholders; this skill owns the requirements for each section. Every PR description follows this skill, including PRs created with `gh pr create --body-file`, which skips the template.

## Scope

- Write the complete description when you create the PR.
- After the PR exists, update the affected sections when the description no longer matches the PR, at times you judge suitable.
- Each PR in a stack has its own description, which covers only that layer's changes against its base branch.

## Description structure

Write the description in English, in British English and a plain style, whoever asks for it. The description uses the template's second-level headings, named exactly as [`.github/pull_request_template.md`](../../../.github/pull_request_template.md) names them and in this order: `## Problem`, `## Change`, `## Scope`, `## Verification`, `## Checklist` and `## Receipt`.

### Problem

- State the problem in one sentence.
- Reference at least one same-repository Issue with `Refs #N` for context. The Receipt's Task line carries `Fixes #N` when the PR resolves an Issue. PR numbers do not count as Issue references, and neither do references inside HTML comments, code fences, or inline code.

### Change

- Interface changes: summarize changes to commands (including repository scripts), flags, configuration keys, environment variables, public exports, plugin registration values, protocols, or persisted formats; write None when there are none.
- Behaviour changes: summarize results that users, models, developers, or the system can observe, including defaults, performance, timing, and output; write None when there are none. Changes to documentation and agent instructions, such as READMEs, AGENTS.md, and skills, are behaviour changes for the readers they guide.
- State only behaviour that the diff guarantees and the tests cover.

### Scope

- Say what the change leaves alone.
- When a file outside `delorun/` changes, name the Delorun feature the change serves.

### Verification

Verification starts with the test design, followed by the test entries.

**Test design**: summarize how the tests cover each item in Change and why that coverage is complete. Choose the form by change type:

| Change type | What the test design shows |
|---|---|
| Behaviour change | A behaviour matrix of scenario × behaviour before × behaviour after × covering test, showing which scenarios failed or differed before the change |
| Performance change | Before and after values per scenario, with the measurement conditions: machine, run count, and how the value is taken |
| Refactoring or migration without behaviour change | How the unchanged behaviour is shown: byte-for-byte comparison, unchanged snapshots, or old-versus-new comparison tests |
| Documentation only | How the content is checked: links, bilingual pairing, example compilation, or similar |

When the PR mixes change types, give one form for each type present. Items that Change lists as None need no test design.

**Test entries**:

- Add one entry per test method; state the command or steps visibly, and the behaviour it covers.
- List only tests that have run, with their results; add later runs when the description is updated. State whether the evidence comes from a local run or from CI.
- Put reviewable evidence, such as test output, screenshots, recordings, or logs, in that entry's `<details><summary>Proof</summary>` block; when the full output is long, the block may hold the command, the counts, and a result summary.
- A change to what people see has before and after screenshots, or says why it has none.

### Checklist

Tick each item in the template's checklist that applies, and leave the template's wording as it is.

### Change-specific disclosures

Write each disclosure in the section it concerns, usually Change, after a bold English label that names it, such as **Existing test behaviour**; do not add headings.

| Change | What the description states | Rule owner |
|---|---|---|
| Changing the behaviour an existing test describes | Why the behaviour changed | The Tests describe behavior rule in [root AGENTS.md](../../../AGENTS.md) |
| Raising a ceiling in `scripts/doc-budgets.manifest.json` | Each raised ceiling with its old and new value, and why the words are necessary | [Wordcount budgets](../../../docs/AGENTS.md#wordcount-budgets) |
| Changing product-user-visible GUI behaviour | An embedded demonstration GIF, with the disclosures that record-browser-gif requires beside the embed; for each GUI change without a GIF, a statement that none is embedded and why | [record-browser-gif](../record-browser-gif/SKILL.md#every-gui-pull-request-includes-a-gif) |
| Using a translation term the terminology list lacks | The source of the rendering, or a proposed rendering under pending terms | [Translation rules](../../../docs/i18n/translation-rules.md) |

## Receipt

The Receipt records which model took which role and who answers for the change. It is encouraged, not a gate. A receipt written by hand or by another tool is self-reported.

```markdown
## Receipt

| Role | Model | Effort | Tool |
|---|---|---|---|
| Plan | | | |
| Code | | | |
| Tests | | | |
| Review | | | |

- **Accountable person:** <the person who answers for this pull request>
- **Task:** Fixes #N

The accountable person answers for the pull request, whether or not an AI agent wrote it. A pull request written with an agent gets the same checks and review as any other.
```

- Keep the four role rows in this order, and the closing paragraph as it is. Leave a row's cells empty when no model took that role, and leave the whole table empty when no agent helped.
- Name the model as its maker names it, for example Claude Opus 5.5, with the effort level when the tool sets one, and the tool, for example Claude Code.
- Name the accountable person as the author, never by username. Leave out session ids, direct quotes, and the running or handling of checks and CI.
- The Task line names the Issue the PR resolves with `Fixes #N`; write `Refs #N` there when it resolves none.
- When the description is updated after the PR exists, rewrite the rows so that they cover all the work so far; do not append a history of changes.

## Creating and updating the description

1. Write the description to a file that git ignores, such as `.artifacts/pr/body.md`. Create the PR with `gh pr create --body-file <file>`, or update it with `gh pr edit <number> --body-file <file>`; when the description embeds a GIF, follow [record-browser-gif](../record-browser-gif/SKILL.md) and use `--attach`.
2. Before an update, save the current description with `gh pr view <number> --json body --jq .body`, and change only the sections that need it: keep content and media the author wrote, and remove statements that no longer match the code. When the description still has an old `## AI usage` section, an `## AI Usage` declaration block with a badge and a stage table, or the old `## Agent` and `## Human and Agent Roles` headings, replace it with the one `## Receipt` section; keep only one such section.
3. After writing, read the description back and confirm that all six sections are present, that the Receipt matches the work so far, and that no old `## AI usage` section, declaration block, badge, stage table or `## Human and Agent Roles` section remains.
