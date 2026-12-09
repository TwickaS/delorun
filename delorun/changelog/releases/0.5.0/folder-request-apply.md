---
area: Plugins
section: Fixed
---

- Applying an agent's request to install a plugin from a folder, in the studio or with `delorun changes apply`, works with protection on: the plugin is linked and its folder's content waits for your review, where the apply used to fail with "Delorun could not answer". An install whose operation breaks part way now leaves your profile as it was.
