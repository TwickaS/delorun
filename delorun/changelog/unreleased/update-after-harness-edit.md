---
area: Install and update
section: Fixed
---

- After you apply a change to Delorun itself, `delorun update` ends with the new release running. Before, the update committed and then the new release could not take over, so Delorun was left stopped.
- When an update has committed but the new release cannot take over, Delorun starts again on the new release instead of staying stopped; if that release then fails its health check, Delorun goes back to the release you had. The home log (`delorun logs`) says which release runs.
