---
area: Plugins
section: Fixed
---

- When an agent asks to install a plugin from a folder whose plugin declares it runs only on other systems, the request is now refused straight away, naming the systems it supports. Before, the request was accepted and the plugin was only skipped when Delorun next started.
