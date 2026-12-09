---
area: Commands
section: Fixed
---

- With protection off, `delorun plugin dev` loads each save of a plugin that has a build script once, when its build has finished, instead of twice: the first load ran the previous build and recorded a second change for the same save. When the build fails or writes nothing outside `src/`, the save loads after 10 seconds.
