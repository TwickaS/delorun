# Delorun charter

Approved by the owner, Delorun's maintainer, on 2026-11-29. It replaces the older rulings as what binds agents working on Delorun, and the [1.0 plan](PLAN.md) carries it out.

## What Delorun is

A self-hosted personal agent harness that is yours to change. It runs on your own machine with your own model. When something gets in your way you ask, and the harness changes itself: built aside, checked, installed on your decision, live without a restart where that is possible, and one step from reverted.

## Promises to the person

1. **Your harness is yours.** Anything can be changed: settings, plugins, the studio, core code. Your changes survive updates, or you are shown before anything changes which do not and why.
2. **There is always a way back.** The code of every change, yours or official, can be reverted. A harness that fails to start returns to the last one that worked, without help, and you can repair what broke from inside Delorun.
3. **One informed decision, not many prompts.** Agents work freely where they are confined. You are asked once, at the point where you can see what you are deciding, with facts the harness worked out. Only your own words start a change to your harness. A change to the security core always asks again, by name.
4. **Nothing about you leaves your machine unless you choose it.** No telemetry. Sharing a change is always your act and shows exactly what is sent. Delorun's own services never hold a key to your harness, and a relay passes only encrypted bytes it cannot read.
5. **Your model, your platform.** No provider is built in or preferred, and local models are first class. Linux, macOS on Apple silicon, Windows and the desktop app are all supported.
6. **Honest claims.** A limit is called enforced only when a test proves it; where a platform cannot enforce a protection, the product says so. What is experimental says so. Nothing shows as verified while a check fails.
7. **Official code is verified before it runs,** and what differs on your harness from the official release is always visible.
8. **Plugins survive updates.** A plugin declares an interface level, never a harness version. What ran on 1.0 runs on every 1.x. Stock DSH plugins run through one compatibility layer.

## How it is built

9. **One system.** An official update and a personal change are the same kind of object on the same path, with one history.
10. **The codebase is part of the product.** People's agents read and change this code, so it stays small in concept: one tree, one name for each thing, one implementation of each idea, modules with a clear owner, and guidance an agent can load in a minute.
11. **A rule a machine can check is a check, not a sentence.** A security rule carries a test that fails when the rule is broken.
12. **The same loop for everyone.** A person changing their harness, an agent contributing to Delorun and a stranger sharing a change all go: ask, build aside, prove, decide, way back, with a second opinion when wanted or when the change is flagged. The guidance works the same from Delorun, Claude Code, Codex or OpenCode.
13. **The work is disclosed.** AI-written code is welcome. Which models and tools did what is recorded where it is known, and a named person answers for every change.

## Who decides

14. **Agents** decide matters that can be undone and record why beside the code. On the road to 1.0, once the shake test guards the main branch and has been tried against planted faults, the owner's own agents merge on green checks and an independent review. That is a working arrangement, not a standing rule.
15. **Only the owner** makes an issue a task; merges changes to the security core, the signing path, this charter, the plan, the agent rules and the checks that guard merging; publishes and signs releases, deploys and spends; changes repository settings; touches the owner's own install and accounts; and posts anywhere outside Delorun's own repositories.
16. **This charter wins** over any older document. Older rulings are history. The code's present security behaviour, and the conduct rules for agents on the owner's machines, stay in force until a change the owner merges replaces them.
