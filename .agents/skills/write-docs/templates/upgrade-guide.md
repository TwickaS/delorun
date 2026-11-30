# Template: upgrade-guide

Use this kind for `docs/upgrade-guide/v<version>/<item>/guide.md` and its Chinese sibling `guide.zh.md`, whose sections are `## 变更` and `## 迁移`. The tree has no folder index. The rules below are enforced by `pnpm run verify-upgrade-guides` (`scripts/verify-upgrade-guides.ts`).

## Frontmatter

```yaml
---
kind: upgrade-guide
description: "The externally perceptible surface that breaks and what replaces it."
---
```

## Skeleton

````markdown
# <Specific break, for example: `--profile` replaces `--preset`>

English | [中文](guide.zh.md)

## Change

State the old and new behavior of the surface and who observes it.

## Migration

1. Name the exact file, key, command, or symbol to change, with a before/after snippet when it is shorter than prose.
2. State how to confirm the migration worked.
````

## Scope, location, maintenance and length

An upgrade guide tells a reader who runs release vT what to change to run the next release. Write it in the change that introduces the break, not at release preparation.

- **Scope.** Only breaks someone outside the repository can observe after upgrading: `dsh` commands, flags and profile names; `cordis.yml`, patch, overlay and settings keys or accepted values; persisted user data (Session logs, SQLite stores, user data directories); SDK exports and JSON-RPC, HTTP or ACP messages; published package names and entry points. A pre-stable internal API whose consumers all change in the same change needs no guide. A Session-format change follows [type acknowledgements](../../../../docs/cookbook/reviewing-persistence-type-changes.md); its guide states only the reader's actions and links that record.
- **Location.** `docs/upgrade-guide/v<version>/<item>/guide.md`, where `<version>` is the `version` field of the root `package.json` when you write the guide and `<item>` is a kebab-case name of the changed surface. Each item directory holds exactly `guide.md`, `guide.zh.md` and `guide.i18n.yaml`: no index, no attachments. Delorun's own surfaces use `delorun/docs/upgrade-guide/` as [docs/AGENTS.md](../../../../docs/AGENTS.md) says.
- **Maintenance.** While the root version is unchanged, its directory describes the delta from vT to current `main`; update the guide in any later change that touches its surface, and delete it when the break is reverted. After a version bump, older directories are frozen and a new break goes into the new one. When a release lands while a pull request is open, move its guides to the new version directory. Never write a guide that spans more than one release.
- **Format.** Frontmatter with exactly `kind: upgrade-guide` and a one-sentence `description` naming what breaks; one `#` title; exactly `## Change` then `## Migration` in `guide.md` (`## 变更`, `## 迁移` in `guide.zh.md`); at most 500 words in `guide.md`, front matter included. `Change` states the old and new behaviour and who is affected; `Migration` lists ordered steps naming exact files, keys, commands or symbols, and how to confirm success.
- **Length.** When a guide needs more than 500 words, link source files or symbols instead of restating code, move rationale into an [Agent Note](../../../notes/README.md), and turn repeated mechanical steps into a script or command the guide invokes.
- **Verify.** `pnpm run verify-upgrade-guides`, `pnpm run verify-translation-pairing docs/upgrade-guide/v<version>/<item>/guide.md` and `pnpm run verify-md-links`.
