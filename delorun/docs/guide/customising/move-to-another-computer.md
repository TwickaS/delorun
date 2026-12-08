---
description: "Move Delorun to another computer: install it fresh there, copy your old Delorun folder without its secrets, then import your chats and workspaces with delorun import-home and your setup with delorun setup import. What comes with you, what you set again (your model key, paired devices), and how to move project folders that live at another path."
---

# Move Delorun to another computer

English | [中文](move-to-another-computer.zh.md)

## Summary

This page moves your chats, workspaces, plugins, model choices and settings from one computer to another. You install Delorun fresh on the new computer, copy your old Delorun folder across without its secrets, and import from that copy. Your chats open on the new computer as your own, in the same workspaces. Your model key, your paired devices and the permissions you gave stay with the old computer, and you set them again. You need a terminal on both computers and a way to copy a folder between them, such as a USB drive or `scp`.

## Contents

- [Before you start](#before-you-start)
- [On the old computer](#on-the-old-computer)
- [On the new computer](#on-the-new-computer)
- [Project folders at another path](#project-folders-at-another-path)
- [What comes with you](#what-comes-with-you)
- [For the technically curious](#for-the-technically-curious)

## Before you start

- Install Delorun on the new computer and finish setup ([Install and first run](../get-started/install.md)). Use the same release as the old computer, or a newer one.
- Copy your project folders to the new computer too. Delorun keeps your chats, not the folders they work in.

Why not copy the whole Delorun folder? Its programs are built for one kind of computer, and its secrets belong to the old one: the key that signs what that computer exports, its paired devices and its sign-in records. A copy of the whole folder is a [backup](home.md) for the same computer, not a move.

## On the old computer

1. Stop Delorun:

   ```sh
   delorun stop
   ```

2. Write your setup into one file: your plugins, model choices and settings ([Move your setup](move-your-setup.md)):

   ```sh
   delorun setup export --out my-setup.delorun
   ```

3. Copy your Delorun folder, `~/.delorun`, without its secrets and programs, to a folder you take with you. On Linux and macOS:

   ```sh
   rsync -a --exclude secrets --exclude .credentials.yaml --exclude .env --exclude runtimes --exclude staging --exclude packs --exclude run ~/.delorun/ ~/delorun-copy/
   ```

4. Take `~/delorun-copy` and `my-setup.delorun` to the new computer.

## On the new computer

1. Stop Delorun if it runs: `delorun stop`.
2. Import your chats, attachments and workspaces from the copy:

   ```sh
   delorun import-home --from ~/delorun-copy
   ```

   Delorun shows everything it would copy, and what stays behind and why, then asks `Copy your chats, attachments and workspace list into the Delorun home? [y/N]`. Your folder copy is only read. Add `--dry-run` to see the list without copying anything. If your project folders now live at another path, add `--folder` ([below](#project-folders-at-another-path)).

3. Import your setup:

   ```sh
   delorun setup import my-setup.delorun
   ```

   Delorun lists what it changes and asks `Replace the setup of the profile default with this one? [y/N]`. It shows the file as signed by another computer's key, with that key's fingerprint; compare it with the one the export printed.

4. Add your model key again, which no copy carries: `delorun setup key`, or in the studio under Settings → Agent → Models.
5. Start Delorun: `delorun`. Pair your phone or other devices again if you used them ([Reach](../everyday-use/reach.md)).
6. When everything is there, delete `~/delorun-copy` and `my-setup.delorun` from the new computer. The old computer keeps its Delorun as it was.

## Project folders at another path

Each workspace and each chat names the folder it works in, such as `/home/ubuntu/work/app`. If your folders live somewhere else on the new computer, such as `/home/ana/work/app`, name each move when you import:

```sh
delorun import-home --from ~/delorun-copy --folder /home/ubuntu/work=/home/ana/work
```

Every workspace and chat in the old folder or below it lands in the new one. Repeat `--folder` for each folder that moved. The preview lists each move with the workspaces and chats it moves, or says that it moves none. A workspace moved into a place Delorun never uses, such as a hidden folder of your home folder, stays behind with its chats.

## What comes with you

| Comes with you | Set again on the new computer |
| --- | --- |
| Your chats and their attachments | Your model key (`delorun setup key`) |
| Your workspaces | Your paired phone and other devices |
| Your plugins, model choices and settings, through the setup file | Full access you gave a folder, and the other permissions you gave |
| Plugins you made, held for your review when protection is on | |
| Your instructions (`AGENTS.md`) and skills, each after a yes, when the new computer has none of its own | |

A chat that ran with full access opens on the safer preset until you allow full access for its workspace again. A chat that stopped in the middle of a turn stays behind, and the preview says so.

## For the technically curious

`delorun import-home` is the [stock-home import of contract C8](../../contracts/c08-archive-and-trash.md#the-stock-home-import): a Delorun home is an upstream home with Delorun's own entries, which the import leaves behind, and [folder moves](../../contracts/c08-archive-and-trash.md#folder-moves) rewrite only each chat's header. The setup file is [C8's setup archive](../../contracts/c08-archive-and-trash.md#the-setup-archive). The shake scenario `move-to-another-computer` (`delorun/apps/shake/scenarios/`) runs this page in a real install: two workspaces with a chat each and a changed default model, moved with their folders at new paths, keep their chats, their workspaces and the model.
