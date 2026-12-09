---
area: Install and update
section: Changed
---

- `delorun update` no longer waits for running chats to finish their turns: each chat pauses at its next step, and once the new release runs it goes on with that step in the same turn. When the update goes back on its own, the chat goes on in the release you had. Helpers and background jobs still finish first.
- An update started from the studio's Settings → Updates pauses running chats too, as `delorun update` does, and they go on after the update. The dialog says so: **Pause chats, then update**, or **Stop chats and update**. Going back from the studio still waits for running chats to finish.
