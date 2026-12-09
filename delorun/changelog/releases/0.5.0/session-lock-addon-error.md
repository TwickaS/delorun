---
area: Chats and workspaces
section: Fixed
---

- When a chat cannot be saved because the native lock addon is missing or cannot load, its error now names the addon and, for a source checkout, the command that builds it (`pnpm run build:native-system`), in place of a bare file path. Nothing is written without the lock.
