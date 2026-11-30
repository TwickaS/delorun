---
area: Safety and privacy
section: Fixed
---

- Safe mode keeps the third-party bundles out for as long as Delorun runs, not only at the start. Before, the first change to your configuration, a reload or a plugin change while in safe mode could load them again, and in a start whose settings files were unchanged that happened about two seconds in. A third-party bundle added while in safe mode also waits until you leave it.
