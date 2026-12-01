---
area: Commands
section: Added
---

- You can change the studio's page in the copy `delorun changes edit-harness` makes and rebuild it there: a release now carries the page's sources and its build, and `node ../../vite/bin/vite.js build --config vite.install.config.ts` in the page's folder rebuilds it with the release's own title and version. Each rebuilt file is a change to Delorun itself that you apply like any other.
