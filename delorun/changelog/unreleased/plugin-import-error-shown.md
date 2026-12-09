---
area: Plugins
section: Fixed
---

- A plugin that could not be loaded because its code failed to import now shows as failed on the Plugins page, with the error it raised (shortened to 300 characters). Before, it showed as "Not running" with no reason, and its package was not marked as having a problem. Delorun still starts without it, and `delorun doctor` names it as before.
