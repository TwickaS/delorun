---
area: Commands
section: Fixed
---

- A run at the head of the machine queue no longer waits indefinitely while smaller runs keep starting beside it. Once a run has waited 5 minutes ahead of later ones, nothing more starts beside it: the runs already started finish and none takes their place, so it starts once those runs and the ones that held before it asked have finished. Until then smaller runs still start beside it within the same bounds. On 2026-12-09 a 4-slot push waited 55 minutes this way.
