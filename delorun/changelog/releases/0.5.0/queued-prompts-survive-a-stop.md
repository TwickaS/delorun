---
area: Chats and workspaces
section: Fixed
---

- A message you queue while a chat is answering is no longer thrown away when Delorun stops, restarts or updates, including `delorun stop --now`, which cancels the running turn. It stays in the chat's queue and is answered first when you send your next message, as after pressing Stop.
