---
area: Setup
section: Fixed
---
- Some changes to how Delorun runs no longer stop it from starting. This applied when your profile's settings file held a computed value, such as a plugin setting you saved in the studio that keeps its default address. Turning on a preview feature with `delorun preview on`, running `delorun setup`, changing the studio's "How Delorun runs" settings or `delorun plugin mirror` rewrote the file and turned that value into plain text, and Delorun stopped at its next start. Those changes now write every computed value and comment back unchanged.
