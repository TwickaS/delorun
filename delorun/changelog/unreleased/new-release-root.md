---
area: Install and update
section: Security
---

- Releases from `0.5.0` are signed under a new release root, root 3, whose root key the maintainer made on an offline computer and keeps there. The launcher trusts only that root and the roots its root key signs, and installs a release built without an independent rebuild only while it is a 0.x or 1.x release under it. The preview root that signed the 0.1.0 previews is retired: nothing it signed installs any more, and a preview installation does not update to `0.5.0`: its `delorun update` stops with `root 3 does not follow root 2`. Run `npx delorun@latest repair` once instead: it installs the current release into the same home and keeps your chats, settings and keys. The guide page "What you trust when you use Delorun" lists root 3's values, with which to check a release yourself, and those of the retired root.
