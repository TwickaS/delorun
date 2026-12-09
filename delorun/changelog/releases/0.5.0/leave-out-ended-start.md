---
area: Plugins
section: Fixed
---

- A change to a linked plugin that ends Delorun as it loads, for example by calling `process.exit` when it is imported, is now left out like a change that makes the start fail. `delorun start` names the change and starts again without it. A start in the terminal or from the login item leaves the change out at the next start. Before, nothing was left out and every start failed.
