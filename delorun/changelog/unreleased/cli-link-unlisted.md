---
area: Plugins
section: Fixed
---

- After `delorun plugin add link:<folder>` with protection on, importing a setup works while the folder waits for your review. Before, the plugin's bundle stayed listed in the profile while its folder's content was not yet applied, so the import refused with "The profile's bundles could not be read". The plugin is now listed once you apply the folder's content, as an agent's request for a folder already did.
