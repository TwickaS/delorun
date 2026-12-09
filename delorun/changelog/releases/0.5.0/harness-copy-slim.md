---
area: Commands
section: Fixed
---

- `delorun changes edit-harness` makes your copy of an installed release again: the copy now leaves out build outputs you would not edit (source maps, type declarations, WebAssembly modules, shared libraries and Windows executables), which had put every full release over the copy's 512 MiB limit. Delorun still runs those files from the installed release.
