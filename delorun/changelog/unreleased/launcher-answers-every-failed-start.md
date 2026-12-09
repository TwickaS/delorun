---
area: Install and update
section: Fixed
---

- When the installed program fails its start check in any way, `delorun stop`, `delorun status`, `delorun logs` and `delorun doctor` still work: the launcher answers them from the home's records without starting the program. Before, only a changed file let them through; a home a 0.1.0 preview installed, a program this launcher cannot start, or a failed release-log check refused all four, so a Delorun still running could not be seen or stopped. For a changed program, `doctor` names the files that changed.
