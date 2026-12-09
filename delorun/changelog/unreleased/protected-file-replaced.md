---
area: Safety and privacy
section: Fixed
---

- Reading one of Delorun's private files while Delorun itself was saving a new copy of it no longer fails with a warning that the file's permissions are wrong. Delorun reads the new copy, checking it as strictly as before. A file that keeps changing on three reads in a row is now reported as `FILE_REPLACED`, saying another program keeps rewriting it, instead of as a permission problem.
