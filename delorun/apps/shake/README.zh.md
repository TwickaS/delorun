# Delorun shake test

[English](README.md) | 中文

> 英文页面是当前版本；本页可能落后于它。

`@delorun/shake` 是 shake 测试的包，位于 `delorun/apps/shake` 的私有包：在一次性 home 中针对真实的 Delorun 安装运行脚本化场景，并为模型以及 Delorun 会接触的其他程序提供替身（[PLAN.md](../../../PLAN.md) §7）。它还存放 shake 测试与等待时间基准（`delorun/apps/benchmarks`）共用的安装 harness，因此把从源码树构建的发布版本安装到一次性 home 只有一种方式。

shake 命令及其场景尚未构建；目前本包只存放从基准原样移来的 harness。

## 模块

- `src/harness/` 存放 harness：拒绝使用真实 home 的一次性根目录（`roots.ts`）、运行在其中重新运行自身的仅限回环网络命名空间（`isolation.ts`）、带计时输出行的子进程（`processes.ts`）和机器信息（`machine.ts`）。
- `src/fixtures/` 存放安装 fixture（测试前置数据）：由源码树构建的基础运行时闭包及由它派生的发布闭包（`closure.ts`）、一次运行的本地签名渠道、替代发布日志和启动器（`channel.ts`），以及已安装的 home 及在其中运行的命令（`home.ts`）。
- `src/standins/` 存放替身：`model.ts`，一个在回环地址上按脚本作答的模型。它使用 OpenAI Chat Completions 协议（流式或非流式），并在 `/v1/models` 提供模型列表，即引导流程的本地模型探测查找的位置。它也使用 DeepSeek Messages 协议，供基准测试的 turn 套件使用。带有工具的请求取用脚本的下一个回复，超出脚本的请求得到 500，并记录为 overrun。不带工具的请求得到一个固定标题，并被计数（`sideRequests`）。不是 JSON 或过大的请求体得到 400 或 413，并记录为 malformed。`pending` 显示剩余的回复，`reset()` 在场景之间清空脚本和记录。给定模型列表时，它拒绝指名其他模型的请求。每个请求都会记录其协议、模型、工具、工具结果和最后一条消息，以及是否带有凭据标头（从不记录其值）。它默认不需要密钥，除非给定一个密钥；它只绑定回环地址，使用给定的端口（在 shake 命名空间内为 `127.0.0.1:11434`）。
- `src/studio-client.ts` 驱动 studio 的 Web API：用启动链接登录、打开 chat 并记录一次回合。
- `tests/` 存放 harness、替身模型和 studio 客户端的规格。

每个模块按路径导入，例如 `@delorun/shake/harness/roots`。本包依赖 `@delorun/release` 提供的闭包和签名工具，因此发布版运行时闭包所包含的 `@delorun/cli` 永远不依赖本包。
