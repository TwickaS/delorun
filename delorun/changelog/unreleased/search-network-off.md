---
area: Safety and privacy
section: Fixed
---

- File searches (glob and grep) work on a Linux desktop with the network on Open. Before, any listening abstract socket, such as the X server's, the session bus's or a running `docker` command's, refused them until you accepted the risk. Where bubblewrap is installed, a search now runs with no network at all, whatever the workspace's network is, so those sockets can't reach it and nothing is refused. Without bubblewrap, searches are refused as commands are, as before.
