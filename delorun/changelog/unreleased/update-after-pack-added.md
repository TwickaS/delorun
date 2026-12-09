---
area: Install and update
section: Fixed
---

- `delorun update` no longer rolls back when a pack added since Delorun last started has a row that is off until you set it up, such as the browser pack's Chrome DevTools row. The update's health check took that row for one the new release turned off.
- An update's health check now also notices when a pack's row added since Delorun last started is missing after the update, as it already did for rows present at the start.
