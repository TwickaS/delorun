---
area: Commands
section: Fixed
---

- When the disk is full, every `delorun` command now says so instead of stopping with a bare `ENOSPC`. The message names the folder Delorun could not write to, usually the Delorun home, and says how much space was free, or that your disk quota is used up. It asks you to free space or have the quota raised. A disk that has become read-only is named as that, too.
