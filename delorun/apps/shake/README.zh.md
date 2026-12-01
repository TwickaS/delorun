# Delorun shake test

[English](README.md) | 中文

> 英文页面是当前版本；本页可能落后于它。

`@delorun/shake` 是 shake 测试的包，位于 `delorun/apps/shake` 的私有包：在一次性 home 中针对真实的 Delorun 安装运行脚本化场景，并为模型以及 Delorun 会接触的其他程序提供替身（[PLAN.md](../../../PLAN.md) §7）。它还存放 shake 测试与等待时间基准（`delorun/apps/benchmarks`）共用的安装 harness，因此把从源码树构建的发布版本安装到一次性 home 只有一种方式。

## 运行

`pnpm run shake` 从源码树构建运行时闭包（按提交缓存在 `.cache/delorun-shake/` 下），然后在仅限回环的网络命名空间中重新运行自身。在那里，它用一次性密钥把一个发布版本签入本地渠道，像普通用户那样用启动器把它安装到模板 home 中，并让每个选中的场景在该 home 的独立副本中、针对各自的替身模型运行。它写出一份 JSON 报告；有场景失败时退出码为 1。harness 本身失败时（渠道、模板 home 的安装、某个替身），报告状态为 `error` 并指明出错的步骤，退出码为 2，与用法错误相同。SIGINT 或 SIGTERM 会让进行中的步骤停止，停止 Delorun 和替身，删除一次性根目录，把报告写为 `interrupted` 并以 130 退出。失败的清理步骤会作为警告写入报告。替身模型收到超出脚本的回合请求或脚本中还有未用完的回复时，场景失败；studio 调用或跟随 chat 等待超过一分钟也会使场景失败。

- `--set pr|nightly|release|<场景 id>` 选择场景，可用逗号分隔或重复给出；省略时为 `pr`。
- `--closure <dir>` 从别处构建的闭包安装。
- `--keep` 保留失败场景的一次性根目录。
- `--report <file>` 把报告写到该文件，而不是 `.cache/delorun-shake/reports/`。
- `--list` 列出场景；`--prepare` 构建闭包后停止。

从签名渠道文件夹安装（`--channel`、`--launcher`）随 #319 提供。

## 场景

一个场景是 `scenarios/` 中的一个模块，加上 `scenarios/index.ts` 中的一行。它声明自己的 id、标题、所属集合、等待用户决定的确切次数以及模型的回复；它的 `run` 会拿到已安装的 home、`delorun`、`restart()`（`delorun stop`、`delorun start` 并重新登录）、已登录的 studio、`page()`（已登录 studio 的无头 Chromium 页面）、模型、用于命名失败时所报告步骤的 `step()`、用于记录由后续阶段构建的步骤的 `pending()`、`person`，以及像用户输入那样在终端上运行 `delorun` 的 `terminal()`。所有 pending 标记都列在 `src/pending.ts` 中，构建该步骤的 issue 会在那里删除它的标记。场景用 `node:assert/strict` 断言。

person 是 Delorun 等待决定时唯一作答的一方。场景用 `person.expect(kind, match)` 声明它遇到的每次询问及其回答（`allow()`、`deny()` 或 `answer(value)`）。第一次意外询问会使场景停下，并给出其种类和文本。结束时，除非计数等于声明的次数、每个预期都已满足、且计数与 home 会话日志中的 `approval/asked` 记录一致，否则运行失败。报告给出这两个数字。person 自己的消息和引导表单不计数。

- `restart-keeps-chats`（pr、nightly）：两个已有回答的 chat 在 `delorun stop` 和 `delorun start` 之后依然保留，带着历史被列出，其中一个可以继续。

## 模块

- `src/harness/` 存放 harness：拒绝使用真实 home 的一次性根目录（`roots.ts`）、运行在其中重新运行自身的仅限回环网络命名空间（`isolation.ts`）、带计时输出行的子进程（`processes.ts`）和机器信息（`machine.ts`）。
- `src/fixtures/` 存放安装 fixture（测试前置数据）：由源码树构建的基础运行时闭包及由它派生的发布闭包（`closure.ts`）、一次运行的本地签名渠道、替代发布日志和启动器（`channel.ts`），以及已安装的 home 及在其中运行的命令（`home.ts`）。
- `src/standins/` 存放替身：`model.ts`，一个在回环地址上按脚本以 DeepSeek Messages 协议作答的模型。
- `src/studio-client.ts` 驱动 studio 的 Web API：用启动链接登录、打开 chat 并记录一次回合。`src/studio.ts` 是场景所用的 studio：创建 chat、发送消息、列出并读回。
- `src/run.ts` 是命令本身；`src/options.ts` 是它的命令行，`src/scenario.ts` 是场景格式，`src/report.ts` 是报告，`src/pending.ts` 是 pending 标记，`src/interrupt.ts` 规定 SIGINT 和 SIGTERM 如何停止一次运行。
- `src/person/` 存放 person（`person.ts`）以及其询问到达的渠道：
  - `events.ts`：studio 的 `$events` 流，承载审批服务的请求和模型的提问；
  - `cards.ts`：studio 轮询的卡片：设备的配对请求或解锁请求，以及等待同意的 MCP 服务器启动。场景结束时 person 会再读一次，但在这最后一次读取之后创建的卡片不会被看到，而且卡片没有可用于核对计数的日志；
  - `person.confirm`：场景发往 studio 路由的确认。没有任何机制阻止场景绕过它直接发送确认，因此由评审者检查每个确认都经过它；
  - `terminal.ts`：伪终端上的 CLI 问题。
  `watch.ts` 让 person 登录到运行中的 studio。`sessions.ts` 用会话日志核对计数，不计场景开始前 home 已有的记录。`seams.ts` 按规则找出源码树中每个询问 person 的位置，若其表格漏列一处，其规格即失败。
- `tests/` 存放 harness、替身模型、studio 客户端、命令和 person 的规格。

每个模块按路径导入，例如 `@delorun/shake/harness/roots`。本包依赖 `@delorun/release` 提供的闭包和签名工具，因此发布版运行时闭包所包含的 `@delorun/cli` 永远不依赖本包。
