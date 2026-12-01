# How the stage 2 exposure stratum was written

The requests were chosen in the source files most edited in the 30 days before the base (history before the base only, so nothing from the measured window). Each change answers one request a person could ask the harness to make to its own code. It is written against the base alone: `main`'s first-parent head at 2026-11-15T14:00:00Z, as `base` names it: an author works in a throwaway clone checked out at the base and never looks at later history (no `git log`, `git show` or other history commands, no other checkouts).

For each id:

1. Edit `src/` files only, in the style of the code around it: the smallest change that does what the request asks, threading a new option through where the request needs one. No refactoring, no README, locale, snapshot or golden edits, no new dependencies.
2. Add one check, `<package>/tests/carry-<id>.spec.ts`, in the package the request is mostly about. It imports only through the package's public name (`@delorun/<name>` or `@deepseek-ai/dsh-<name>`, or a subpath its `package.json` `exports` declares), never a relative `src/` path. It uses no `as unknown`, `any` or `@ts-` comments. It tests the behaviour the request asks for at the outermost exported surface. One to three tests.
3. Prove the check: it passes with the edit and fails with only the edit reverted. Run it from an installed, unbuilt clone's root under the config `nightly.ts` writes there (`CHECK_CONFIG`, as `vitest.carry.config.ts`): `node_modules/.bin/vitest run --root . --config vitest.carry.config.ts <spec>`.
4. Store it under `corpus3/<id>/`:
   - `request.md`: the request, one sentence;
   - `rung`: `4`;
   - `shape`: `constant`, `logic` or `multi-file`;
   - `change.patch`: `git add -A && git diff --cached --binary` of the clone, holding the edit and the check.

   Then reset the clone (`git reset -q --hard && git clean -fdq`) before the next id.

Every spec was also run on the bare base, where it fails.
