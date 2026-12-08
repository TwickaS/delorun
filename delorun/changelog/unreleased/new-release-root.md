---
area: Install and update
section: Security
---

- Releases from `0.5.0` are signed under a new release root, root 3, whose root key the maintainer made on an offline computer and keeps there. The launcher trusts only that root and the roots its root key signs, and installs a release built without an independent rebuild only while it is a 0.x or 1.x release under it. The preview root that signed the 0.1.0 previews is retired: nothing it signed installs any more, and a preview installation does not update to `0.5.0`. Install `0.5.0` fresh instead. The trust page lists the new root's values once it is made, and the retired root's.
