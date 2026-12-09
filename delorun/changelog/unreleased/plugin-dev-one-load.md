---
area: Commands
section: Fixed
---

- `delorun plugin dev` loads each save of a plugin that has a build script once, when its build has finished, instead of twice. The first load ran the previous build: with protection off it recorded a second change for the same save, and in a work session with protection on (`delorun changes work <plugin>`) it reloaded Delorun for nothing. When the build fails or writes nothing outside `src/`, the save loads after 10 seconds.
