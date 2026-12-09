---
area: Safety and privacy
section: Fixed
---

- When Check now or the background full check could not run, for example while another Delorun command was changing the installed release, the Security panel showed the runtime files as failed. It now shows that this copy was not checked, with the reason, and the background check tries again. A changed runtime file and a failed release-log check still show as failed, and a check that did not run never shows an earlier pass. Wherever the signature was not checked, the panel no longer says "Signature verified".
