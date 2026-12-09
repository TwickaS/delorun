---
area: Commands
section: Fixed
---

- With protection on, a work session (`delorun changes work <plugin>`) under `delorun plugin dev` loads each save of a plugin that has a build script once, when its build has finished, instead of twice. The first load ran the previous build and reloaded Delorun for nothing. When the build fails or writes nothing outside `src/`, the save loads after 10 seconds.
