---
area: Safety and privacy
section: Changed
---

- With full access on, when an agent edits your profile's settings, a skill or an `AGENTS.md` file with its file tools, Delorun now asks you first; before, the edit was refused at once without asking. The agent's shell commands are not covered by that question: under full access a command can still change those files without asking. The full-access dialog, the terminal's full-access question, the default-permission confirmation and the safety guide say so.
- When such an edit is refused, the agent is told who refused it (you, when asked; a stopped call; or no way to ask you) and what the edit would have changed, where it used to say "the user refused" even when nobody had been asked.
