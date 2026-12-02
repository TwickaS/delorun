---
area: Plugins
section: Fixed
---

- A start no longer leaves out your latest change to a plugin when the change did not cause the failure. When another program holds the studio's port, Delorun now fails before any plugin loads and names the port. When a disk is full, over your quota or read-only, Delorun checks with a write of its own, keeps the change and prints the command that leaves it out. A failed check of the installed release also keeps it. Before, Delorun said the change broke the start and kept it out after you fixed the real cause, until you applied it again.
