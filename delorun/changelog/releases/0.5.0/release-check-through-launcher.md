---
area: Safety and privacy
section: Fixed
---

- The studio's release check, Check now and the background full check, runs `delorun verify` again when the npm launcher started Delorun. Before, the runtime refused the command line the launcher handed it, so the check never ran and the studio showed the runtime files as failed.
