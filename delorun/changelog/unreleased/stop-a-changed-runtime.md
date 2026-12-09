---
area: Commands
section: Fixed
---

- `npx delorun@latest repair` no longer refuses while Delorun runs: it asks whether to stop it first, then repairs.
- `delorun stop --now` and the launcher's own stop no longer signal a process that a rewritten lock file names: they signal only a process that runs Delorun from this home's installed release.
