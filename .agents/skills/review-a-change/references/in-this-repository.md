# Checks that belong to this repository

These checks back [review-a-change](../SKILL.md) and rest on this repository's own documents and process. A review that serves a person's own install can skip those that name a page that install does not carry.

- **Agent Notes.** An [Agent Note](../../../notes/README.md) records design rationale. Treat disagreement with one as a design discussion, not an automatic veto. A pull request that implements a proposed note moves it to `implemented/` and rewrites it as present-tense shipped state in the same diff; check its paths, names and mechanisms against the code. Archived notes are frozen: never ask for an edit to one.
- **Core type documentation.** A change to spine or seam vocabulary updates the matching [subsystems](../../../../docs/subsystems/README.md) page and any `type-equiv` entry. Internal types need no catalogue entry.
- **Disposal tests.** Each new registry contribution passes the disposal tests that [packages/AGENTS.md](../../../../packages/AGENTS.md) requires.
- **Interface copy is locale-owned.** Reject product text embedded in JSX, templates, helper returns, accessibility attributes or primitive defaults. Require typed dictionary keys, the standard `t` seat or explicit localised props, `verify-client-ui-i18n`, and behaviour evidence in each affected locale. Keep user, model and wire data and code tokens verbatim.
- **Interface changes.** Apply the review loop of the [`studio-ux`](../../studio-ux/SKILL.md) skill to the cumulative visible diff. A missing required inspection is a gap; a missing optional report is not.
- **Transcript changes.** A change visible to a model or an editor updates a snapshot or says why none applies. Read the expected-output diff as a behaviour change, not formatting noise.
- **Bilingual changes.** Compare meaning and terminology on both sides against the [translation rules](../../../../docs/i18n/translation-rules.md) and the [terminology list](../../../../docs/i18n/terminology.md). A passing pairing record does not prove the translation is good.
- **The divergence ledger.** A changed or added file outside `delorun/` has its ledger entry, and a file that moves a gate is a `security` entry whatever path rule matches it. See [The divergence ledger](../../../../delorun/apps/tools/README.md#the-divergence-ledger).
- **Commits and the description.** The commit standard is held by the commit hook and the push gate; check the [pull request description](../../make-a-change/references/pull-request.md) for the disclosures it requires, and for a Receipt that matches the work.
