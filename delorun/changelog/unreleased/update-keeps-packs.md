---
area: Install and update
section: Fixed
---

- `delorun update` no longer rolls back when the profile has the release's own plugin packs installed. The new release judged the packs by the previous release's folders, refused them as stand-ins for its own bundles and failed its health check.
- After an update, the commands a chat runs no longer have the previous release's `delorun` folder on their `PATH`.
