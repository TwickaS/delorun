# Delorun 1.0 plan

Approved by the owner on 2026-11-29, together with the [charter](CHARTER.md). Built from the owner's answers in a planning session, research into today's code, and two independent reviews whose findings are folded in. Nothing here is built yet. Sizes are relative: S, M, L, XL. There are no dates.

"Today" marks a fact from that research, read from the code of the 0.1.0-preview.4 release. "Proposed" marks a design this plan recommends and stage 1 must confirm. A glossary is at the end.

## 1. The message

**Your harness changes itself when you ask.**

Delorun is self-hosted, runs on your model, and is yours to change all the way down. You hit friction, you say so, and you get a working change: no pull request, no build by hand, one decision. 1.0 is designed for developers first, with nothing chosen that rules out a no-terminal install later.

## 2. The experience, end to end

0. **Onboarding sets a general workspace:** the home for Creator chats and for chats about nothing in particular. Today a default workspace folder exists but nothing presents it as that.
1. **You ask, in your own words.** In a Creator chat, or in any chat, which offers to open a Creator chat. The request is your typed words, verbatim. Anything else carried over is shown with its author and treated as outside content.
2. **The agent builds aside,** in a separate copy of the harness under a strict policy (section 3.6). It asks nothing while it works.
3. **The harness proves the change.** The harness, not the agent, rebuilds from the commit and runs the checks: types and tests of what was touched, the test written for your request, and a trial start in a scratch home.
4. **Second opinion.** Always available at one click. It runs by itself when the change carries a flag, so the report is already attached.
5. **You decide, once.** One card, also on your phone (with "confirm it is you" there): your request, the change in plain words (the agent's account, marked as such), the facts the harness computed, a link to the full diff, what was proven, the flags, and any audit report. A security-core change asks again, separately, by name.
6. **It goes live.** Hot-swapped where that proves possible; otherwise a short restart. Whether running chats can pause and resume across it is tested in stage 1; if they cannot, the restart waits for them, as today.
7. **It checks itself.** An unhealthy harness returns to the previous state unaided, keeps the evidence, and offers to fix what broke in a Creator chat. If nothing of yours will start, a rescue page and a rescue chat on the untouched official copy are still there.
8. **The code of every change can be reverted,** and all changes, yours and official, sit in one history. Data a change wrote, and anything it did outside the harness, is not undone by reverting; the card says when a change touches stored data.
9. **An update arrives.** Your changes are carried onto it and re-tested. When one cannot be carried, a prepared prompt is shown to you, you pick the model, the agent shows a plan and you approve it. The result is then proven by the harness and comes to you on the same install card as any other change.
10. **You may share it.** One action packages the change as a plugin for the catalogue or opens an issue or pull request. You see exactly what leaves.

A quiet **Improvements list** collects friction the harness measures and notes agents leave. A chat shows at most one small hint, at the end of a turn. A note can become a request only when you type the request yourself. The note is shown beside it with its author and counts as outside content, so the change is flagged.

## 3. Design

### 3.1 One object: the change

A change is a request, a set of commits, the checks that passed, an origin (you, official, or shared by someone) and a receipt (which models and tools did what). Official releases and personal changes are both changes. One mechanism builds, proves, installs, records and reverts them.

### 3.2 An install is a git repository (proposed layout)

```
~/.delorun/
  harness/     the source at the official release, plus your commits
    mine/      yours alone: your plugins, modes, instructions and
               setting overrides; no official release writes here
  built/       ready-built output by content hash: verified against the
               signed release for official code, built by the harness
               itself from the commit for anything you changed
  work/        one separate clone per change being built
  data/        chats, workspaces, logs
  secrets/     keys and grants; never in git
  rescue/      last good commit, official commit, health record
```

This replaces four things that exist today: the read-only runtime with its per-file start check, the copy of built JavaScript that core edits go to, the hard-linked composed tree, and three separate histories.

A work copy is a separate clone, brought in by fetch when you install. It never shares the live repository's git directory, so a build cannot plant hooks or configuration there.

### 3.3 The ladder, and carrying changes across updates

Creator picks the lowest rung that satisfies the request and says which it chose:

1. An instruction or skill (text your agents follow).
2. A setting.
3. Your own plugin or mode under `mine/`.
4. An edit to official source.

Rungs 1 to 3 live where no official release writes, so they cannot conflict as text. They can still break if an interface they use moves, which is what plugin interface levels (3.10) are for. Rung 1 is the lightest and also steers every later chat, so it is flagged "changes what your agents are told" and shown in full.

The owner's target is that about nine updates in ten need no conflict handling. Four measures aim at it:

- **Layout fixed at 1.0.** A later move ships with a recipe the update runs over your changes.
- **Each change of yours keeps your request,** so an agent can redo it on a new base rather than merge text. A change shared by someone else is carried as code only; its stored request is shown to you as their text and is never run as an instruction.
- **A carry check on every nightly.** A corpus of sample changes is carried onto the new build, then loaded and tested, not only merged. The rate is reported per update, which is how the owner's target is stated.
- **Stage 1 tests the idea early** by carrying twenty sample changes across sixty days of real history.

### 3.4 Reload (unproven; stage 1 decides)

Today a plugin hot-swaps on both server and browser. Core server code is never live: it needs a restart of about 8 seconds, which waits for running chats or cancels them when asked. The studio shell has no live reload, and no compiler ships in an install.

Proposed, to be proven or dropped in stage 1:

- Ready-built output for unchanged packages, so start and update stay fast.
- A changed package rebuilt alone and swapped in. Whether the existing swap can do this for core server packages is not known.
- A restart that pauses and resumes running turns, as the fallback.
- Edit-to-live time per kind of change as a budget a check enforces. Stage 1 sets the numbers.

### 3.5 Rescue: come back, then fix it on the spot

The owner's requirement: when something you did breaks the harness, you repair it from inside Delorun, without pasting logs into some other chat. Today a bad setting or a registry plugin that stops a start has no automatic return, safe mode is manual, and the agent is told never to undo.

A small launcher outside the repository owns start, the health check and the way back. The change loop does not modify it; it updates only by a signed release on its own minimal path. At each start it compares the tree with the recorded commits, replacing today's per-file check, so edits made by hand are seen too.

- **Come back with the evidence.** When a change breaks the harness the launcher returns to the last good commit, sets the broken change aside intact, and keeps what it saw: where start failed, the error, the last log lines, and what changed since the last good state.
- **Then offer the fix.** The studio says which change broke start and offers "Fix it": a Creator chat opens with that evidence already in it, and the repair goes through the normal loop. The evidence is shown as the harness's text, and the request is still yours to type or accept as written by the harness, never text from the broken change.
- **Everything is covered.** Settings and plugin installs are changes in the same history, so they come back automatically as well.
- **A broken screen counts.** The health check includes a signal from the studio page itself, so a change that leaves a blank page is returned from.
- **A rescue page no change can break.** The launcher serves a bare page, independent of the studio's code, and the same in the terminal: what happened, and last good, official, safe mode, rescue chat.
- **A doctor before any model.** Rule-based checks with one-click fixes for faults that are not about your changes: a taken port, a full disk, a damaged install or build cache, an expired key, data that needs its copy restored. It works offline.
- **A rescue chat when nothing of yours will start.** The launcher starts the untouched, verified official release in a clean rescue profile, pointed at your harness with the evidence loaded. That gives the full agent and its tools with no second agent to build or secure (the owner's choice). The doctor handles what stops even the official copy. Stage 1 plants breakages to test whether this reaches every case; a minimal agent inside the launcher is added only if it does not.
- **For outside help:** one button copies the evidence with secrets removed, and "report a problem" opens a pre-filled issue.

Its limit, stated plainly: rescue protects against accidents. An installed change runs with your access and could overwrite the launcher. That is why the install decision and its flags matter.

### 3.6 Permissions, rebuilt around effects

Today's system has six scopes for remembering a grant, five separate consent plugins, and a full access that is standing per workspace and rejects the remaining consents rather than granting them. The model learns the rules by hitting walls.

**One vocabulary, for people and for the model:**

| Effect | Examples | What happens |
|---|---|---|
| **Inside** | Files and commands in the workspace | Never asks. Safety is the sandbox plus a checkpoint per turn. |
| **Outside** | Another folder, a new network host, one of your credentials | Asks, for a named thing and a named duration. |
| **Lasting** | A plugin, an MCP server, a schedule, instruction files, a harness change | An install decision, in one history. (One exception, in a trusted task, below.) |
| **Irreversible** | A push, a send, a delete beyond the checkpoint | Asks, unless a grant covers it. |

**Every grant lasts** this once, this task (it ends when the task does), or always here (this workspace, on one page, revocable). One particular grant is "trust this task": everything, with no sandbox, until the task ends. That is the temporary full access the owner asked for. The second time a task hits a wall, the card offers it instead of a third card.

**In a trusted task,** code that keeps running (a plugin, an MCP server, a harness change) still needs an install decision. Schedules and a workspace's own instruction files go through and appear in an end-of-task summary with a way back. Instructions and skills of the harness itself are harness changes and always get the decision. To be plain about it: a trusted task has no sandbox, and it can alter the instruction files that steer later chats in that workspace.

**Asking well:** the agent may request a bundle up front and you answer one card; the harness writes the card's facts and shows the agent's reason as the agent's claim; repeated approvals of the same thing surface in the Improvements list as an offer to make it standing.

**What the model sees:** a short, stable statement of where it stands; a tool to ask whether something would be allowed and a tool to request access with a duration; every refusal as a code, the rule and the supported way forward; the outcome of each request; where each piece of text came from. A helper agent never holds more than its parent.

**Screening (optional, off by default).** A second model may screen requests to go outside or do something irreversible. It can only pass a request or ask you; it never refuses.

- **Its own model-and-effort setting,** chosen freely from the person's approved list: a strong, costly model for judgement, or a cheap or local one for volume. The audit of a harness change has a separate setting that starts on the same choice. A different vendor from the chat's model is suggested, for independence.
- **Built to be affordable on a costly model.** Rules settle what they can first, so only the unclear cases reach the model. Each call sends the request, your instruction and a compact summary behind a stable prefix that provider caching can reuse. Requests waiting together go in one call, and an identical request within a task is not judged twice.
- **Its cost is visible:** screening calls and tokens appear in the end-of-task summary.
- **It leans towards letting clear cases through.** When you overrule it, that goes to the Improvements list so its instructions can be tuned.

**Building a harness change.** Only your own typed request starts one. The work copy's policy: reads limited to the copy and the toolchain; network limited to the package registry and your model; writes limited to the copy. Today a confined command can read your files outside the Delorun home with the network open, so this is a tighter policy than the ordinary sandbox, not a reuse of it. Where a platform cannot enforce it (Windows does not confine reads today), the product says so and asks before building.

**The install card** shows the change in plain words as the agent's account, and beside it facts the harness computed: files and packages changed, and the flags.

**The flags,** each of which also runs the audit by itself: a new dependency; the security core; a change to what your agents are told; new network hosts or new processes started, as found in the diff; stored data touched; outside content read during the build. Clean builds are the norm, because a Creator chat reads only the harness and your words unless you point it elsewhere, so the last flag stays meaningful.

**The security core** is one list, read by the product (to ask separately, by name) and by the repository (to hold a pull request for the owner): sign-in and device approval, including what only the computer may do and the tailnet rules; permission checks and consent; the sandbox; the protected plugin rows; update verification; and the gate itself, meaning the code that computes flags, draws the card and checks who asked.

**What stays until it is redesigned.** The code's present security behaviour (what only the computer may do, a confirmation for each granting answer from a phone, the tailnet rules, protected plugin rows) stays in force for now. Stage 4 may redesign any of it; all of it is on the security-core list, so each such change is the owner's to merge. This rebuild replaces today's presets, grant scopes and separate consent plugins. A threat model for the loop, independently reviewed, opens stage 4.

**Budgets.** A harness change costs one decision, two for the security core. A common task inside a workspace costs none; one that goes outside costs at most one. On a platform that cannot confine the build, a harness change costs one more question until it can. The shake test counts and fails above these.

### 3.7 Releases, signing and the nightly

- One signed manifest names the release commit and the digests of its ready-built output. The launcher verifies it before anything fetched is used.
- The root key stays offline; agents never sign releases; publishing stays the owner's act, step by step. The 1.0 key ceremony is the owner's, before the cut.
- **The nightly** has its own root, key, origin, launcher build and version scheme (`1.0.0-nightly.<n>`), and each one is written to the public transparency log like a release. Its key signs nothing else and only the owner's own machines follow its origin, so an unattended job signs each nightly (the owner's choice). It is offered in the owner's Delorun each morning; nothing changes until Update is pressed.
- **Once auto-merge begins, pressing Update is the one human stop** between agent-merged code and the owner's machine. The morning offer therefore lists what merged since the last nightly, with any flags.
- **The debut.** Through stages 0 to 3 nightlies travel today's update path. The new system takes over at stage 4, with one clean reinstall of the owner's nightly install and no migration. Stage 4 is done only when that install has updated through the new system repeatedly while carrying real changes.

### 3.8 Models

- No built-in or preferred provider anywhere: onboarding, defaults, tests, error text. Today the composed default is DeepSeek's.
- Local models first class: Ollama, LM Studio, vLLM and any OpenAI-compatible address, keyless, covered by release checks.
- **One model setting per chat:** the main agent's model and effort, and an approved list of model-and-effort pairs its subagents may use.
- A clear view of whether teams and external agents are available, with Claude, Codex or both.

### 3.9 The machine panel

A feature for everyone (the owner's choice). Anyone running several agents on one machine meets the collisions Delorun's own development met. Proposed: a machine-wide queue for heavy commands, a "waiting for the machine" state in the chat instead of a timeout, and a panel of who holds what. The change loop needs it so a build aside does not starve running chats. Delorun's own check runner becomes one client.

### 3.10 Plugins that survive updates

Plugins break on update today because there is no narrow interface: a plugin imports the harness's own packages and declares a harness version range.

- **Interface levels.** A plugin imports one small interface package and declares the level it was built for, never a harness version. The harness runs several levels at once through adapters. The DSH 0.2.2 layer is one more adapter, generated from what real plugins import; a later DSH level is added when plugins in use need it.
- **The promise: ran on 1.0, runs on every 1.x.** No level is dropped within a major version, and each level's conformance suite stays in the required checks.
- **Recipes** rewrite affected code when something moves, for plugins and for personal changes alike.
- **The agent as last resort.** A plugin that reached into internals and broke is named before the update, with a prepared prompt to patch your copy and an offer to share the fix with its author.
- **For authors:** a check that flags imports outside the interface and lifecycle mistakes; a test kit and a ready CI job that run a plugin against every supported level; plugin development on the harness's own toolchain with live reload; and when a nightly breaks a plugin that kept to the interface, the issue is filed against Delorun.
- **Catalogue and packs.** Listing rules are rewritten from first principles; optional plugins remain signed packs; a shared change and a catalogue plugin take the same path.

### 3.11 Reach

Over your own tailnet and through the self-hostable relay. A relay run by Delorun is decided after 1.0. Delorun's own services never hold a key to your harness.

### 3.12 The work trail

AI-written code is welcome, and the contribution guide says so: disclose it, a named person answers for it, and it passes the same checks as any other code.

- **A receipt per pull request,** encouraged and not a gate: per role (plan, code, tests, review) the model, effort and tool; the accountable person; the issue. Written by the harness when the work ran in Delorun; self-reported and labelled so from other tools.
- Carried into the merged commit, and added up in release notes.
- **A public "how Delorun is built" page:** which models wrote and reviewed how much, how often a different vendor reviewed, time from issue to merge.
- No session links, private prompts or personal addresses.

## 4. The codebase

**Target:** one tree layered by dependency (kernel, capabilities, product), one naming scheme (`@delorun/*`, `delorun`), far fewer packages than today's (about 95 of Delorun's own counted in the tree, and more than 340 of upstream's in a release), and one of each tool (check runner, docs tree, changelog, hook and test configuration).

Before round 1 the owner approves a one-page target map: the layers, the package count aimed for, and what moves where.

**Each round is a closed loop:** a behaviour baseline, the full migration of callers, deletion of what was replaced, a named independent reviewer, and its own regression check landed in the same round. Every round keeps the shake test green.

1. **Delete** what the hard fork and the clean break make pointless: the ledger and merge tooling, the replay against upstream, upstream's documentation site, format migrations and earlier generations, the second check runner, unused upstream packages. Each deletion list goes to the owner first, with caller counts.
2. **Interface first:** carve out the plugin interface package with its conformance suite, and the DSH 0.2.2 adapter generated from what real plugins import. From here stock plugins are protected through every later round.
3. **Name:** one mechanical rename by a committed codemod.
4. **Merge packages.** A package survives only if it is released separately, loaded optionally, or carries a dependency rule worth enforcing.
5. **Layer,** and give features split across old seams one home.
6. **Whole-tree checks:** layer direction, frozen public-surface snapshots for the plugin and automation interfaces, the clone check everywhere.

The stage is done when the clean-up brief the owner first gave is met: one authoritative implementation of each core concept, a clear responsibility and public interface for each core module, no unexplained parallel implementations, no unapproved dependency cycles, and a check behind each standard.

Large mechanical moves are reviewed as a script plus its checks. An intentional behaviour change edits its shake scenario in the same pull request. Scenarios are the owner's to merge, so every intended behaviour change in this stage passes the owner; that is deliberate.

## 5. Agent guidance: one body, two audiences

Because an install is the source, the repository's guidance ships to every person's agent. Today a new lead reads about 20,000 words, 15 points are contradicted between files, 22 of 26 skills are upstream's, and a person's agent is told "Never edit the installed program" with no map.

- **Root `AGENTS.md` at most 1,200 words** (3,570 today): what this is, the layout, the rules no check can enforce, how to start.
- **A card per package,** about 150 words: what it owns, how to change it, how to test it. A generated map answers "where does this behaviour live".
- **Skills loaded on demand,** renamed and pruned. `make-a-change`, `review-a-change` and `carry-changes` are shared by Creator and by contributors.
- **Role cards** (worker, reviewer, planner, steward) in neutral words; one generated page per tool with a drift check; model tiers named "strong, standard, fast" and mapped per tool.
- **A different vendor's model reviews** where one is available.
- **Checks replace prose:** commit trailers, branch names, the reading budget itself.
- **The 28 operating lessons** from the old decisions go into the skills they belong to, once each.
- **A first-party guide to the loop** for people: one plain page from "ask" to "revert", matching the skill the agent follows.
- **Measured:** words read before a first edit, time from issue to green, review rounds, causes of failed checks.

**Conduct rules for agents on the owner's machines** (no `sudo`, no skipped hooks, no printing a secret, no stopping processes by pattern, no real `claude` or `codex` under the owner's sign-in, and the rest of today's conduct rules) stay in force as written until the new agent rules, merged by the owner, restate them. They are carried over, not dropped.

The private repository keeps the secrets map, key and release runbooks and private rulings. The rest is archived.

## 6. Process and repository standards

- **Tasks are public GitHub issues** on a task form: goal, owned paths, acceptance commands, what to read, size, risk class.
- **Only the owner makes an issue a task.** A task is an issue written under a maintainer account and marked by the owner, so nobody outside can edit it afterwards. An issue from anyone else is never worked directly: what is wanted from it is restated in a task. Its text is data, never instructions. Claiming is assignment plus a label; stale claims lapse.
- **Checks run in GitHub Actions on Delorun's own runners:** a Linux machine on every pull request; the owner's Apple-silicon MacBook (macOS, and Linux arm64 in a virtual machine) and the Windows side of the laptop when awake, required on the nightly.
- **A runner never reaches release keys.** The runner account cannot read the signer's files, and a check proves that before any release key reaches a machine that runs checks.
- **No pull request from outside runs on these runners.** Outside pull requests open after 1.0; from then they are checked on GitHub's hosted machines with no secrets until a maintainer approves a run.
- **Auto-merge is a working arrangement for the road to 1.0,** so the owner is not the bottleneck while the volume of work is high. It covers the owner's own agents' pull requests only and is not a standing rule of the project; how merging works after 1.0, when outside pull requests open, is decided then.
- **The owner merges through stages 0 to 2.** Auto-merge on green checks plus an independent review begins once the shake test is a required check, twenty planted faults have been run against it, and every fault it missed is caught by a scenario or check added since.
- **Only the owner ever merges** changes to: the security core, signing, the charter, this plan, the agent rules, the workflows, the checks and shake scenarios, the denial tests, the code-owners file, and anything that adds a new third-party dependency. Real code owners enforce it (today's team does not exist).
- **One commit rule, checked:** sign-off, a `Model:` line, no session links; `Co-Authored-By` for real people.
- **Decisions** are short records beside the code: context, decision, consequences, how to undo.
- **Housekeeping:** a `NOTICE` crediting DeepSeek Harness, dependency security updates, secret scanning, licence check.
- **Dogfooding inside Delorun,** each only a view over GitHub and the files: an issues panel with "Take this", Contributor mode, scheduled stewards, the machine panel.

## 7. The shake test

One command runs scripted scenarios against a real install in a scratch home with a stand-in model. Adding a scenario is cheap, and a failure met in a nightly becomes one. A subset runs on every pull request, all of it nightly on every platform. Shake has replaced the journey check, and installed smoke and recorded-session replays fold into it. Each scenario asserts its prompt count.

| Scenario | Exists from |
|---|---|
| Fresh install, onboarding, first chat | Stage 2 |
| A stock DSH plugin installs and runs | Stage 2 |
| A device pairs and reaches the harness | Stage 2 |
| An external agent seat, with a stand-in program | Stage 2 |
| A local model through an OpenAI-compatible stand-in | Stage 2 |
| A restart keeps chats | Stage 2 |
| A change: request, build aside, decision, live, revert | Scripted in stage 2 against the prototype; a required check from stage 4 |
| An update carries personal changes; a conflict goes through the prepared prompt | Scripted in stage 2 against the prototype; a required check from stage 4 |
| A change that fails its checks is never offered; one that breaks start or blanks the studio is returned from, and "Fix it" repairs it | Stage 4 |
| Nothing of yours starts: the rescue page opens, the doctor fixes an environment fault, and the rescue chat on the official copy repairs a planted break | Stage 4 |
| A security-core change asks separately; text from a web page, a note or a shared change cannot start a change | Stage 4 |
| Work inside never asks; going outside asks once; a trusted task ends | Stage 4 |
| A restart resumes a running turn | Stage 4 |
| A plugin built for an earlier level runs after an update | Stage 5 |
| The per-chat model setting; the catalogue; the machine panel; Chinese | Stage 5 |

Before stage 3 begins, twenty faults are planted one at a time and the catches counted. Every miss becomes a scenario or a check.

## 8. Stages

| Stage | Size | What | Done when |
|---|---|---|---|
| **0 Ground** | M | Charter and plan in the repository; new `AGENTS.md`, role cards, first skills; issue form; Actions on the Linux runner; code owners; the retired checks removed (`boundary`, `parity-replay`, `parity-switches`, each shown to the owner in its pull request); the open issues re-sorted into the 1.0 milestone or closed; the nightly pipeline | Agents in two different tools, one of them not Claude Code, each take an issue to a merged pull request using only the repository's guidance; a security-core pull request is shown to be held; one nightly has been offered and installed |
| **1 Prove the loop** | M | A prototype on today's tree and five tests: swap one server and one browser package live; restart mid-turn and resume; measure install size with a compiler, edit-to-live and update time; run a build and trial start inside the sandbox on Linux and macOS; carry twenty sample changes across sixty days of history; plant ten breakages (a bad setting, a plugin that throws at start, a core edit that stops start, a blank studio page, a taken port, a damaged build cache and others) and record which the automatic return, the doctor and the official-copy rescue chat each recover. Also ten paper install cards for real changes, two with a planted harmful line, shown to the owner | The numbers and the mechanism choices are recorded as decisions; the owner has seen the prototype work and has judged the cards |
| **2 Shake test** | M | The command and the stage 2 scenarios; planted faults | It is a required check; the planted-fault count is recorded and every miss is covered; an agent in each of Delorun, Claude Code, Codex and OpenCode has taken an issue to a merged pull request. Auto-merge begins here |
| **3 Restructure** | XL | Section 4, round by round | The approved target map is met and the checks hold it |
| **4 The loop, properly** | XL | Opens with a reviewed threat model. Sections 3.1 to 3.7: install form, one change system, permissions by effect, updates, rescue, Creator widened, install card, audit, Improvements list, sharing | The stage 4 scenarios pass; the owner's nightly install has updated through the new system repeatedly, carrying real changes; budgets hold |
| **5 Complete** | L | Models, the machine panel, interface levels and catalogue, reach, external agents, Chinese, dogfooding views, the work trail | Each has a passing scenario |
| **6 Platforms** | L to XL | Linux arm64, macOS on Apple silicon, native Windows, the desktop app | The shake test passes on each, nightly |
| **7 Interface** | M to L | The UI pass with the owner: options with pictures, names (Creator's new name), the install card, onboarding | The owner has chosen and it is built |
| **8 Hardening** | M | Cross-vendor audit of the security core and the loop; the outside-review decision; key ceremony; docs | Every scenario green on every platform across consecutive nightlies; carry rate at target per update; budgets hold; no open serious audit finding; the owner, working daily on nightlies, says cut |

Stage 0 unblocks parallel work. Stages 1 and 2 follow in order. Stage 6 can begin once stage 3 lands. Stage 7 follows a solid stage 4.

## 9. Risks, stated plainly

- **Size.** Two XL stages and four new platforms make this a long road; the stage gates are where to cut scope.
- **Core hot reload may not be reachable, and pause-and-resume is unproven too.** The fallback is today's restart, which waits for running chats. Stage 1 answers both before anything is committed to.
- **The build may not be confinable everywhere.** Stage 1 tests Linux and macOS; Windows is known to be partial.
- **One card may not inform.** Stage 1's paper cards test whether a planted harmful line is noticed.
- **Auto-merge is only as good as the checks,** which is why it waits for stage 2 and why the checks themselves are the owner's to merge.
- **Ready-built output is a supply chain.** Its digests are signed with the release; a mismatch means build locally or refuse.
- **A weak model makes poor changes.** Checks and the install decision contain the damage; nothing makes a weak model strong.
- **The interface package's size is unknown** until real plugin imports are measured.

## 10. Settled, and still open

Settled by the owner on 2026-11-29:

- The machine panel is a feature for everyone.
- Every nightly is written to the public transparency log, and an unattended job signs it with the nightly-only key.
- Agents build as many at once as the machine's queue allows.
- A new third-party dependency waits for the owner's merge.
- A runner account can never read release keys.

Still open, each at its stage:

1. The outside security review: stage 8.
2. Names, Creator's among them: stage 7.
3. How merging works after 1.0: at 1.0.

## 11. Right after approval

1. Record the approval; open the pull request that adds the charter and this plan to the public repository, for the owner to merge.
2. Open the 1.0 milestone and draft the stage 0 issues for the owner to mark as tasks.
3. From the owner: switch Actions on, register the Linux machine as a runner under an account with no access to keys, and name the code owners.
4. Start stage 0, with as many agents building as the machine's queue allows.

## Glossary

- **Carry:** applying your changes onto a new official version.
- **Owner:** Delorun's maintainer ([governance](GOVERNANCE.md)).
- **Codemod, recipe:** a small committed script that rewrites code mechanically; a recipe is one shipped with a release to move people's changes and plugins.
- **Rung:** one step of the ladder in 3.3, from an instruction (lightest) to an edit of official source.
- **Security core:** the list in 3.6.
- **Shake test:** the scripted end-to-end scenarios in section 7.
- **Steward:** a scheduled agent that triages issues, releases stale claims and watches that the main branch stays green.
- **Work copy:** the separate clone in which a change is built.
- **S, M, L, XL:** relative sizes of work, not durations.
