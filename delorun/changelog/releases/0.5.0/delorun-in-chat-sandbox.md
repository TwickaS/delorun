---
area: Commands
section: Fixed
---

- A `delorun` command that a chat runs inside its sandbox, where Delorun's folder is hidden, now says so and where to run it instead, before it reads anything. It no longer advises changing the folder's permissions, fails on a read-only file system, or reports that Delorun is not running. `delorun plugin new` and `delorun plugin check` still run there.
- `delorun plugin new` works again on Delorun built from a source checkout, where it stopped with "Cannot find module '@deepseek-ai/dsh/package.json'".
