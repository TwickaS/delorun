---
description: "把 Delorun 迁移到另一台电脑：在那里全新安装，复制旧的 Delorun 文件夹但不含其中的密钥，再用 delorun import-home 导入聊天与工作区，用 delorun setup import 导入 setup。哪些会随你迁移，哪些要重新设置（模型密钥、已配对设备），以及如何迁移位于其他路径的项目文件夹。"
---

# 把 Delorun 迁移到另一台电脑

[English](move-to-another-computer.md) | 中文

## 摘要

本页把你的聊天、工作区、插件、模型选择与设置从一台电脑迁移到另一台。你在新电脑上全新安装 Delorun，把旧的 Delorun 文件夹复制过去但不含其中的密钥，再从这份副本导入。你的聊天在新电脑上作为你自己的聊天打开，并且位于同样的工作区中。你的模型密钥、已配对的设备和你给出的权限留在旧电脑上，需要重新设置。你需要两台电脑上的终端，以及在它们之间复制文件夹的方法，例如 U 盘或 `scp`。

## 目录

- [开始之前](#before-you-start)
- [在旧电脑上](#on-the-old-computer)
- [在新电脑上](#on-the-new-computer)
- [位于其他路径的项目文件夹](#project-folders-at-another-path)
- [哪些会随你迁移](#what-comes-with-you)
- [给想深入了解的人](#for-the-technically-curious)

<a id="before-you-start"></a>

## 开始之前

- 在新电脑上安装 Delorun 并完成 setup（[安装与首次运行](../get-started/install.zh.md)）。使用与旧电脑相同或更新的版本。
- 也把你的项目文件夹复制到新电脑。Delorun 保存的是你的聊天，而不是它们工作所在的文件夹。

为什么不复制整个 Delorun 文件夹？其中的程序是为一种电脑构建的，其中的密钥属于旧电脑：为那台电脑导出的内容签名的密钥、它的已配对设备和它的登录记录。整个文件夹的副本是同一台电脑的[备份](home.zh.md)，而不是迁移。

<a id="on-the-old-computer"></a>

## 在旧电脑上

1. 停止 Delorun：

   ```sh
   delorun stop
   ```

2. 把你的 setup 写入一个文件：你的插件、模型选择与设置（[迁移你的 setup](move-your-setup.zh.md)）：

   ```sh
   delorun setup export --out my-setup.delorun
   ```

3. 把你的 Delorun 文件夹 `~/.delorun` 复制到一个你随身带走的文件夹，不含其中的密钥与程序。在 Linux 与 macOS 上：

   ```sh
   rsync -a --exclude secrets --exclude .credentials.yaml --exclude .env --exclude runtimes --exclude staging --exclude packs --exclude run ~/.delorun/ ~/delorun-copy/
   ```

4. 把 `~/delorun-copy` 和 `my-setup.delorun` 带到新电脑。

<a id="on-the-new-computer"></a>

## 在新电脑上

1. 如果 Delorun 正在运行，先停止它：`delorun stop`。
2. 从副本导入你的聊天、附件与工作区：

   ```sh
   delorun import-home --from ~/delorun-copy
   ```

   Delorun 会显示它将复制的一切，以及哪些留在原处和原因，然后询问 `Copy your chats, attachments and workspace list into the Delorun home? [y/N]`。你的文件夹副本只会被读取。加上 `--dry-run` 可以只看列表而不复制任何内容。如果你的项目文件夹现在位于其他路径，加上 `--folder`（[见下文](#project-folders-at-another-path)）。

3. 导入你的 setup：

   ```sh
   delorun setup import my-setup.delorun
   ```

   Delorun 列出它要更改的内容，并询问 `Replace the setup of the profile default with this one? [y/N]`。它把该文件显示为由另一台电脑的密钥签名，并给出该密钥的指纹；请与导出时打印的指纹比较。

4. 重新添加你的模型密钥，任何副本都不携带它：`delorun setup key`，或在 studio 的 Settings → Agent → Models 中添加。
5. 启动 Delorun：`delorun`。如果你使用过手机或其他设备，请重新配对它们（[远程访问](../everyday-use/reach.zh.md)）。
6. 一切就绪后，从新电脑上删除 `~/delorun-copy` 和 `my-setup.delorun`。旧电脑上的 Delorun 保持原样。

<a id="project-folders-at-another-path"></a>

## 位于其他路径的项目文件夹

每个工作区和每个聊天都记录它工作所在的文件夹，例如 `/home/ubuntu/work/app`。如果你的文件夹在新电脑上位于别处，例如 `/home/ana/work/app`，请在导入时指名每次移动：

```sh
delorun import-home --from ~/delorun-copy --folder /home/ubuntu/work=/home/ana/work
```

旧文件夹及其下的每个工作区和聊天都落在新文件夹中。每个移动过的文件夹重复一次 `--folder`。预览列出每个移动及其移动的工作区与聊天，或说明它没有移动任何内容。移动到 Delorun 从不使用的位置（例如你 home 文件夹中的隐藏文件夹）的工作区，会连同其聊天留在原处。

<a id="what-comes-with-you"></a>

## 哪些会随你迁移

| 随你迁移 | 在新电脑上重新设置 |
| --- | --- |
| 你的聊天及其附件 | 你的模型密钥（`delorun setup key`） |
| 你的工作区 | 你已配对的手机与其他设备 |
| 你的插件、模型选择与设置，通过 setup 文件 | 你给某个文件夹的完全访问权限，以及你给出的其他权限 |
| 你自己制作的插件，在保护开启时等待你审阅 | |
| 你的指令（`AGENTS.md`）与技能，在新电脑没有自己的指令与技能时，各自经你同意后迁移 | |

曾以完全访问权限运行的聊天会以较安全的预设打开，直到你再次为它的工作区允许完全访问。在一个回合中途停止的聊天会留在原处，预览会说明这一点。

<a id="for-the-technically-curious"></a>

## 给想深入了解的人

`delorun import-home` 是[约定 C8 的 stock home 导入](../../contracts/c08-archive-and-trash.zh.md#the-stock-home-import)：Delorun home 是加上了 Delorun 自己条目的上游 home，导入会把这些条目留在原处，而[文件夹移动](../../contracts/c08-archive-and-trash.zh.md#folder-moves)只改写每个聊天的头部。setup 文件是 [C8 的 setup 归档](../../contracts/c08-archive-and-trash.zh.md#the-setup-archive)。shake 场景 `move-to-another-computer`（`delorun/apps/shake/scenarios/`）在真实安装中运行本页：两个各有一个聊天的工作区和一个改过的默认模型，在文件夹位于新路径的情况下迁移，保留了它们的聊天、工作区和模型。
