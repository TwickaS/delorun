---
description: "约定 C16：设置的提示回答所读取的开关注册表；对等组合的承诺、其覆盖层与相关检查均已退役。"
---

# 约定 C16：对等组合

[English](c16-parity-composition.md) | 中文

> 英文页面是当前版本；本页可能落后于它。

<a id="summary"></a>
## 摘要

C16 曾承诺：关闭模型可见新增内容的 Delorun 会原样回放上游录制的场景。两个检查维护这一承诺：对等回放与 `parity-switches`。两者均已退役，它们读取的覆盖层与暂存场景一并移除，该承诺也随之退役。1.0 章程改为通过一个兼容层让原版插件继续可用（[`PLAN.md`](../../../PLAN.md) 第 4 节）。上游自己的录制会话回放 `tests:snapshots` 仍在运行，包括 `snapshots/` 下 Delorun 已录制的开关开启场景。

<a id="status"></a>
## 状态

除开关注册表外均已退役。[`@delorun/contract-parity-composition`](../../packages/contract-parity-composition/README.zh.md) 中的 `PARITY_SWITCHES` 仍是设置提示取值的来源：`@delorun/setup-apply` 中的 `promptRows` 用每个开关的对等取值作为“少问一些”回答的取值。注册表保留到第 4 阶段以新的预设与同意机制取代它为止（[`PLAN.md`](../../../PLAN.md) 第 3.6 节）。

<a id="switch-registry"></a>
## 开关注册表

每条记录给出开关 `id`、注册它的包或编辑、它在 Delorun 组合中的 `defaultValue`、它的 `parityValue`（上游的行为）、它是否触及模型，以及已构建开关的 Config 字段和它所开关的源文件。`@delorun/bundle-local` 中的 `composition.integration.spec.ts` 让每个已构建开关的 `defaultValue` 与 Delorun 的默认组合保持一致，并把没有默认行触及的开关列为已知失败；没有任何检查再拿 Config schema 的默认值对照其 `parityValue`。改变某个开关的默认值或对等取值会改变设置的回答，因此按设置变更评审；删除记录或复用 id 会递增 `PARITY_REGISTRY_VERSION`。

<a id="changed-defaults"></a>
## 已更改的默认值

Delorun 有意更改了以下上游默认值。

| 默认值 | Delorun | 上游 |
| --- | --- | --- |
| studio 引导中选中的智能体预设（`agent-preset-registry.config.default`） | 注册表中为 `ptc`；没有任何交付行设置它，因此 CLI profile 保留 `standard` | `standard` |
| 按工作区的权限预设（`permission_defaults`） | 新工作区从 `workspace-write` 开始；为某个工作区选择 `danger-full-access` 需要针对该工作区的一次同意；每个工作区的沙箱命令与 `web_fetch` 可达其设置允许的网络，默认为 `open` | `workspace-write` 加 `ask` 审批，完全访问无需同意 |
| 桌面分析（`product-analytics.config.enabled`） | `false` | `false` |
| DeepSeek 会话日志上传（`session-log-deepseek.config.enabled`） | 在每个挂载 `@delorun/bundle-local` 的 profile 中为 `false` | `true`；Delorun 同样交付的、`web` profile 上的上游原生 `dsh` 启动器仍会上传 |

<a id="security"></a>
## 安全

要求：

- 人实际运行的组合会挂载这些同意插件：`@delorun/bundle-local`（CLI profile 唯一添加的 Delorun 层）插入 `delorun-instruction-consent`、`delorun-mcp-consent`、`delorun-permission-defaults`、`delorun-schedule-consent`、`delorun-fetch-guard`、`delorun-plugin-changes`、`delorun-workspace-rename` 与 `delorun-update-gate` 各行并开启其开关。`container_denial_marker` 是上游 `sandbox-policy` 行的字段，没有任何交付层设置它，因此它运行其 Config 默认值，即关闭。
- 交付的 sandbox 行保护 Delorun 主目录：`@delorun/bundle-local` 把它的 `protectedHome` 设为 harness 主目录（对每个运行时进程而言即 Delorun 主目录），并带上 C1 的读取豁免，因此受限命令无法读取 `<home>/secrets` 下的同意存储；`delorun start` 再把该 profile 的通道套接字加入 `deniedSockets`。
- `plugin_manager_read_exemption` 只豁免五个只读动作。每个写入动作仍需要 `danger-full-access` 提权。
- 容器内的拒绝永远不会附带提权指引，`bwrap` 的策略拒绝永远不会被标为 `environment`。
- 模型发起的、对指令层文件的写入、将定时任务投递到完全访问工作区，以及添加 MCP 服务器，都须先等待其同意，才会产生任何效果。

