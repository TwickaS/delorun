---
name: write-docs
description: "Use when writing, restructuring, reviewing or translating Delorun documentation, package READMEs, comments or interface text on the way to `main`: placement, kind-mapped metadata, bilingual pairs, prose coverage, reasoning-transcript leakage and fact-checking."
---

# Write docs

The documentation standard in practice: every page is findable, readable by a newcomer and exact enough for agents and maintainers. This skill covers placement, metadata, bilingual pairs, fact-checking, prose judgement and clean-up of leaked reasoning. The tiers, budgets and slop checklist live in [docs/AGENTS.md](../../../docs/AGENTS.md); read it first, and link it, never restate it. Delorun's own prose is British English, as that file says.

## Workflow

Keep the common reader path short, but never delete failures, ownership, limits or other contracts merely to save words.

1. Read the root and nearer `AGENTS.md` files, the [documentation standard](../../../docs/AGENTS.md), the target page, its source and tests, its navigation owner and its bilingual record.
2. Classify the page by one job and one reader: quick start, task guide, tutorial, architecture overview, package or subsystem reference, generated reference, agent instruction, decision record or scratch.
3. Place it at its nearest owner. Package contracts sit beside package code; `docs/` and `delorun/docs/` hold cross-package learning, user guides and architecture, each in its tier.
4. Define the reader's starting state, the outcome they can observe, the likely failure and its recovery, and the next useful depth, before writing details.
5. Add the YAML metadata with the `kind` that maps to this page's template, then write in order: `Summary`, `Table of Contents`, user-facing content, developer-facing content, optional `Further Exploration`, final `Dev Note`, where the page type allows.
6. Update the bilingual counterpart in the same pass, with headings, lists, tables, code, links, front matter and physical line count aligned. Delorun's pages under `delorun/docs/` are pairs too; feature work edits English and re-records the pair, as [docs/AGENTS.md](../../../docs/AGENTS.md#writing-rules) says.
7. Verify every claim against code, tests, generators, package metadata or a current decision owner, and run what the page tells the reader to run (next section).
8. Run the docs gate as [make-a-change](../make-a-change/SKILL.md) describes, then re-read the whole diff for correctness, then for brevity.

## Fact-check: test, do not assume

Documentation states how the product behaves today. For an operation claim, the only admissible evidence is having run it. This holds for every new page and every new paragraph that claims a command, default, error or platform difference.

1. **Classify the subject before writing install guidance**, from facts and not from the folder name. A `dsh.bundle.patch` entry in `package.json` makes a bundle, installed with `dsh plugin --profile <name> add <package>`; an `apply` export or a default service export makes a plugin, mounted as a `cordis.yml` row; a plain module API is a library with no install path. Each shape has its own template.
2. **Run every claimed operation against the current checkout**, exactly as the page will show it, and write down only what you observed: output, warnings, failure modes. If a claim needs a key or a network you lack, say so and name who can verify it.
3. **Delete what you could not reproduce.** Never carry a command, field or default from memory or from a neighbouring README. When a claim fails, fix the claim, not the test.
4. **Compare old pages with `origin/main`.** Before revising an existing page, `git fetch origin` and read the section against `origin/main`; the pairing record holds the last confirmed text of either side. A stale line on `main` is still wrong: correct it against the code.
5. **Re-record the pair after every edit** with `pnpm run verify-translation-pairing --write <pair>`.

## Kinds and templates

