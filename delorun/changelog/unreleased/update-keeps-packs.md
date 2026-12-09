---
area: Install and update
section: Fixed
---

- `delorun update` no longer rolls back when the profile has the release's own plugin packs installed. The new release judged the packs by the previous release's folders, refused them as stand-ins for its own bundles and failed its health check.
- After an update, the commands a chat runs no longer have the previous release's `delorun` folder on their `PATH`.
- `delorun update` no longer rolls back when a pack added since Delorun last started has a row that is off until you set it up, such as the browser pack's Chrome DevTools row. The update's health check took that row for one the new release turned off.
- An update's health check now also notices when a pack's row added since Delorun last started is missing after the update, as it already did for rows present at the start.
