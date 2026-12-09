---
area: Install and update
section: Fixed
---

- When an update has committed but the new release cannot take over, Delorun starts again on the new release instead of staying stopped; if that release then fails its health check, Delorun goes back to the release you had. The home log (`delorun logs`) says which release runs.
