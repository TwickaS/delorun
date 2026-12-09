---
area: Plugins
section: Fixed
---

- Adding a plugin, or applying an agent's plugin request, no longer has pnpm ask the registry, npm's by default or the one `--registry` names, for pnpm's own latest version: Delorun turns off pnpm's update notifier for the pnpm it carries, so a plugin operation asks the registry only for the packages it installs. `delorun changes apply` now runs that pnpm too, as the studio's Apply does, instead of a `pnpm` on your command path.