拒绝测试（每个名称都是一个测试的标题；给出文件的行从仓库根目录写出其路径）：

| 测试名 | 证明的行为 |
| --- | --- |
| `refuses a loopback fetch, an instruction-file write, full access without a grant and an agent's plugin install, and runs its turns only after the gate is released`（`delorun/apps/cli/tests/headless-guards.integration.spec.ts`）；`resolves the hostname and refuses a private target before any connection` 与 `classifies an IPv6-literal destination without a lookup: a public one reaches the transport, loopback and link-local do not`（`delorun/packages/plugin-fetch-guard/tests/provider-guard.spec.ts`）；`refuses %s as %s`（`delorun/packages/plugin-fetch-guard/tests/guard.spec.ts`） | 在组合好的 headless profile 中，`web_fetch` 访问 `127.0.0.1` 会被拒绝，并返回 fetch guard 的带类型错误。在 fetch provider 中，解析到私有地址的主机名、`[::1]` 与 `[fe80::1]` 都在任何连接之前被拒绝，且该守卫把 `169.254.169.254` 与 `fe80::1` 归类为链路本地地址。 |
| `refuses a chat that moved to a wider preset, with the reason`（`delorun/packages/plugin-schedule-consent/tests/consent.spec.ts`）；`pauses a due delivery the consent refuses, wakes nobody, and reports the reason`（`packages/schedule/schedule/tests/consent.spec.ts`） | 对于从获批预设改为完全访问的聊天，同意会拒绝向它投递，并写明这一改动。同意拒绝的到期投递会使该任务暂停、在日志中记下原因，且不唤醒任何聊天。 |
| `requires consent for an instruction-layer write, with the effect and the diff in the note`（`delorun/packages/plugin-instruction-consent/tests/consent.spec.ts`）；`refuses a loopback fetch, an instruction-file write, full access without a grant and an agent's plugin install, and runs its turns only after the gate is released`；`allowed is refused, reported on the device, and leaves the file unchanged`（`delorun/apps/cli/tests/denial/reach/computer-only.spec.ts`） | 模型发起的、对 skill 或 `AGENTS.md` 的写入会请求一份写明效果与差异的同意；没有这一审批时，对 `AGENTS.md` 的写入被拒绝，文件保持不变。 |
| `asks for every server under "Always ask", the profile's too`（`delorun/packages/plugin-mcp-consent/tests/origin.spec.ts`） | 在“Always ask”下，MCP 服务器（包括 profile 自己的）会等待其同意：同意待定期间，它不会被连接，其工具也不会提供。 |
| `plugin_manager write actions keep the escalation under the read exemption` | `set_plugin`、`set_bundle`、`install_bundle`、`remove_bundle`、`set_version_exemption`、`undo` 与 `restore` 各自都需要 `danger-full-access` 提权。 |
| `plugin_manager history records no version` | 在豁免路径上，`history` 列出版本但不记录任何版本。 |
| `plugin_manager read_config withholds values of a non-native Config` | 对于不是原生 schema 的 Config，`read_config` 不返回任何取值。 |
| `container denial carries no escalation guidance` | 在默认组合的每种权限模式下，容器内的拒绝都返回环境标记，且不附带提权指引。 |
| `bwrap policy denial is never labelled environment` | 来自 `bwrap` 的 `Read-only file system` 拒绝不会被标为 `environment`。 |
| `refuses a new turn with UPDATE_PENDING before any model request while a source is held, and lets the next one run once released`；`lets a turn that was already running take its next step after the gate is held`（`delorun/packages/bundle-local/tests/update-gate.spec.ts`） | 更新门挂载在智能体循环上，且附着于 `delorunTurnGate` 服务的来源被持有时，新轮次会在任何模型请求之前以 `UPDATE_PENDING` 结束，已在运行的轮次则继续其下一步。 |
| `cannot read a canary under the home's secrets, and reads a file under an exemption`（`delorun/packages/bundle-local/tests/confinement.integration.spec.ts`） | 在默认组合交付的 sandbox 行之下、由 `bwrap` 限制时，工作区命令无法读取 `<home>/secrets` 下的金丝雀文件；同一命令不受限时能读到它，且读取豁免下的文件仍然可读。在 `bwrap` 无法运行的地方，该测试会被跳过。 |

对等检查的拒绝测试随这些检查一同退役：`parity-switches refuses an unregistered model-visible contribution`、`parity replay refuses a model-visible switch left on`、`parity replay refuses record and refresh modes` 与 `parity overlay is not selected by a person's configuration`。
