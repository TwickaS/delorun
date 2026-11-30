---
description: "What Delorun is for and where it is going: the promises the stages come to keep, the stages to 1.0 in order, the directions after 1.0, how Delorun earns and what is not planned."
---

# Roadmap

English | [中文](roadmap.zh.md)

## Summary

This page is the one place in the guide that describes work Delorun does not do today. It helps you decide whether something you need is on the way. You need nothing first. Every other page describes Delorun as it is. The roadmap follows Delorun's [1.0 plan](../../../PLAN.md): the stages to `1.0.0` in their order, each finished when its own test is met, and then the directions after `1.0.0`. It carries no dates and no version numbers except `1.0.0`, and plans change, so treat an item as an intention and not as a promise.

## Contents

- [What Delorun is for](#what-delorun-is-for)
- [The stages to 1.0](#the-stages-to-10)
- [After 1.0](#after-10)
- [How Delorun earns](#how-delorun-earns)
- [Not planned](#not-planned)
- [Follow along](#follow-along)
- [What to read next](#what-to-read-next)

## What Delorun is for

Delorun is a self-hosted personal agent harness that is yours to change. It runs on your own machine with your own model. When something gets in your way, you ask, and the harness changes itself: the change is built aside, checked, installed when you decide, and one step from reverted. It is built on [DeepSeek Harness](../reference/glossary.md#stock) and runs its plugins.

Delorun's [charter](../../../CHARTER.md) makes these promises, and the stages below are how Delorun comes to keep them:

1. **Your harness is yours.** Anything can be changed: settings, plugins, the studio, core code. Your changes survive updates, or you are shown before anything changes which do not and why.
2. **There is always a way back.** The code of every change, yours or official, can be reverted. A harness that fails to start returns to the last one that worked, without help, and you can repair what broke from inside Delorun.
3. **One informed decision, not many prompts.** Agents work freely where they are confined. You are asked once, at the point where you can see what you are deciding, with facts the harness worked out. Only your own words start a change to your harness. A change to the security core always asks again, by name.
4. **Nothing about you leaves your machine unless you choose it.** No telemetry: Delorun has no telemetry of its own, and upstream's desktop analytics stay off unless you turn them on in Settings, Privacy. Sharing a change is always your act and shows exactly what is sent. Delorun's own services never hold a key to your harness, and a relay passes only encrypted bytes it cannot read.
5. **Your model, your platform.** No provider is built in or preferred, and local models are first class. Linux, macOS on Apple silicon, Windows and the desktop app are all supported.
6. **Honest claims.** A limit is called enforced only when a test proves it; where a platform cannot enforce a protection, the product says so. What is experimental says so. Nothing shows as verified while a check fails.
7. **Official code is verified before it runs,** and what differs on your harness from the official release is always visible.
8. **Plugins survive updates.** A plugin declares an interface level, never a harness version. What ran on 1.0 runs on every 1.x. Stock DeepSeek Harness plugins run through one compatibility layer.

Today Delorun keeps them only in part. It runs on Linux and on Windows through WSL2, new chats start on DeepSeek, a harness that fails to start does not yet return on its own, and a plugin declares a harness version range. [Switching from DeepSeek Harness](get-started/switching.md) describes what Delorun does now.

## The stages to 1.0

The stages come in this order. A stage is finished when its test is met, not on a date, and the plan names each test.

0. **Ground.** The charter and the plan in the repository, guidance that agents in any tool can follow, the checks running on Delorun's own machines, and a nightly build for the maintainer.
1. **Prove the loop.** A prototype on today's code tests the hard parts: replacing parts of a running harness without a restart, resuming a chat after a restart, how quickly a change goes live, building a change inside the [sandbox](../reference/glossary.md#sandbox), carrying changes across many updates, and coming back from planted breakages.
2. **The shake test.** One command runs scripted scenarios against a real install with a stand-in model: a fresh install, a DeepSeek Harness plugin, a paired phone, a local model, a restart that keeps chats. It becomes a required check on every change.
3. **Restructure.** The code is reorganised so that each idea has one name, one implementation and a clear owner, which makes it easier for your agent to read and change.
4. **The loop, properly.** The centre of `1.0.0`: you ask, your agent builds the change aside, the harness checks it, and you decide once with the facts in front of you. Updates carry your changes forward, a harness that fails to start comes back on its own, and you can share a change with others.
5. **Complete.** A model setting per chat, a panel that shows your machine, plugins that declare an interface level, a plugin [catalogue](../reference/glossary.md#catalogue), [reach](../reference/glossary.md#reach) over your own tailnet or through a relay you host, external agents, the guide in Chinese, and a record of which models did which work.
6. **Platforms.** Linux on Arm, macOS on Apple silicon, native Windows and the desktop app, each passing the shake test every night.
7. **Interface.** A design pass over the studio with the maintainer: the names, the install decision and the first run.
8. **Hardening.** An audit of the security core by models from more than one vendor, the decision on an outside security review, the key ceremony for the release signing keys, and the documentation. `1.0.0` is cut when every scenario passes on every platform night after night.

## After 1.0

Directions, in no fixed order. None of them is promised.

- **A relay run by Delorun.** Reach without Tailscale or a relay of your own is decided after `1.0.0`. A [Delorun relay](../reference/glossary.md#delorun-relay) would pass only encrypted traffic it cannot read, and Delorun's own services never hold a key to your harness. Today, reach is Tailscale on your own tailnet ([Reach the studio from your phone](everyday-use/reach.md)).
- **Teams.** After `1.0.0`, the maintainer works with a first company to shape Delorun to its work ([How Delorun earns](#how-delorun-earns)).
- **Extra machines.** Run chats on a laptop, a server or a homelab machine from one studio.
- **Isolation.** Docker workspaces, where a workspace's commands run in a container.
- **Reach and sign-in.** Reach through Tailscale Funnel, and sign-in with a passkey or your own sign-in provider ([What each reach option shows its provider](safety-and-updates/trust.md#what-each-reach-option-shows-its-provider) compares them).
- **Verification.** `delorun verify` checks of isolation, exposure, sign-in, plugins and data sharing; an optional plugin security review that you can run before installing a plugin; and ejecting a plugin while keeping its settings in your profile.
- **Studio.** Delorun's own phone sidebar and an [activity history](../reference/glossary.md#activity-history) over your chats.
- **Your data.** Workspace checkpoints, which would let undo cover the files an agent changed, and scheduled local and off-site encrypted backups.

## How Delorun earns

Delorun is MIT and free and nothing in it is held back for payment; from `1.0.0` teams can pay for custom plugins and integrations, and whether anything else is ever sold is not decided, but if it is, it is a service and never a locked feature.

You can set it up for yourself, and anyone may host it for others. The code is the same for everyone. Sponsors can support the project on GitHub. Delorun has no hosted waitlist, because hosting is not decided.

## Not planned

Delorun does not plan to collect telemetry, to prefer one model provider, to manage other harnesses as products, to split one chat across machines, or to sell model access.

## Follow along

Each release's notes say what changed. The sign-up list on delorun.com sends a note for each major article and release, and nothing more frequent. To suggest or discuss a direction, use the Ideas category in the project's GitHub Discussions, or write to support@delorun.com ([CONTRIBUTING.md](../../../CONTRIBUTING.md) explains how to propose a feature).

<details>
<summary>Go further</summary>

- Read [Switching from DeepSeek Harness](get-started/switching.md#what-stays-the-same-and-what-is-different) for each absence as it applies today.
- Read [Questions and answers](help/questions.md) for why Delorun is built the way it is.

</details>

## What to read next

To see what Delorun does today, read [Switching from DeepSeek Harness](get-started/switching.md). To install it, read [Install and first run](get-started/install.md).
