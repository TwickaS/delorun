---
area: Plugins
section: Fixed
---

- A setting saved just as Delorun shuts down is no longer lost: when the shutdown interrupts the reload that confirms the change and the plugin had already started with the new value, the value stays in the profile for the next start instead of being rolled back. A value the plugin refused is still rolled back.
