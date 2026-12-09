---
area: Install and update
section: Security
---

- While a release installs or updates, the progress checklist no longer passes control characters or text-direction marks from a server's error text to your terminal. It shows each piece of event text without them, on one line, and cuts very long text short. The launcher's own messages also drop the two direction marks U+200E and U+200F, as they already dropped the other direction controls.
