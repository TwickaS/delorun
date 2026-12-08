---
area: Install and update
section: Fixed
---

- On the home of a 0.1.0 preview, the launcher now says that the home was installed by a preview whose signing root is retired, and that `npx delorun@latest repair` installs the current release into the same home and keeps your chats, settings and keys. It used to report the installed program as changed (`RUNTIME_CHANGED`), which read like tampering.
