# Coding rules

These rules govern code and documentation in this repository. The root [AGENTS.md](../AGENTS.md) holds the rules on conduct, tasks and merging; read it first.

## Rules that are never traded away

The [threat model](../delorun/docs/security/threat-model.md) and [Trust page](../delorun/docs/guide/safety-and-updates/trust.md) state them in full. The root file holds the rules on honest claims and on the denial test a security change carries.

1. **Delorun holds no studio keys.** Delorun infrastructure never holds a studio's TLS or device keys, forges an approval or commands a machine; every relay passes encrypted bytes it cannot read.
2. **Updates never take a person's work away.** Nothing disables, deletes or rewrites a person's plugins, modes, settings, chats or workspaces without showing it first and keeping a way back.
3. **No personal data.** No secrets, postal addresses, personal email addresses or private infrastructure identifiers in files, commit metadata, logs, command lines or messages; the configured `delorun.com` commit identity is the exception. Public text names the product and the business Delorun, with support@delorun.com as the contact, and never carries a postal address.
4. **Clean history and names.** No private-repository commit enters this repository. The command is `delorun`, Delorun's packages use the Delorun npm scope, and no other author's package is documented as a way to run Delorun.

## Pre-stable APIs and released Session data

Public APIs are pre-stable; update every consumer. Follow [version/status](../docs/session-format-status.md) and [type acknowledgements](../docs/cookbook/reviewing-persistence-type-changes.md). [Adjacent migration](notes/implemented/architecture/2026-08-31-released-session-format-migrations.md) may add a version-named successor but never move, overwrite, or delete committed generations; predecessors imply neither fallback nor downgrade support. SQLite uses monotonic `SCHEMA_VERSION`.

Acknowledge [declared persistence-type changes](../docs/cookbook/reviewing-persistence-type-changes.md).

Record each externally perceptible breaking change immediately in an [upgrade guide](skills/write-docs/templates/upgrade-guide.md).

