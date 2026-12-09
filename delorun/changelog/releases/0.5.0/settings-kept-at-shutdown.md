---
area: Plugins
section: Fixed
---

- A setting saved just as Delorun shuts down is no longer lost: when the shutdown interrupts the reload that confirms the change after the plugin was given the new value and reported no problem with it, the value stays in the profile for the next start instead of being rolled back. A value the plugin refused before the shutdown is still rolled back.
