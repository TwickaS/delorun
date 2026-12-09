---
description: "What you trust when you use Delorun: what runs on your computer, what the Delorun project can and cannot do, what each reach option shows its provider, what leaves your machine by default and what leaves only when you opt in, and how to check it yourself."
---

# What you trust when you use Delorun

English | [中文](trust.zh.md)

## Summary

This page helps you decide what you are comfortable with. It says, party by party, what each one can see and do when you use Delorun, and how to check it yourself. You need nothing first, but it reads best after [Install and first run](../get-started/install.md).

Delorun is a preview. Its releases are built and signed on one server with no independent rebuild, and no outside security review has happened; the sections on [signing](#how-releases-are-signed-in-the-preview) and [review](#outside-security-review) say what that means. Delorun runs on your computer, as you. Nobody else runs it for you, and the Delorun project, which publishes it, has no way into your [studio](../../reference/glossary.md#studio). Delorun has no telemetry: it sends nothing about you. Two small checks that keep your installation honest talk to the internet by default. Everything else leaves your computer only when you turn it on.

## Contents

- [What runs on your computer](#what-runs-on-your-computer)
- [What the Delorun project can and cannot do](#what-the-delorun-project-can-and-cannot-do)
- [How releases are signed in the preview](#how-releases-are-signed-in-the-preview)
- [Outside security review](#outside-security-review)
- [What each reach option shows its provider](#what-each-reach-option-shows-its-provider)
- [What leaves your machine](#what-leaves-your-machine)
- [Checking it yourself](#checking-it-yourself)
- [Reporting a problem](#reporting-a-problem)
- [For the technically curious](#for-the-technically-curious)

## What runs on your computer

- **Delorun itself.** The studio and its [plugins](../../reference/glossary.md#plugin) run as your user, with your user's access. Any other program you run as yourself can read everything in your [home](../../reference/glossary.md#home), the folder `~/.delorun`, and Delorun cannot stop that.
- **Commands the model runs.** They run with your access too, inside the [sandbox](../../reference/glossary.md#sandbox): a set of operating-system rules that limits what a command can touch. The sandbox keeps commands from writing into Delorun's home. Where your system supports it, it also keeps them from reading Delorun's secrets or reaching Docker. The only parts of Delorun's home they can read besides installed releases, skills and runtimes are the approved copies of your profile's plugins and your profile's three settings files (`cordis.patch.yml`, `cordis.yml` and `package.json`); they cannot change any of these. Commands can still use other local services and the network, unless you set the workspace's [network setting](../../reference/glossary.md#network-setting) to Allowlist or Off ([Prompt injection and data exfiltration](prompt-injection.md)). [What Delorun protects](safety.md#the-sandbox) lists the rules on each system, and on Linux `delorun doctor` shows whether the sandbox can run.
- **Every workspace** runs on your computer directly. Delorun has no Docker workspaces, which would run a workspace's commands in a container ([Roadmap](../roadmap.md)).
- **Plugins** run with the same full access as Delorun. When you install a plugin and each time Delorun starts, it checks that the plugin says it works with your versions. It does not check the plugin's files again after the install: if a plugin you installed from npm, git or a tarball changes on disk, the changed version loads at the next start.

## What the Delorun project can and cannot do

The Delorun project publishes Delorun's releases and this documentation. It publishes no plugin catalogue and no list of revoked plugins ([Roadmap](../roadmap.md)).

The project can:

- publish a release. Your installation installs it only when you confirm an update, and never goes back to an older release on its own;
- sign each release and record it in a public log, so anyone can check that every installation got the same release.

The project cannot:

- reach your studio. Remote access over Tailscale uses nothing of the project's, and the project holds none of your studio's keys or your devices' keys;
- approve a device for you, send commands to your computer, or change the plugins you have installed;
- turn off or revoke a plugin you installed;
- vouch for plugins: it does not review them.

What you still trust:

- The project's releases and the `delorun.com` addresses that serve them;
- each plugin you install, and the place you installed it from;
- DeepSeek Harness's code, which Delorun runs at a named release.

## How releases are signed in the preview

Every release is signed, and `delorun update` and `delorun verify` check the signature before anything runs. From `0.5.0`, releases are signed under release root 3. Its root key was made by the maintainer on a computer kept offline and stays there; it signs only root files, so only it can add, replace or revoke a signing key. The keys that sign each release (the targets, timestamp, catalogue and log-entry keys) were made on the maintainer's build server by an account of their own, and the maintainer signs each release there. Agents work on that server too, under another account, which cannot read that account's files. Anyone who gains control of the server itself, or of the signing account, could still sign a release that your installation accepts. The public release log records every release, so a release signed that way would be visible to everyone who checks it, but nothing stops it from being signed.

The maintainer also builds each release on that server. No second builder rebuilds it to check that the published files match the source, so the release is built and signed on one machine and no independent rebuild backs it. Your installation accepts such a release while it is a 0.x or 1.x release signed under release root 3 or a later root that root 3's root key signed. It refuses such a release when it is a 2.x release or is signed under a root that does not descend from root 3.

This is the main limit of the preview, and it is why the README calls Delorun a preview. A signature tells you a release came from whoever holds the signing keys, and the release log tells you that everyone got the same release. The maintainer publishes every release by hand with a second factor, so that no long-lived publishing credential sits where agents can use it.

The release root that these releases are signed under has its values published here once the maintainer has made it.

The 0.1.0 previews were signed under preview root 2, with keys made on the computer where the maintainer worked with agents. That root is retired: an installation from `0.5.0` on trusts nothing it signed, and a preview installation does not update to `0.5.0`. Install `0.5.0` fresh instead. Preview root 2's values, to check a preview release you still have:

| | Value |
| --- | --- |
| Preview root 2, SHA-256 of `2.root.json` | `9a8bc63834317c6c99901ec501325de9b2bf524b116b919b4b8443766d79ed03` |
| Log-entry key (ECDSA P-256), SHA-256 of its DER public key | `27932e520626819cb536992fa705d9f7a53749a5b6cbae437f6fcbae77ad6eba` |
| Root key id | `d8cb882168a05fe18b7139ad904de8634bcac2e8b3bebad3776b7efb008be734` |
| Targets key id | `cd269895db6714d341b1fe23e6d290e42e141da44789d754f3729543fdc9d769` |
| Timestamp key id | `df07a99c3eab87eb0428a3f17ac561cafc7f3bf13444a10a66885d342662a971` |
| Catalogue key id | `cee603433150c5d96ac52e886af0e3d502a9910de3d4efb994d078ab2de5d446` |

## Outside security review

No outside security review of Delorun has happened. The maintainer's own reviews, the denial tests that fail when a protection is removed, and the checks that replay recorded sessions are real, and they are the work of the maintainer and the agents the maintainer works with. An outside review is a person or firm that does not work on Delorun reading its security-critical code and reporting what they find. Treat Delorun as a preview: do not rely on it to confine an agent you would not otherwise trust ([What Delorun protects](safety.md)).

## What each reach option shows its provider

[Reach](../../reference/glossary.md#reach) means opening your studio from another device, such as your phone. It is off until you turn it on, and it uses nothing of the Delorun project's. Delorun offers one option: Tailscale on your own [tailnet](../../reference/glossary.md#tailnet) ([Reach the studio from your phone](../everyday-use/reach.md)). `delorun reach on tailscale` refuses while Tailscale Funnel, which would publish your address on the internet, is on.

The table also describes two options that Delorun does not offer, so you can compare. The [roadmap](../roadmap.md) names a relay that the Delorun project would run; Delorun does not offer it, so no row describes it.

| Reach option | What the provider can see or do |
| --- | --- |
| Tailscale on your tailnet (available) | Only devices on your tailnet can open the address. Tailscale's coordination service sees your computer's name, the IP addresses of your computer and of each device, connection times and how much traffic flows. Tailscale can add a device to your tailnet unless Tailnet Lock is on. Tailscale controls `ts.net` and obtains your address's certificate. |
| Tailscale Funnel (not offered) | Anyone on the internet can open the address. Tailscale's Funnel servers and coordination service see your computer's name, the IP addresses of your computer and of each device that connects, connection times and traffic volume. Funnel passes encrypted traffic to your computer, where Tailscale's software decrypts it. Tailscale can add a device to your tailnet unless Tailnet Lock is on, and it obtains the address's certificate. |
| A relay you host on your own domain (not offered) | Your relay sees the address, the IP addresses of your computer and of each device, connection times and traffic volume. It can refuse or drop connections. It passes encrypted traffic it cannot read, which only your computer decrypts, as long as your domain's DNS lets only your computer obtain certificates for it and your computer answers its own certificate challenges. Let's Encrypt and your DNS provider can still affect certificates for your domain. |

Whatever the option, a device opens your chats only after you approve it at your computer. Delorun offers no sign-in with a passkey or your own sign-in provider either. A phone can still confirm a strong action with a passkey (Face ID), which confirms one action and does not sign the phone in ([Confirm with Face ID](../everyday-use/reach.md#confirm-with-face-id)).

<details>
<summary>Edge cases</summary>

- If Tailscale Funnel is on, then `delorun reach on tailscale` refuses — turn Funnel off with the command it prints, then run it again.
- If Funnel is turned on while reach is running, then Delorun notices within a minute and stops serving the address — turn Funnel off with the command that `delorun reach on tailscale` prints when it refuses.

</details>

## What leaves your machine

### By default

Two checks run by default. They carry nothing about you, but each server they reach sees your IP address and the time of the request.

- **The release-log check**, at each start. It asks Sigstore's public release log, and the service that publishes its state, whether the release you run is the one the project recorded publicly. No setting turns it off. When the log cannot be reached, Delorun starts anyway and warns you.
- **The update check**, once a day. It fetches Delorun's signed release files from releases.delorun.com, or from a fallback host, to see whether a newer release exists ([Updates](updates.md#the-update-notice)). Turn it off in Settings, General, Updates, or with `delorun setup privacy`. Setup itself shows one line, "Delorun sends nothing about you", with a link to the privacy page.

Each file these checks download is checked against its signature, so a server that hands out a changed file fails the check. Delorun downloads no list of revoked plugins, because the project publishes none.

### Only when you opt in

Setup never turns on DeepSeek's session-log upload. It turns on reach only when you answer Yes to "Use Delorun from your other devices too? (phone, tablet, another computer, over Tailscale)" or pass `--phone` (or `--devices`); the question starts on No, and `--yes` and `--config` alone never turn it on.

- **DeepSeek's session-log upload** is off until you turn it on in Settings, Safety, Privacy. When it is on, each request to DeepSeek's official API also carries the part of your chat's log not sent yet: your messages, the replies, tool calls with their results, workspace paths and feedback.
- **Analytics.** DeepSeek Harness's own analytics are switched off in the preview. The [profile](../../reference/glossary.md#profile) `delorun` runs collects none, and Settings, Privacy says so. Delorun's own opt-in telemetry is not part of the preview.
- **Feedback.** The profile `delorun` runs has no feedback dialog, so it sends no feedback.
- **Model requests** go to the [model provider](../../reference/glossary.md#provider) you set up, and carry what the model receives for each turn.
- **Reach** sends traffic through the provider you choose, as the table above says.

<details>
<summary>Edge cases</summary>

- If the release log cannot be reached, then Delorun starts and shows a warning — nothing to fix; it checks again at the next start.
- If you turned the update check off, then you hear of new releases only when you run `delorun update` — run it now and then.

</details>

## Checking it yourself

- **The Security panel.** The shield at the foot of the sidebar opens it. Five rows answer what the agent can do, whether you can undo a change, who can reach the studio, what you added and whether this copy of Delorun is genuine. Green means the protection is on and checked; amber marks something you chose or something that needs a look; red means a protection is off or failing, and the row says what to do. Undo covers changes to Delorun and its plugins, not your project files: it stays green whether or not you review changes before they load, because Delorun records each one and you can undo it in Changes, and turns red only when Changes cannot read its records or saved no version to undo. Advanced shows what each row checks and when. Shortly after Delorun starts, once no chat has been busy for a moment, it hashes every installed file through the launcher at low priority, and it stops if a chat starts working; until then this copy reads "Signature verified · checking files". If the check cannot run, for example while another Delorun command changes the installed release, this copy reads "This copy's signature and files were not checked." and Advanced shows why; it never reads as verified, and Run the full check tries again. It reads plugins and your changes again after you add, update, switch or remove a plugin.
- **`delorun verify`** checks that the installed release is signed, that it is in the public release log, and that its files are the signed ones. It does not check isolation, exposure, sign-in, plugins or data sharing: the report lists each as `not run` and ends with `this is not a full verification of this Delorun`. The checks run as you, so a program running as you could tamper with them.
- **`delorun logs`** shows each log, where it is and what it holds ([Where Delorun keeps its logs](../help/logs.md)).

<details>
<summary>Go further</summary>

- **Check the launcher.** npm serves the `delorun` [launcher](../../reference/glossary.md#launcher) before any Delorun check runs, so check it separately. `delorun verify` prints a `Launcher` line with the integrity that the installed release's signed manifest gives the launcher you ran. Compare it with the output of `npm view delorun@<version> dist.integrity`.
- **Compare the release roots.** The project publishes the SHA-256 of each release root file and its key ids on this page and in each release's notes. Compare them with the root files under the launcher package's `roots/` directory.
- Setup installs the `delorun` command at the version you ran, never the newest version npm serves.

</details>

## Reporting a problem

Report a suspected vulnerability privately, as [SECURITY.md](../../../../SECURITY.md) describes, and not in a public issue. For other problems, follow [CONTRIBUTING.md](../../../../CONTRIBUTING.md), or write to support@delorun.com.

**Next.** To see the protections themselves, read [What Delorun protects](safety.md). To reach your studio from your phone, read [Reach the studio from your phone](../everyday-use/reach.md). If something went wrong, find its message in [Troubleshooting](../help/troubleshooting.md).

## For the technically curious

The [threat model](../../security/threat-model.md) lists every boundary, its defence and what Delorun does not protect against. The [verification checks contract](../../contracts/c15-verification-checks.md) defines each `delorun verify` check, and the [reach providers contract](../../contracts/c07-reach-providers.md) defines what each reach option may use.
