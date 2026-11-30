# Carry corpus

Twenty sample changes made against `main` as it stood at the start of 2026-10-01 (`e1c49269b2`). They were chosen from that base alone, without looking at later history. Each directory holds:

- `request.md`: the stored request, one or two sentences, as a person would ask it.
- `rung`: the plan's rung (1 instruction or skill, 2 setting, 3 own plugin, 4 edit to official source).
- `change.patch`: the change as `git diff --binary e1c49269b2`, including its check.
- `redo/<point>.patch`: a redo of the change at a point where it conflicted, made from `request.md` alone, as a diff against that point.

The check is a spec named `carry-<id>.spec.ts`. For rung 4 it sits in the changed package's `tests/` folder and imports that package's own source. For rungs 1 to 3 the change adds only files under `packages/mine/<id>/`, which no official release writes, so they stand in for a person's own folder: git can never conflict on them, but the check loads them against each point's code.

| Id | Rung | Request |
|---|---|---|
| c01 | 4 | Let the agent run up to 16 tool calls at once instead of 10. |
| c02 | 4 | Make the default font size 15 instead of 14. |
| c03 | 4 | Show up to 50 file search results instead of 20. |
| c04 | 4 | Send web fetches with my own user agent, `my-harness/1.0`. |
| c05 | 4 | Strip `utm_` tracking parameters from a URL before the web fetch tool requests it. |
| c06 | 4 | Keep up to 512 KB of terminal output in a tool result instead of 256 KB. |
| c07 | 4 | Allow schedules that repeat every 30 seconds; the shortest is 60 now. |
| c08 | 4 | Let a message reference up to 5 earlier sessions instead of 3. |
| c09 | 4 | Also read project instructions from a file named `TEAM.md`. |
| c10 | 4 | Give up on a silent model stream after 2 minutes instead of 5, for both DeepSeek and the other providers. |
| c11 | 4 | Compact the conversation earlier, when it is 70 percent of the context window. |
| c12 | 4 | Show the exit code in the terminal tool's result header when a command fails. |
| p01 | 3 | Add a plugin of mine that tells every agent to answer in British English. |
| p02 | 3 | Add a plugin of mine with a `word_count` tool that counts the words in a text. |
| p03 | 3 | Add a plugin of mine that gives the prompt a `{{team}}` variable set to my team's name. |
| p04 | 3 | Add a plugin of mine with a `/standup` command that asks the agent for a stand-up summary. |
| s01 | 2 | Give web fetches 60 seconds before they time out. |
| s02 | 2 | Run terminal commands with `/bin/sh` instead of bash. |
| i01 | 1 | Tell my agents to run the tests before they say a change is done. |
| i02 | 1 | Add a skill that writes release notes from a list of merged pull requests. |
