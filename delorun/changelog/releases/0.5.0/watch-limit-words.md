---
area: Commands
section: Fixed
---

- When your computer's limit of watched folders is used up, `delorun start` no longer stops with a bare `ENOSPC`. Delorun starts anyway, and its log names the limit (`fs.inotify.max_user_watches` on Linux, with its value), the command to raise it, and what Delorun does not notice until the next start, such as protection turned off or a plugin linked while it runs. For a plugin with a `build` script, `delorun plugin dev` stops with the same words, because its rebuild needs the watch.