The `kind` field selects exactly one template in [`templates/`](templates/). Scripts read these files by path (`scripts/doc-standard.spec.ts`, `scripts/verify-package-readme-summaries.ts`), so their names and headings stay as they are. The [metadata reference](references/metadata-links-i18n.md#the-kind-system) derives each kind from mechanical facts.

| `kind` | Template | Use |
|---|---|---|
| `package-group` | [package-group.md](templates/package-group.md) | Group maps (`packages/README.md`, `packages/<group>/README.md`) |
| `package-reference` | [package-reference.md](templates/package-reference.md) | A Cordis plugin or service package |
| `package-library` | [package-library.md](templates/package-library.md) | A package with no plugin surface |
| `package-bundle` | [package-bundle.md](templates/package-bundle.md) | A package declaring `dsh.bundle.patch` |
| `persistence-change` | [persistence-change.md](templates/persistence-change.md) | A dated type-transition record in `docs/persistence-changes/` |
| `persistence-release` | [persistence-release.md](templates/persistence-release.md) | A pinned-tag release comparison |
| `persistence-format` | [persistence-format.md](templates/persistence-format.md) | A historical Session format checkpoint |
| `upgrade-guide` | [upgrade-guide.md](templates/upgrade-guide.md) | One externally perceptible break, `docs/upgrade-guide/v<version>/<item>/guide.md` |

Open the template before writing and follow its skeleton and rules. Add a kind only with its own template, a documented position or declared owner and a focused check that maps documents to it.

## Voice rules

- **The Summary says what the subject does.** It describes what a reader can do with it: outcomes, when to choose it, its main cost, never its role, type or internal identity. Leave out source identifiers unless the reader uses them in configuration, a command or a public API.
- **Developer sections explain, never enumerate.** Folded implementation text gives the design concept, architecture and rough dataflow, and links code for exact detail. No API catalogues, column lists, payload enumerations or JSDoc restatements.
- **The Dev Note is the only slop zone.** Partial ideas, scratches and undecided directions live there, marked non-authoritative. Every other section is polished, current-state prose.
- **Current state only.** Ordinary pages describe the code as it is. Persistence records keep historical type evidence; an upgrade guide describes the change from its release to the next; Agent Notes and postmortems keep their own history.
- **Controlled technical English.** Give each sentence an actor and one main action where ambiguity could change behaviour; one term per concept; direct verbs; split stacked instructions; keep modality and exceptions. [references/style.md#controlled-technical-english](references/style.md#controlled-technical-english) sets the discipline. Never shorten a sentence at the cost of precision.

## Prose, comments and leaked reasoning

- [Prose standard](references/prose-standard.md): write enough to keep the contract, then remove transcripts, repetition and decoration. It sets what each kind of prose location must cover (JSDoc, module and inline comments, tests, READMEs, Agent Notes, prompts, diagnostics) and the complete-proposition rule: keep every actor, condition, modality, exception and consequence. [Examples](references/prose-examples.md) calibrate it.
- [Trimming leakage](references/trim-leakage.md): prose written from the authoring session's vantage (dead decision citations, "used to", "this PR", reviewer-addressed justifications, planning hedges) is restated from the repository's vantage or deleted. The one test: could a reader at `main`, without any session transcript, resolve every reference? [Recall batteries](references/recall-batteries.md) are the probes.
- Never edit `vendor/` or `.agents/notes/archived/`; archived Agent Notes are frozen.

## Translation

Routine pair updates follow the one-pass rule in [docs/AGENTS.md](../../../docs/AGENTS.md#writing-rules) and the [i18n contract](../../../docs/i18n/README.md). Load [references/translate-docs.md](references/translate-docs.md) only when the person asks for the extended workflow: generated briefings, delegated translation, a whole-document translation or scoped pairing verification.

## Audit, budgets and website

- **Audit.** Read [docs/AGENTS.md](../../../docs/AGENTS.md) for hierarchy, forms and the slop checklist and apply its authoring order; then use the cheapest probes first (grep a distinctive phrase for duplicated rules, [trim-leakage](references/trim-leakage.md) for transcripts, `pnpm run verify-doc-budgets --list` for outliers). If removing prose would change a promised behaviour, propose the behaviour change first with [find-simplifications](../find-simplifications/SKILL.md). [Quality criteria and validation](references/quality-and-validation.md) lists the definitions and checks.
- **Budgets.** `pnpm run verify-doc-budgets` holds standing documents to [the manifest](../../../scripts/doc-budgets.manifest.json); a red gate follows relocate, condense, raise as in [docs/AGENTS.md](../../../docs/AGENTS.md#wordcount-budgets).
- **Website.** Upstream's VitePress projection is a tested copy of repository Markdown, never a second one: edit the canonical source, add one manifest entry for a new page, never touch `website/.generated/`. Delorun's own site is described in `delorun/apps/docs/README.md`. See [website-sync.md](references/website-sync.md). Building a site is not publishing it; publishing is the owner's step.

## References

- [Metadata, links and bilingual pairs](references/metadata-links-i18n.md): front matter, the kind system, link rules, line alignment, the pairing record.
- [Structure and hierarchy](references/structure-hierarchy.md): section order, summaries, user-to-developer progression, placement.
- [Page style](references/style.md): short Summary, separators, folds, emphasis.
- [Review criteria](references/review.md): the newcomer test, evidence checks, README review, verification commands.
- [Quality criteria and validation](references/quality-and-validation.md): brief, intuitive, friendly, accurate, agent-readable, newcomer-complete; what to validate per format.

The `session-persistence-jsonl` README pair ([English](../../../packages/session/session-persistence-jsonl/README.md), [Chinese](../../../packages/session/session-persistence-jsonl/README.zh.md)) is the reference example: searchable YAML, Summary and contents, user-to-developer progression with a folded developer section, Further Exploration, the Model Experience and Known Limitations sections and a final Dev Note.
