---
area: Commands
section: Fixed
---

- On a full disk, `delorun doctor` now runs instead of stopping at the launcher's own first write. It checks free space before writing anything, and it names the full disk, what is free there, the largest folders Delorun keeps on that disk, and what to do. When the temporary folder's disk is the full one, pointing `TMPDIR` at another disk is one of the options.
