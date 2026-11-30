---
description: "Delorun 为了什么、要去往哪里：各个阶段逐步兑现的承诺、按顺序排列的通往 1.0 的各个阶段、1.0 之后的方向、Delorun 如何盈利，以及不计划做什么。"
---

# 路线图

[English](roadmap.md) | 中文

> 本页是英文页面的模型翻译。如有出入，以英文页面为准。

## 摘要

本页是指南中唯一描述 Delorun 目前尚未做到之事的地方。它帮助你判断自己需要的东西是否在路上。你不需要任何前置知识。指南的其他页面都按 Delorun 现在的样子来描述。路线图遵循 Delorun 的 [1.0 计划](../../../PLAN.md)：按顺序列出通往 `1.0.0` 的各个阶段，每个阶段在满足它自己的检验时完成，然后是 `1.0.0` 之后的方向。它不含日期，也不含 `1.0.0` 以外的版本号；计划会变，所以请把每一项当作意向，而不是承诺。

## 目录

- [Delorun 为了什么](#what-delorun-is-for)
- [通往 1.0 的阶段](#the-stages-to-10)
- [1.0 之后](#after-10)
- [Delorun 如何盈利](#how-delorun-earns)
- [不计划做什么](#not-planned)
- [关注进展](#follow-along)
- [接下来读什么](#what-to-read-next)

<a id="what-delorun-is-for"></a>
## Delorun 为了什么

Delorun 是一个自托管的个人 agent harness（智能体框架），由你来改。它在你自己的机器上、用你自己的模型运行。当某件事妨碍到你时，你提出来，harness 就会改变自己：改动在一旁构建、经过检查、在你决定后安装，并且随时一步就能撤回。它构建于 [DeepSeek Harness](../reference/glossary.zh.md#stock) 之上，能运行它的插件。

Delorun 的[章程](../../../CHARTER.md)作出以下承诺，下面的各个阶段就是 Delorun 逐步兑现它们的方式：

1. **你的 harness 属于你。** 一切都可以修改：设置、插件、studio、核心代码。你的改动在更新后依然保留；否则，在任何东西改变之前，会告诉你哪些改动无法保留以及原因。
2. **总有退路。** 每一处改动的代码，无论是你的还是官方的，都可以撤回。无法启动的 harness 会自行回到上一个能正常工作的版本，你也可以在 Delorun 内部修复出问题的地方。
3. **一次知情的决定，而不是许多次提示。** 智能体在受限的范围内自由工作。在你能看清自己要决定什么的时候，只问你一次，并附上 harness 得出的事实。只有你自己的话才能发起对你的 harness 的改动。对安全核心的改动总会再次按名称询问你。
4. **除非你选择，否则任何关于你的东西都不会离开你的机器。** 没有遥测：Delorun 没有自己的遥测，上游的桌面分析在你于设置 → 隐私中开启之前一直关闭。分享一处改动始终由你来做，并会准确显示发送的内容。Delorun 自己的服务从不持有你的 harness 的密钥，中继只转交它无法读取的加密字节。
5. **你的模型，你的平台。** 没有内置或偏好的提供方，本地模型是一等公民。Linux、Apple 芯片上的 macOS、Windows 和桌面应用都得到支持。
6. **诚实的说法。** 只有测试证明了的限制才称为已强制执行；在某个平台无法强制执行某项保护时，产品会说明这一点。实验性的内容会注明是实验性的。只要有检查失败，就不会显示为已验证。
7. **官方代码在运行之前经过验证，** 你的 harness 与官方发布版本之间的差异始终可见。
8. **插件在更新后依然可用。** 插件声明的是接口级别，而不是 harness 版本。在 1.0 上运行的插件能在每个 1.x 上运行。原版 DeepSeek Harness 插件通过一个兼容层运行。

目前 Delorun 只部分兑现了这些承诺。它在 Linux 上、以及通过 WSL2 在 Windows 上运行，新的 chat 从 DeepSeek 开始，无法启动的 harness 还不会自行恢复，插件声明的是一个 harness 版本范围。[从 DeepSeek Harness 切换](get-started/switching.zh.md)介绍了 Delorun 现在能做什么。

<a id="the-stages-to-10"></a>
## 通往 1.0 的阶段

各个阶段按以下顺序进行。一个阶段在满足它的检验时完成，而不是在某个日期完成，计划写明了每项检验。

0. **打基础。** 章程和计划进入仓库，任何工具中的智能体都能遵循的指引，在 Delorun 自己的机器上运行的检查，以及给维护者的每夜构建。
1. **验证循环。** 在今天的代码上做一个原型，检验其中的难点：不重启就替换正在运行的 harness 的部分组件、重启后恢复聊天、一处改动多快生效、在[沙箱](../reference/glossary.zh.md#sandbox)内构建改动、让改动跨越多次更新延续下去，以及从人为植入的故障中恢复。
2. **摇晃测试。** 一条命令用替身模型对真实安装运行脚本化场景：全新安装、一个 DeepSeek Harness 插件、一部已配对的手机、一个本地模型、一次保留聊天的重启。它会成为每次改动的必需检查。
3. **重构。** 重新组织代码，让每个理念只有一个名字、一种实现和一个明确的负责者，这样你的智能体读起来、改起来都更容易。
4. **把循环做好。** `1.0.0` 的核心：你提出要求，你的智能体在一旁构建改动，harness 检查它，你看着摆在面前的事实做一次决定。更新会把你的改动带过去，无法启动的 harness 会自行恢复，你也可以把一处改动分享给别人。
5. **补齐。** 每个聊天各自的模型设置、一个展示你的机器的面板、声明接口级别的插件、插件[索引](../reference/glossary.zh.md#catalogue)、通过你自己的 tailnet 或你托管的中继进行[远程访问](../reference/glossary.zh.md#reach)、外部智能体、中文版指南，以及哪些模型做了哪些工作的记录。
6. **平台。** Arm 上的 Linux、Apple 芯片上的 macOS、原生 Windows 和桌面应用，每一个都每晚通过摇晃测试。
7. **界面。** 与维护者一起对 studio 做一轮设计：名称、安装决定和首次运行。
8. **加固。** 由来自不止一家厂商的模型审计安全核心、决定是否进行外部安全评审、为发布签名密钥举行密钥仪式，以及文档。当每个场景在每个平台上连续多晚都通过时，就发布 `1.0.0`。

<a id="after-10"></a>
## 1.0 之后

方向，没有固定顺序。其中没有一项是承诺。

- **由 Delorun 运营的中继。** 不借助 Tailscale 或你自己的中继进行远程访问，将在 `1.0.0` 之后决定。[Delorun 中继](../reference/glossary.zh.md#delorun-relay)只会转交它无法读取的加密流量，Delorun 自己的服务从不持有你的 harness 的密钥。目前，远程访问是你自己的 tailnet 上的 Tailscale（[用手机访问 studio](everyday-use/reach.zh.md)）。
- **团队。** `1.0.0` 之后，维护者与第一家公司合作，按其工作来塑造 Delorun（[Delorun 如何盈利](#how-delorun-earns)）。
- **额外的机器。** 在一个 studio 中，让聊天运行在笔记本、服务器或家用实验室的机器上。
- **隔离。** Docker 工作区，也就是工作区的命令在容器中运行。
- **远程访问与登录。** 通过 Tailscale Funnel 访问，以及使用通行密钥或你自己的登录提供方登录（[每个远程访问选项向其提供方展示什么](safety-and-updates/trust.zh.md#what-each-reach-option-shows-its-provider)对它们做了比较）。
- **验证。** 对隔离、暴露、登录、插件和数据共享的 `delorun verify` 检查；可在安装插件前运行的可选插件安全评审；以及弹出插件同时在你的 profile 中保留其设置。
- **Studio。** Delorun 自己的手机侧边栏，以及覆盖你所有聊天的[活动历史](../reference/glossary.zh.md#activity-history)。
- **你的数据。** 工作区检查点（它能让撤销覆盖 agent 改动过的文件），以及定时的本地和异地加密备份。

<a id="how-delorun-earns"></a>
## Delorun 如何盈利

Delorun 是 MIT 许可并且免费的，其中没有任何东西为付费而保留；从 `1.0.0` 起，团队可以为定制插件和集成付费，是否还会出售其他东西尚未决定，但如果出售，那也是一项服务，绝不会是被锁住的功能。

你可以自己部署，任何人也可以为他人托管。所有人用的代码都是同一份。赞助者可以在 GitHub 上支持这个项目。Delorun 没有托管候补名单，因为托管尚未决定。

<a id="not-planned"></a>
## 不计划做什么

Delorun 不计划收集遥测，不计划偏好某一家模型提供方，不计划把其他 harness 当作产品来管理，不计划把一个聊天拆分到多台机器上，也不计划出售模型访问。

<a id="follow-along"></a>
## 关注进展

每个版本的说明都会写明改动了什么。delorun.com 上的订阅列表会为每篇重要文章和每个版本发送一条通知，不会更频繁。要建议或讨论某个方向，请使用项目 GitHub Discussions 中的 Ideas 分类，或写信到 support@delorun.com（[CONTRIBUTING.zh.md](../../../CONTRIBUTING.zh.md) 说明如何提出功能建议）。

<details>
<summary>进一步了解</summary>

- 阅读 [从 DeepSeek Harness 切换](get-started/switching.zh.md#what-stays-the-same-and-what-is-different)，了解每项缺失在今天的情况。
- 阅读[问答](help/questions.zh.md)，了解 Delorun 为什么是现在这样。

</details>

<a id="what-to-read-next"></a>
## 接下来读什么

要了解 Delorun 今天能做什么，请阅读 [从 DeepSeek Harness 切换](get-started/switching.zh.md)。要安装它，请阅读[安装与首次运行](get-started/install.zh.md)。
