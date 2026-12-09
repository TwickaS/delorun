---
area: Commands
section: Fixed
---

- A `delorun` command that a chat runs inside a sandbox that hides Delorun's folder now says so and where to run it instead, before it reads anything. It no longer advises changing the folder's permissions, fails on a read-only file system, or reports that Delorun is not running. In a sandbox that does not hide the folder, `delorun` runs as before, and `delorun plugin new` and `delorun plugin check` run in either.
- `delorun plugin new` works again on Delorun built from a source checkout, where it stopped with "Cannot find module '@deepseek-ai/dsh/package.json'".
