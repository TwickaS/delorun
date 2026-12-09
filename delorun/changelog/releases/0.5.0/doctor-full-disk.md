---
area: Commands
section: Fixed
---

- `delorun doctor` now checks free space first, before writing anything, and prints the result as its first line. On a home disk with less than 16 MB free it stops there, instead of failing at the launcher's own first write, and names what is free, the largest folders Delorun keeps on that disk and what to do. A low home disk, or a full temporary folder's disk, gets a warning, and the rest of the doctor still runs.
