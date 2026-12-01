# The pull request description

This page backs step 7 of [make-a-change](../SKILL.md). The [pull request template](../../../../.github/pull_request_template.md) supplies the section headings and placeholders; this page says what each section holds. Write the description in English, in British English and a plain style, whoever asks for it. The description uses the template's second-level headings, named exactly as the template names them and in this order: `## Problem`, `## Change`, `## Scope`, `## Verification`, `## Checklist` and `## Receipt`. A pull request made with `gh pr create --body-file` skips the template, so copy the headings.

Write the whole description when you create the pull request. Afterwards, update the sections that no longer match the pull request, and save the current text first with `gh pr view <number> --json body --jq .body`. Keep content the author wrote, and remove statements the code no longer supports. Create or update with `--body-file`, from a file that git ignores such as `.artifacts/pr/body.md`. Read the description back and confirm that all six sections are present.

## Description structure

### Problem

State the problem in one sentence. Reference at least one issue of this repository with `Refs #N`. The Receipt's Task line carries `Fixes #N` when the pull request resolves the issue; pull request numbers, and references inside comments or code, are not issue references.

### Change

- **Interface changes:** commands, flags, configuration keys, environment variables, public exports, plugin registration values, protocols and persisted formats; write None when there are none.
- **Behaviour changes:** what users, models, developers or the system can observe, including defaults, performance, timing and output; write None when there are none. A change to a README, `AGENTS.md` or a skill is a behaviour change for the readers it guides.

State only behaviour that the diff guarantees and the tests cover. Where a change needs a disclosure, write it in this section after a bold label, such as **Existing test behaviour**, and add no heading:

| Change | The description states |
| --- | --- |
| Changing the behaviour an existing test describes | Why the behaviour changed |
| Raising a ceiling in `scripts/doc-budgets.manifest.json` | Each raised ceiling with its old and new value, and why the words are necessary ([budgets](../../../../docs/AGENTS.md#wordcount-budgets)) |
| Using a translation term the terminology list lacks | The source of the rendering, or a proposed rendering under pending terms ([translation rules](../../../../docs/i18n/translation-rules.md)) |

### Scope

Say what the change leaves alone. When a file outside `delorun/` changes, name the Delorun feature the change serves.

### Verification

Start with the test design, then list the test entries.

**Test design.** Summarise how the tests cover each item in Change, and why that coverage is complete. The form depends on the change:

| Change type | What the test design shows |
| --- | --- |
| Behaviour change | A matrix of scenario, behaviour before, behaviour after and covering test, showing which scenarios failed or differed before |
| Performance change | Before and after values per scenario, with the measurement conditions and how each value is taken |
| Refactoring without behaviour change | How the unchanged behaviour is shown: a byte-for-byte comparison, unchanged snapshots or old-versus-new tests |
| Documentation only | How the content is checked: links, bilingual pairing, example compilation or similar |

When the pull request mixes types, give one form for each. A Change item that reads None needs no test design.

**Test entries.** One entry per test, with the command or steps and the behaviour it covers. List only tests that have run, with their results, and say whether each ran locally or in CI. Put reviewable evidence, such as output, screenshots or logs, in the entry's `<details><summary>Proof</summary>` block; for long output, give the command, the counts and a summary. A change to what people see has before and after screenshots, or says why it has none.

### Checklist

Tick each item that applies and leave the template's wording as it is.

## Receipt

The Receipt records which model took which role and who answers for the change. It is encouraged, not a gate, and a receipt written by hand or by another tool is self-reported.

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

- Keep the four role rows (Plan, Code, Tests, Review) in this order, and the closing paragraph as it is. Leave a row's cells empty when no model took that role, and the whole table empty when no agent helped.
- Name the model as its maker names it, such as Claude Opus 5.5, with the effort level when the tool sets one, and the tool, such as Claude Code.
- Name the accountable person as the author, never by username. Leave out session ids, direct quotes, and the running or handling of checks.
- The Task line is `Fixes #N` for the issue the pull request resolves, or `Refs #N` when it resolves none.
- When you update the description, rewrite the rows to cover all the work so far; do not append a history.
