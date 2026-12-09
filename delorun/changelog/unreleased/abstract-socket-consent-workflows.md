---
area: Safety and privacy
section: Fixed
---

- On a Linux desktop with the workspace network on Open, a workflow or a code run (`run_code`) refused because a desktop socket is listening now asks you in the chat whether to let commands run anyway in that workspace, as `bash` and `pwsh` commands already did. Before, the model got the refusal and you were never asked.
