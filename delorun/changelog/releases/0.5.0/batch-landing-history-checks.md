---
area: Compatibility
section: Fixed
---

- The batch tool refuses a landing before it builds anything when a member's message would fail the landing push's history checks, when a member's author would be silently replaced by `GIT_AUTHOR_NAME` or `GIT_AUTHOR_EMAIL`, or when a label holds a comma that `gh --label` would split.
- A member whose branch moved after the batch gated it is left open by the landing instead of being closed as landed.
