---
area: Plugins
section: Fixed
---

- A setting saved just as Delorun shuts down is no longer lost. When the shutdown cut short the check that confirms a change the plugin had already taken without complaint, the change was rolled back; it now stays for the next start. A value the plugin refused before the shutdown is still rolled back.
