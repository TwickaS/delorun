---
area: Safety and privacy
section: Fixed
---

- When a tool call or a sandbox escalation is refused, the agent is no longer told that you rejected it unless you did. A refusal made by a fixed rule (such as a sub-agent's automatic `reject` setting) or by a chat that never asks says that nobody was asked. When Delorun cannot tell who refused, it says only that the approval was refused.
- Claude Code working in a chat is told the same: when Delorun refuses its question without asking you (a Full access chat whose agents may not act on their own, a fixed rule, or a question that could not reach you), it reads that the question was refused automatically, where it used to read "The person rejected this tool call."
