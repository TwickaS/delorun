---
area: Commands
section: Fixed
---

- A running Delorun whose installed program changed on disk can be stopped and looked at again: `delorun stop`, `delorun status`, `delorun logs` and `delorun doctor` no longer need the program to pass its check, and `doctor` names the files that changed.
- `npx delorun@latest repair` no longer refuses while Delorun runs: it asks whether to stop it first, then repairs.
- `delorun stop --now` and the launcher's own stop no longer signal a process that a rewritten lock file names: they signal only a process that runs Delorun from this home's installed release.
