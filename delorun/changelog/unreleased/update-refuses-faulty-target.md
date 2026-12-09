---
area: Install and update
section: Fixed
---

- When you have changed Delorun itself, an update now refuses a release whose copy of Delorun would be too large to read, before it changes anything. It used to write that copy anyway, and every later look at your changes to the new release then failed. It now says the release you are updating to is faulty, nothing changed, and you are still on the release you run (`TARGET_RELEASE_FAULTY`). A release built by Delorun's own recipe cannot be such a release.