**Application launch.** Only `dsh` profiles launch supported Node apps; `delorun` runs them through the same profile runner; package bins, demos, and public SDK argv escapes are forbidden ([rule](../docs/architecture.md#application-launch)).

## Checks before a push

Before pushing, follow [make-a-change](skills/make-a-change/SKILL.md); do not merge before checks pass.

- A red full gate on `main` stops merges; quarantine a flaky test with an issue when it is first seen. Public CI runs without secrets; `test:expected` runs on the reference host.
- Match evidence to the surface: focused behavior tests, model/user-output snapshots, `doc-sync` for docs, built smokes for published paths, and real-API e2e for providers.
- Never default to the full suite or repeat a passing check for commit or push. CI owns exhaustive coverage and the platform matrix; rehearse all locally only by explicit request, for CI diagnosis, or for an irreducibly repository-wide change.
- `test:coverage`, not `test`, is the CI coverage gate ([why](../docs/testing.md)).
- Develop with `build:artifacts`; before claiming completion, run `build:check` after the latest `build:artifacts`, or `build` ([layout](../docs/development.md#typescript-project-layout)).
- **Web browser automation:** launch with `pnpm dsh web --patch apps/web/tests/pin-browse-picker.overlay.yml` to use the [in-page directory picker](../apps/web/tests/pin-browse-picker.overlay.yml); omit this override only when testing native picker behavior explicitly.

### Host sandbox failures

If a required `gh`, `pnpm`, build, test, or generator command fails because the sandbox blocks credentials, network, IPC, watching, or nested `sandbox-exec`, retry unchanged with the narrowest host escalation. Require sandbox evidence; never bypass test failures or the product sandbox.

## Secrets and `.env`

Windows packaging/signing: [required reading](../apps/desktop/windows-signing/README.md).

Delorun's local secrets are mode-0600 files `~/.config/delorun/<name>.env` outside the checkout, or Worker secrets; never configuration fields (`gates:secrets` refuses secret files in the checkout).

Real-API tests/demos read `DEEPSEEK_API_KEY`, optional `DEEPSEEK_BASE_URL`, and root `.env`. cordis.yml allows `!!js` (never `!js`) under plugin `config` and entry `disabled`; other metadata stays literal, so conditional composition also uses overlays ([primer](../docs/cordis-primer.md#loader-configuration)). Never commit credentials. CI e2e skips without a key; [testing.md](../docs/testing.md) owns key policy.

## Conventions

- Upstream packages use `@deepseek-ai/dsh-<name>` and Delorun's use `@delorun/<name>` under `delorun/`; [the root file](../AGENTS.md#layout) states the vendor naming rule. Workspace dependency sections use DSH `workspace:*`, vendor/native `workspace:~` ([rules](notes/implemented/process/2026-08-10-npm-release-sequences.md)).
- ESM everywhere (`"type": "module"`). Use package names across packages and `.ts` in local relative imports. Config subprocesses run built `lib/` under plain Node; source regressions use their declared launcher ([testing policy](../docs/testing.md#test-subprocess-launch-modes)). The `dsh` CLI source launch runs through tsx's ESM-only hook (`node --import tsx/esm`); modules it reaches must stay ESM (no CJS-only exports) ([source-launch contract](notes/implemented/architecture/2026-07-29-dsh-source-launch-tsx-esm.md)). Raw/Web `cordis.yml` bare plugins must appear in their resolver manifest's `dependencies`; `verify-cordis-config` enforces it.
- **Registrations are effects**: every contribution goes through `ctx.effect()` / `ctx.on()`; a registry's `register()` returns the disposer, directly or through its documented registration handle.
- **Typed events use declaration merging** and merge-extensible maps. Event JSDoc needs `@mode` and payload `@param`. Public service methods document parameters and non-void returns. `SessionEventMap` members are required-on-read unless the envelope carries `ignorable: true`. Bump `SESSION_FORMAT_VERSION` only when existing discriminators cannot prevent unsafe interpretation; same-version changes require safe reader behavior ([review](notes/implemented/process/2026-10-08-session-reader-compatibility-review.md)).
- **Switch on discriminant tags.** Closed unions end in `assertNever`; merge-extensible unions fall through a documented default.
- **Waterfall listeners MUST call `next()`** to delegate; returning without it short-circuits the chain ([semantics](../docs/cordis-primer.md#cordis-waterfall-semantics)).
- **Model-visible ⟺ logged**: anything that reaches a model request must be reconstructable from the session log; a new model-visible input requires a session event.
- **Session projections:** follow the [projection rules](../packages/session/session-projection/README.md#rules-for-a-projection) when creating, extending, or reviewing one, or migrating a fold helper to one.
- **Plugins, not loop changes**: new behavior goes on documented extension points; changing `agent-loop` requires updating docs/architecture.md.
- **A capability seam comprises Service Definition / Service Provider / Consumer roles.** It is complete, never one role; split only when roles evolve independently ([glossary](../docs/glossary.md#capability-seam)).
- **Prefer maintained dependencies over hand-rolling** when they genuinely delete owned code and tests ([policy](notes/implemented/process/2026-07-26-dependencies-over-hand-rolling.md)).
- **Explicit > implicit at package boundaries**: defaulting is an explicit `resolve(request): Spec` step in the owning implementation, never a hidden `?? default` inside `run()` (the `dsh-shell` request/spec split is the template).
- **No hardcoded tunables in plugins**: deployment-varying choices are validated `Config` fields changeable from cordis.yml; a `DEFAULT_*` constant or test hook is not configurability. Protocol constants, external specs, and security invariants stay fixed.
- **Misconfiguration fails loud** at load when self-contained, otherwise at the earliest resolvable point; never silently skip a missing referent.
- **Opaque cross-boundary ids are branded** (`Branded<B>` from `dsh-brand`), never bare `string`.
- **Trust TypeScript at typed same-process boundaries.** Do not add runtime validation, fallback behavior, or hostile-input tests solely for values the static interface requires; validate at parser/config, queued, model/tool JSON, durable/file, worker, process, and wire boundaries.
- **No new assertions to `unknown`** (`as unknown` or `<unknown>`). Preserve or reduce the exact legacy baseline; use typed values or validation for replacements ([rule](notes/implemented/process/2026-09-19-no-unknown-casts.md)).
- **Source plane vs artifact plane, never mixed.** Static gates and tests resolve workspace imports through tsconfig `paths` to `src` and pass on a clean tree; gates consuming built `lib/` declare that dependency ([layout](../docs/development.md#typescript-project-layout)).
- **Keep compiler faces explicit.** A package with both Host and Client programs exposes face-specific leaf configs and a solution-only root; repo-wide programs seed a face config, never the root solution ([layout](../docs/development.md#typescript-project-layout)).
- **Error handling:** use typed, structured failures and localized, actionable reports. Coded errors and expected tool failures use `HarnessError`. Define handling ownership, containment, and failure guarantees; stop dependent work and visibly report untrusted state or unknown outcomes. Follow [error-handling](skills/error-handling/SKILL.md).
- **An empty `catch` names the error** and why; keep its `try` to one statement.
- **Keep comments local.** Do not restate code, expand unrelated comments, or explain distant behavior without local need ([rationale](skills/write-docs/references/prose-standard.md)).
- **Ban `prove` + `nance`** ([rule](notes/implemented/process/2026-08-26-ban-ambiguous-origin-label.md)).
- **One source of truth per fact, in small modules with one owner.** Generate a copy and check it; never copy by hand. A stored-format change carries people's chats, settings and plugins forward, or the update names the one-way change and offers a copy first (the Session-data rules above govern upstream's formats).
- **Prefer symmetry for parallel values**; unexplained asymmetry usually signals a missed extraction.
- **Tests describe behavior, not correctness.** Change obsolete behavior with its tests; explain why in the PR.
- **Create Agent Notes only for durable decision rationale;** mechanical/local edits are exempt, including local UI changes ([scope](notes/README.md#when-to-write-one)). Archived notes are frozen: never edit or treat them as current authority ([archive policy](notes/README.md#archiving-and-deletion)).
- **Official plugin artwork:** obtain a maintainer's approval before landing a new glyph for an official or official experimental plugin.
- **Delorun's studio** changes through plugins on upstream's slots and theme layers, never by restyling upstream components; follow [studio-ux](skills/studio-ux/SKILL.md).
- **Client UI copy is locale-owned.** Route product text through typed dictionaries and `t` or localized primitive props; `verify-client-ui-i18n` rejects hardcoded copy ([decision](notes/implemented/architecture/2026-08-23-locale-owned-client-ui-copy.md)). English copy, including plugin titles, uses sentence case ([rule](skills/write-docs/references/prose-standard.md#required-coverage-by-prose-location)).
- **UI changes:** use [studio-ux](skills/studio-ux/SKILL.md) as the design and review entry point; load its references only as needed.
- **Testing policy** — [docs/testing.md](../docs/testing.md). Every non-trivial model- or product-user-visible change updates a keyless recorded-session snapshot; [snapshot ownership](../snapshots/AGENTS.md) reserves the top-level tree for session-driven cases and keeps other expected output owner-local. Fixtures replay on macOS/Linux; fix fixtures, not normalizers.
- **Design each tool's UI presentation up front.** Host presenters stay pure; Web cards derive from raw events and persisted result metadata ([cookbook](../docs/cookbook/adding-a-tool.md)).
- **Plan unit, e2e, and snapshot coverage** for capability seams, lifecycle paths, and transcript output; include missing snapshot-harness support in the same change.
- **Both SDKs project the loop.** Agent-loop, session-lifecycle, and `SessionEventMap` changes update the TypeScript and Python SDK expected outputs in the same PR; `pnpm run test` covers neither ([surfaces](../docs/testing.md#when-a-snapshot-test-is-required)).
- **Branches.** `main` is the trunk and the released line; each task is one branch in its own worktree and reaches `main` by one pull request.
- **Compatibility with stock.** Never remove or rename an upstream export, slot, tool action or public prop; add a deprecated alias instead.
- **Model-visible additions.** A Delorun addition the model can see sits behind its own validated `Config` switch that defaults to its parity value (upstream's behaviour) and is registered in C16's switch registry (`PARITY_SWITCHES` in `@delorun/contract-parity-composition`).
- **Tasks.** Change only the task's owned paths and use [contracts](../delorun/docs/contracts/README.md) as written; a needed contract change goes to a maintainer. Draft a task with [write-a-task](skills/write-a-task/SKILL.md).
- **Commits** carry a Conventional Commits subject, a DCO `Signed-off-by` (pseudonyms accepted) and a fragment under `delorun/changelog/unreleased/` or a `Changelog: none (<reason>)` trailer ([procedure](skills/make-a-change/SKILL.md#steps-only-this-repositorys-process-has)); the root file holds the rules on the `Model:` line, `Co-Authored-By` and session links. Versions stay `0.x` until the maintainers approve `1.0.0`.
- **Choose PR history deliberately.** Split independent changes and fix the introducing PR before propagation. Standalone/stack branches may merge-forward or rebase. Rewrites follow the [conduct rules](../AGENTS.md#conduct-on-a-shared-machine) and abort on remote movement; preserve an in-progress merge-forward checkpoint before taking a newer base ([rationale](notes/implemented/process/2026-08-02-native-github-stacks-and-optional-rebases.md)).
- **Labels:** one PR `kind/*`, all material `area/*`, and native Issue Type ([taxonomy](notes/implemented/process/2026-08-08-unified-github-label-taxonomy.md)).
- **PR descriptions:** write and update every PR description with [pull request guide](skills/make-a-change/references/pull-request.md); cite the task it implements.
- TODO markers: `FIXME`/`TODO`/`XXX` by urgency ([semantics](../docs/development.md)).
- Files end with exactly one trailing newline; `git diff --cached --check` (pre-commit) gates it.

## Defensive patterns

Read [docs/defensive-patterns/README.md](../docs/defensive-patterns/README.md), and for Delorun code [delorun/docs/defensive-patterns/README.md](../delorun/docs/defensive-patterns/README.md), before changing a package surface, remote service, client component or state, conversation or Session behavior, or lifecycle, concurrency, subprocess, and teardown code. Its [review principles](../docs/defensive-patterns/README.md#why-these-rules) apply per artifact.

## Type safety and documentation

Everything compiles under `strict: true` with `noImplicitAny`; every remaining `any` explains why narrowing is infeasible. Every module and export has concise JSDoc for its non-obvious contract; function-like exports include `@param`/`@returns`, as enforced by `verify-export-jsdoc`. Heritage-declared members, plugin-protocol slots, and constructors keep their docs at the declaring Service Definition, protocol, or class.

Comments and docs state complete contracts and context, not reasoning transcripts. Use direct, concrete terms. Do not use metaphors. Before writing `contract`, `boundary`, or `shape`, ask whether a more exact term names the subject: write `response fields`, `JSON validation`, or `ESM exports` instead of `response shape`, `validation boundary`, or `module shape`. Keep `contract` for preconditions, postconditions, invariants, compatibility promises, and other obligations that callers, callees, implementers, providers, producers, or consumers rely on. Keep a literal process, wire, security, transaction, or lifecycle boundary. Do not narrate control flow or tests, preserve review history, or restate code. Keep behavior, failure, timing, ownership, and safe-use facts; link the rationale. Use [prose standard](skills/write-docs/references/prose-standard.md) for decisions. Wire mechanically checkable invariants into an executed top-level gate and prove each changed acceptance path rejects an invalid case. Use narrow, justified exceptions instead of disabling a rule globally.

Docs accompany every code change: update affected README and JSDoc contracts together, a usable feature's user-guide page and a new Delorun concept's [glossary](../delorun/docs/reference/glossary.md) entry. Delorun's docs live under `delorun/docs/` in upstream's tiers, its decisions in `.agents/notes/`; upstream code's docs are edited in place ([placement](../docs/AGENTS.md#the-tier-taxonomy-one-home-per-fact)). Routine bilingual work follows [docs/AGENTS.md](../docs/AGENTS.md); only explicit user invocation may run `write-docs`. Current-state prose, one physical line per paragraph, one home per fact, and word budgets live there. Delorun-owned prose (everything under `delorun/` except `.zh.md`, plans and upstream's tree) uses British English; `verify-british-english` rejects the US spellings on its curated list, while code, identifiers and quoted program output keep their spelling (`<!-- us-spelling: quoted output -->` marks a quoted line).

## Security work

- Approval prompts stay few: aim for at most one approval or unlock per working session (unlocks that slide with use under a cap, setup asking once, no nagging timers), while computer-only actions and protected items stay refused.
- A channel that must refuse confined commands listens under `~/.delorun` (mode 0700, secrets 0600) and checks the per-start token; add no root-owned helper ([threat model](../delorun/docs/security/threat-model.md)).
- A Delorun tool with standing effects (another workspace's instructions, import, restore) asks every time; untrusted text reaches a chat through many channels.
- Logs never hold a secret; fuzz untrusted-input parsers with committed corpora; CI running pull-request code holds no write token and never uses `pull_request_target`.
- Human CODEOWNERS approve security paths, every trust-boundary change gets line-by-line review by a maintainer, and every trust-boundary package gets an independent review. Report vulnerabilities privately ([SECURITY.md](../SECURITY.md)).

## What needs a maintainer

Product-direction work, onboarding and first-run flows above all, presents two or three options with a recommendation to a maintainer and builds only the chosen one.

The root file lists what needs the owner's word first.

## Vendoring policy

`vendor/` packages are pinned source copies (manifest with upstream SHAs in [vendor/README.md](../vendor/README.md)). Update via the sync procedure there; re-apply or retire the logged local modifications; rerun `pnpm run test && pnpm run build`.
