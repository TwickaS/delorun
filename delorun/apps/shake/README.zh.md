# Delorun shake test

[English](README.md) | 中文

> 英文页面是当前版本；本页可能落后于它。

`@delorun/shake` 是 shake 测试的包，位于 `delorun/apps/shake` 的私有包：在一次性 home 中针对真实的 Delorun 安装运行脚本化场景，并为模型以及 Delorun 会接触的其他程序提供替身（[PLAN.md](../../../PLAN.md) §7）。它还存放 shake 测试与等待时间基准（`delorun/apps/benchmarks`）共用的安装 harness，因此把从源码树构建的发布版本安装到一次性 home 只有一种方式。

## 运行

`pnpm run shake` 从源码树构建运行时闭包（按提交缓存在 `.cache/delorun-shake/` 下），然后在仅限回环的网络命名空间中重新运行自身。在那里，它用一次性密钥把一个发布版本签入本地渠道，像普通用户那样用启动器把它安装到模板 home 中，并让每个选中的场景在该 home 的独立副本中、针对各自的替身模型运行。它写出一份 JSON 报告；有场景失败时退出码为 1。harness 本身失败时（渠道、模板 home 的安装、某个替身），报告状态为 `error` 并指明出错的步骤，退出码为 2，与用法错误相同。SIGINT 或 SIGTERM 会让进行中的步骤停止，停止 Delorun 和替身，删除一次性根目录，把报告写为 `interrupted` 并以 130 退出。失败的清理步骤会作为警告写入报告。替身模型收到超出脚本的回合请求或脚本中还有未用完的回复时，场景失败；studio 调用或跟随 chat 等待超过一分钟也会使场景失败。

- `--set pr|nightly|release|replays|<场景 id>` 选择场景，可用逗号分隔或重复给出；省略时为 `pr`。
- `--closure <dir>` 从别处构建的闭包安装。
- `--keep` 保留失败场景的一次性根目录。
- `--report <file>` 把报告写到该文件，而不是 `.cache/delorun-shake/reports/`。
- `--list` 列出场景；`--prepare` 构建闭包后停止。
- `--channel <dir> --keys <dir> [--previous <version>]` 从一个签名的发布渠道文件夹（例如发布切版的文件夹）安装，而不是从源码树签名发布；它不需要闭包。该文件夹由本次运行的回环 origin 提供服务，由于启动器的渠道 origin 在构建时就已固定，运行会为该 origin 构建启动器。模板 home 安装文件夹中最新的发布。安装 `previous` 的场景从 `--previous` 指定的发布开始，未指定时从较旧发布中最新的一个开始；它从一个时间戳指向该发布的快照安装，快照用 `--keys` 中的 `timestamp.pem` 签名。文件夹中没有较旧的发布时，这些场景会被略过，并在报告中留下警告。该文件夹的发布日志在本次运行的网络之外，所以每次安装都把其发布记录为 `unchecked`，就像用户在无法访问发布日志时一样；启动器和更新器中没有任何检查因此被关闭。需要本次运行自身渠道的场景（切换日志、签名后被改动、不健康、迁移过或相邻的发布）在这种模式下会拒绝运行。由于 shake 会签署一个时间戳指向更早版本的快照，一次运行只接受为单次运行签名的渠道及该次运行的一次性密钥，就像发布切割生成的那样：在提供或签署任何内容之前，它会拒绝不在 `--channel` 文件夹旁边的 `--keys` 文件夹、提供预览根或生产根（按文件摘要或其列出的任一密钥识别）的渠道，以及 `--keys` 中的生产签名密钥（`src/cut-guard.ts`，通过已安装版本冒烟测试也使用的 `@delorun/release/sign/run-keys`，复用 `@delorun/release/sign/refused-keys` 中每夜版的拒绝规则）。此时退出码为 2。

### 录制会话回放

`replays` 组属于 `nightly` 集合，按 `tests:snapshots` 检查的方式运行上游对 `snapshots/` 下已提交会话的无密钥回放（`pnpm run test:snapshot`），之前先构建该检查同样先构建的原生插件。与该测试和场景所用的闭包一样，它读取已构建的上游运行时，而从较旧提交构建的运行时会让本应通过的回放失败。所以该组先读取 `pnpm run build:artifacts` 写下的构建戳：戳指向的提交不是 HEAD，或者没有戳时，该组什么都不运行，只报告一个失败条目 `replays:runtime-build`，提示运行 `pnpm run build:artifacts`。构建戳记录的是提交，所以尚未提交的改动不会被发现。它不需要已安装的 home，也不需要隔离网络，所以在场景之前由外层进程运行。其测试指名的每个场景文件夹是同一份报告中的一个条目，id 为 `replays:<适配器>/<文件夹>`；未指名文件夹的测试，或在其测试运行前就失败的文件，按其文件记为一个条目。条目中有测试失败时，该条目即失败。vitest 跳过的测试不计入。`--set replays` 单独运行该组，不需要闭包；`--set` 给出某个条目的 id 时会再次运行整个组。回放本身、它的检查、输入和预算都不变。

## 植入的故障

`pnpm run shake -- faults <dir> --base <commit>` 用植入产品源码的故障逐一检验 shake 测试本身（[PLAN.md](../../../PLAN.md) §7）。它为基准提交添加一个一次性 worktree，并用 `setup-worktree.ts` 准备好它。对文件夹中的每个补丁，它按名称顺序把 worktree 重置到基准提交，应用该补丁，并在启用钩子的情况下提交；提交以 `--model` 写明故障的作者。

随后它在该提交上运行 run-checks 的 lane 层，不含那些评判提交本身而非其代码的检查；`--checks merge` 改为运行 merge 层。运行器构建 shake 检查所需的内容并运行 `pr` 集，只有 `pr` 漏掉故障时才运行 `nightly` 的其余场景。抓到故障的集会把失败的场景再运行一次，以确认这次捕获。各层按成本从低到高运行，一轮在第一次得到确认的捕获处停下：检查抓到故障、且单独再运行时又抓到时，不再为它运行构建和任何集。

无法应用的补丁、被提交钩子改动的补丁，以及被类型检查、lint 或构建抓到的补丁，都记为 `rejected`，因为这对 shake 测试证明不了什么。每个故障写一行 JSON 到 `--out`，默认为 `.cache/delorun-shake/faults/<base>.jsonl`。

- `--baseline <n>` 改为运行未植入故障的基准提交 `n` 次。
- `--every-layer` 在检查抓到故障之后仍运行构建和各个集。
- `--check-slots <n>` 是检查和构建占用的队列份额，未指定时为八个槽位，使一轮运行给其他运行留出余地。这一轮排队的每一步（检查、构建、一个集合）都通过 `with-slots.ts --yield` 申请，先等到没有其他运行在等待槽位。
- `--resume` 跳过文件中已有的故障，使中断的一轮从停下处继续。
- `--summary <file>` 打印这一轮的三个数字：被 `pr` 抓到、被检查抓到而未被 `pr` 抓到（并在旁边列出在第一次捕获下 `pr` 未运行的那些）、以及已落地，并在旁边列出已落地故障中被 `nightly` 抓到的数量。

繁重的步骤经由机器的队列运行，SIGINT 或 SIGTERM 会停止进行中的步骤并移除 worktree。

## 场景

一个场景是 `scenarios/` 中的一个模块，加上 `scenarios/index.ts` 中的一行。它声明自己的 id、标题、所属集合、等待用户决定的确切次数、模型的回复，以及它的 home 开始时运行渠道指向的发布，还是更新可以从其开始的 `previous` 发布；它的 `run` 会拿到已安装的 home、`delorun`、`restart()`（`delorun stop`、`delorun start` 并重新登录，用户在 Delorun 停止期间所做的改动在两者之间进行）、`whileHostRestarts(action)`（运行像 `delorun update` 这样会启动另一个 Host 的操作：期间关闭用户对 studio 的监听，之后 studio 客户端和用户重新登录）、`freshInstall(name)`（启动器首次运行，安装到场景根目录中的一个新 Delorun home）、`launcherPackage`（本次运行的渠道打包的启动器 npm 包）、`command(program, args)`（任意程序，例如 `npm`，在场景的 home 中以其环境运行，就像人在 shell 中运行一样）、`trust`（渠道指向的发布、它所签名依据的发布根、发布日志是否可达、渠道的 origin，把本次运行的发布日志切换为静默或矛盾，把渠道切换到签名后归档被改动过的发布、发布 0.5.1、其后的发布 0.5.2（它的 Host 从不应答更新的健康检查），或其后的发布 0.5.3（它改写 Delorun 的 bundle patch 中与用户所改注释相邻的那一行注释）；每个场景结束后 harness 都会把两者恢复原状）、已登录的 studio（其 `chat` 可以指定 agent 预设，例如 Creator 模式的 `cordis`，其 `begin` 和 `prompt` 发送消息而不等待轮次结束，其 `post` 像页面一样向它的某个路由发送请求）、`page()`（已登录 studio 的无头 Chromium 页面）、`pageAt(link)`（在场景选择的链接上单独打开的页面，例如另一个 home 的登录链接，场景结束后关闭）、模型、用于命名失败时所报告步骤的 `step()`、用于记录由后续阶段构建的步骤的 `pending()`、`person`，以及像用户输入那样在终端上运行 `delorun` 的 `terminal()`（在场景的 home 中，或设置 `DELORUN_HOME` 后在其根目录的另一个 home 中）。所有 pending 标记都列在 `src/pending.ts` 中，构建该步骤的 issue 会在那里删除它的标记。场景用 `node:assert/strict` 断言。

person 是 Delorun 等待决定时唯一作答的一方。场景用 `person.expect(kind, match)` 声明它遇到的每次询问及其回答（`allow()`、`deny()` 或 `answer(value)`）。第一次意外询问会使场景停下，并给出其种类和文本。结束时，除非计数等于声明的次数、每个预期都已满足、且计数与 home 会话日志中的 `approval/asked` 记录一致，否则运行失败。报告给出这两个数字。person 自己的消息和引导表单不计数。

- `restart-keeps-chats`（pr、nightly）：两个已有回答的 chat 在 `delorun stop` 和 `delorun start` 之后依然保留，带着历史被列出，其中一个可以继续。停在第一个 chat 上的 studio 页面不刷新就自己重新连上，列出两个 chat，并显示继续的 chat 的新回答；场景在重启前后让 studio 留在同一个端口上，和用户自己的安装一样。
- `studio-restart-continues-turn`（pr、nightly）：studio 的 Restart now 以 `resumeChats` 请求重启时，一个 chat 的轮次正在执行 `bash` 调用；重启让该轮次暂停，新的 Host 接管后接着继续，每一步的命令只运行一次，轮次只结束一次，且为 completed，home 日志记录这次暂停和继续。
- `first-chat`（pr、release）：在场景自己的 home 旁边新建一个 home，由启动器在没有 setup 答案文件、也没有模型密钥的情况下安装，不提问地完成 setup 并用 `delorun` 启动，它把 studio 的地址交给替身浏览器（一个只把地址记下的 `xdg-open`）：该地址只能登录一次，索引页接受它换来的 cookie，拒绝没有 cookie 的请求，也拒绝第二次使用该地址。替身模型在 Ollama 的地址 `127.0.0.1:11434` 上以 OpenAI 兼容协议、无密钥地监听。安装按发布日志校验了版本（使用 `--channel` 时则记录为 `unchecked`），默认 profile 中每个已开启的行都处于 active。在浏览器中，首次运行向导找到该服务器，用户添加它，Ready 步骤把 Ollama 列为可用，用户开始对话，在输入框中选择它的模型并发送消息；回答以流式出现，没有横幅要求添加模型密钥，重新加载后仍在，页面没有报错，模型恰好收到一个回合，走 Chat Completions，带有 onboarding 的占位 `Authorization` 标头而没有密钥。它声明没有提示；新 home 没有监视，所以那里的任何询问都会让回合停下并使场景失败。
- `local-model`（pr）：用户在浏览器中把首次运行引导留到以后，打开“设置 → 模型”，添加一个不填密钥的自定义模型 API：OpenAI Chat Completions，地址为替身模型的地址（而不是引导流程探测的端口），带一个模型。卡片写入一条没有密钥引用的路由，以及免密钥的占位 `Authorization` 头，它不是机密。把它设为默认模型后，该路由回答一轮对话：模型对对话工作区中的一个文件调用 `read`，这不会询问用户，取回文件文本并流式给出回答。两个请求都通过 Chat Completions 到达，且带有该头，对话中的回答只在一条消息里。
- `device-pairs`（pr）：在 Delorun 停止时运行 `delorun reach on tailscale --yes`，所用的是排在根目录 `PATH` 最前面的替身 `tailscale`，因此 CLI 和 Host 运行的是今天未经改动的 reach 代码；重启后的 Host 让替身提供它的 reach 监听端口。替身手机（`src/standins/phone.ts`，reach 拒绝测试也使用它）以 `tailscaled` 转发的 `Host` 与该监听端口通信。用户在 studio 中打开批准窗口，手机请求配对，用户用手机显示的 8 位代码批准它的卡片（唯一的一次提示），home 只有在算出相同代码时才接受。手机用自己的密钥登录，列出对话，在用户添加的工作区中新建一个对话并发送提示，模型作答。重启后它用同一个密钥再次登录；`delorun devices remove` 移除它之后，它的下一次调用回答 `NOT_SIGNED_IN`，登录回答 `DEVICE_NOT_TRUSTED`。Tailscale 的本地 API 没有替身，因此手机只凭已批准的密钥被接纳，从不被标记为 tailnet 设备。
- `dsh-plugin`（pr、nightly）：在 Delorun 运行时，`delorun plugin add deep-view --registry=<替身>` 安装一个未经修改的 DeepSeek Harness 0.2.2 插件，除了 pnpm 检查自身是否有新版本之外，替身注册表只被请求引入的包。该插件的行变为活动状态，Host 提供该插件的 `show_view` 工具，模型调用它时得到该工具自己的文本。studio 页面加载并启动该插件的客户端部分，没有页面错误，web 启动的审计也没有报告任何未激活的条目。重启之后，该行再次变为活动状态，该工具仍然可以运行，这一点通过 studio 的 Web API 检查。随后就地修改该插件的一个已安装文件：`delorun verify` 报告该插件的安装记录不匹配，并在其物料清单行和警告中指出该文件，信任记录计数为这一个文件并列出它，studio 的信任检查（其插件安装部分所显示的内容）报告该插件已更改并指出该文件；修改之前两者都报告匹配。它声明安装过程不询问用户任何问题（prompts 0）。
- `install-from-npm`（nightly、release）：`npm exec --offline --package=<启动器的包> -- delorun --version` 把发布安装到一个新的 Delorun home，其清单显示在渠道上找到了该发布、检查了签名（发布根 3）和发布日志、下载内容与其签名的哈希一致，发布日志也把它记录为已检查；使用 `--channel` 时，发布及其根是切版的，清单警告发布日志未经检查，记录为 `unchecked`。随后从同一文件执行 `npm install --global`，在人的 `PATH` 上放置一个 `delorun` 命令，它就是该包的启动器，并运行已安装的发布，不再重新下载任何内容。
- `install-trust`（nightly）：发布日志静默时，全新安装会发出警告并把该发布记录为未检查；日志与发布矛盾时，安装被拒绝，什么都不安装。签名后归档被改动过的发布在全新安装和更新时都被拒绝，运行时保持不变。`delorun verify` 先通过，然后指出一个被原地改动的运行时文件。
- `update-rolls-back`（nightly）：带一个 chat 的发布 0.5.0，`delorun update --yes` 更新到 0.5.1，该 chat 带着历史被列出并可以继续。到缺少 studio 索引的 0.5.2 的更新未通过健康检查（`H2-host-ready`），0.5.1 自动再次运行，该 chat 还能再继续一次。更新应用期间正在运行的回合由更新暂停自己的场景负责。
- `update-rollback`（nightly）：发布 0.5.0 带一个 chat、只在 Delorun 0.5 上运行的插件 fixture，以及 `plugins-survive` 的其他自定义。`PATH` 上没有 git 时，`delorun update --report` 在获取任何内容之前停止并说明要安装什么，而 `delorun update --check` 仍然回答。发布 0.6.1 把 chat-states 存储单元提升到 0.5.0 拒绝读取的版本：`--yes` 不确认这次更新，任何自定义文件和运行时存储中的任何文件都不变。在终端上，报告在 person 带着副本应用更新之前列出该插件和数据变化，0.6.1 下每项自定义都在。第二个 chat 在 0.6.1 下运行；`delorun recover rollback` 放回副本、把第二个 chat 移到一旁，0.5.0 带着第一个 chat、该插件以及原样的每项自定义再次运行。不带副本的同一更新可以运行，之后回滚拒绝回退数据，而 `--profile-only` 只回退 profile。它声明三次提示。
- `update-pauses-chats`（nightly）：`delorun update --yes` 从 0.5.0 更新到 0.5.1 时，一个 chat 的轮次正在执行 `bash` 调用；更新让该轮次暂停，新的 Host 接着继续，每一步的命令只运行一次，轮次只结束一次，且为 completed。到未通过健康检查的 0.5.2 的更新再次让同一个 chat 暂停，回退后 0.5.1 的 Host 接着继续。home 日志记录每一次暂停和每一次继续。
- `settings-by-asking`（pr、nightly）：对话被要求添加一个模型提供方时，通过 `delorun_settings` 工具以一次提问把它加入 `llm-pi-ai` 行，profile 的 `cordis.patch.yml` 中就有了它；被要求撤回时，对话再提问一次，切换到这次修改之前保存的版本，文件逐字节恢复原样。该提供方指向一个不会收到任何请求的回环地址。它声明两次提问。
- `agent-seat`（pr、nightly）：用户从文件添加上游的 Codex 包，其中以 `@openai/codex` 的名义打包了 Codex 程序的替身（`src/standins/codex-app-server.mjs`），并打开 `externalAgents.liveAgents`。对话中模型把一项任务交给 Codex。用户同意启动 Codex 后，席位启动替身并打开一个线程，替身请求运行一条命令。用户允许这条命令，替身收到这一决定。它的结束消息（通过主对话读取席位的对话）列出其环境变量的名称，其中没有任何密钥、令牌或 `DELORUN_` 变量。主对话收到席位的结果。它声明两次提问。
- `packs`（nightly、release）：通过 studio 的 packs 路由添加该发布提供的每个 pack；安装全部结束，每个 pack 的 bundle 已安装并启用，其补丁插入的每一行都已加载，并且在 `delorun stop` 和 `delorun start` 两次之后依然如此。安装和每次启动都不会在 home 日志中写下说明某个 pack、插件或保护未能加载的行。签名变体固定了外部 npm 包的 pack（例如 Claude Code 和 Codex 的 pack）只从 `registry.npmjs.org` 下载这些包，而本次运行的网络无法到达那里，因此它的安装必须以 `offline` 被拒绝结束，就像没有网络连接的人安装时一样。本次运行的发布带有树的闭包构建出的 pack。
- `update-from-previous`（nightly、release）：home 从上一个发布开始（在本次运行自身的渠道上是 0.5.0，使用 `--channel` 时是切版的上一个发布），添加不需要下载的 pack 并创建一个 chat；在终端上运行的 `delorun update --data-copy` 在用户同意后更新到渠道指向的发布。新发布开始运行，每个 pack 仍然加载，更新恰好在两个发布中该 pack 的签名文件不同时应用了它的变更，且没有变更在等待，chat 连同历史仍被列出，更新的 home 日志干净。使用 `--channel` 时，报告说明无法访问发布日志，而 `--yes` 不会确认这一点。它声明一次提问。
- `plugins-survive`（nightly）：从文件添加的两个插件（其中一个随后又被关闭）、被关闭的一个自带预设、主题和用户自己的预设，在一次重启及下一次重启之后都能加载，一个技能文件保持不变；再次移除的插件在重启后消失，其余保持不变。`delorun plugin` 运行时 `PATH` 最前面是一个拒绝运行的 `pnpm`，因此只有使用其发布自带的 pnpm 才能通过。
- `change-loop`（nightly）：在开启保护的情况下，Creator 对话中的模型把用户自己的插件写入工作区的 `plugins` 文件夹，并请求 `plugin_manager` 安装它，这只记录一个请求，不安装任何东西。用户在终端应用该请求，再应用它添加的文件夹内容，正在运行的 Delorun 无需重启即加载该插件。运行 `delorun changes edit-harness` 后，第二个 Creator 对话中的模型无法访问 harness 的可写副本，因为它位于受保护的 home 中；用户在该副本中给 Delorun 自己的 bundle patch 加一行，关闭一个行。用户应用它；它要等重启，重启一次后才运行。`delorun changes undo` 无需重启即撤回插件，撤回的编辑在下次重启时生效。第 4 阶段的步骤标为待定：在单独克隆中另行构建的变更、在询问用户之前由 harness 证明该变更、由 agent 对 Delorun 本身做出编辑，以及实时替换的服务器代码。
- `carry-update`（nightly）：在发布 0.5.0 下，用户设置调色板，从文件添加一个自己的插件，并在 harness 的可写副本中改写 Delorun 的 bundle patch 中的一行注释；保护关闭时，下次启动会不经审查应用它。到 0.5.1 的更新不改动该文件，三者都被带过去：新运行时的组合树包含该编辑。发布 0.5.3 改写用户所改那一行之前一行的注释，因此 `delorun update --yes` 指出冲突，说明新发布的文件会运行，用户的文件作为 `<file>.mine` 保存在旁边，并且不继续更新。0.5.1 带着调色板和插件继续运行。随后用户在终端确认该更新：0.5.3 运行它自己的文件，用户的文件作为 `<file>.mine` 保存在新运行时的可写副本中，调色板和插件仍在运行。
- `chats-move`（nightly）：studio 移入回收站的一个 chat，在 Delorun 停止时由 `delorun trash list` 列出、由 `delorun trash restore` 恢复；person 确认后，`delorun export` 把它写成一个签名文件；启动后 studio 列出它及其历史。在同一根目录中全新安装的第二个 Delorun home 在没有终端时拒绝该文件，并给出其签名者的指纹；在终端上 person 输入该指纹并确认后，该 chat 出现在那个 home 的已导入归档中。它声明三次提示。

`plugins-survive` 和 `update-rollback` 从文件添加的 fixture 包位于 `scenarios/fixtures`：`engines-plugin`，其 engines 范围只允许在本发布上运行；以及 `extra-bundle`，即用户关闭的那个 bundle。

## 模块

- `src/harness/` 存放 harness：拒绝使用真实 home 的一次性根目录（`roots.ts`）、运行在其中重新运行自身的仅限回环网络命名空间（`isolation.ts`）、带计时输出行的子进程（`processes.ts`）和机器信息（`machine.ts`）。
- `src/fixtures/` 存放安装 fixture（测试前置数据）：由源码树构建的基础运行时闭包及由它派生的发布闭包，其中一个没有 studio 的索引，另一个改写了 Delorun 的 bundle patch 中的一行注释（`closure.ts`）、一次运行的本地签名渠道、替代发布日志和启动器，或者通过 `--channel` 给出、连同自己的启动器和快照一起提供服务的渠道文件夹（`channel.ts`），其一次性根按发布根 3 的形状制作：版本 3，只由它自己的根密钥签名，ECDSA P-256 日志条目密钥列在第一位，已安装的 home 及在其中运行的命令，它们的 `PATH` 以根目录的 `bin` 文件夹开头，供场景放置替身可执行文件，其 studio 行只含普通值，因为重写 profile 的命令会把 `!!js` 表达式写回成文本（`home.ts`），引入的 npm 包及其记录（`registry-packages.ts`），为场景打包以供添加的 fixture 包（`packages.ts`），以及用户对 profile 的自定义，连同检查它们已加载、其文件未变的函数（`customise.ts`）。
- `src/standins/` 存放替身：`model.ts`，一个在回环地址上按脚本作答的模型。它使用 DeepSeek Messages 协议和 OpenAI Chat Completions 协议，后者以带工具调用增量的流或一次完整回答作答；它还提供 `openai-compatible` 提供方以及引导流程查找本地服务器时请求的模型列表。除非给定一个密钥，它不要求密钥；它绑定给定的端口（例如命名空间内的 11434），并记录每个请求的协议、路径、模型、工具、工具结果以及是否带有密钥头，但从不记录密钥的值。`request-details.ts` 在两种协议上读取每个请求提供的工具及其工具结果的文本；`phone.ts`，一个带 P-256 设备密钥的替身手机，以 `tailscaled` 转发的 `Host` 发送手机浏览器的 reach 请求；`tailscale.ts`，一个放在根目录 `bin` 文件夹中的替身 `tailscale` 可执行文件，以一个开启 HTTPS 的 `ts.net` 名称登录，把 serve 配置保存在旁边的文件中，只回答 `@delorun/reach` 发出的调用（`version`、`status --json`、`serve status --json`、`serve --bg` 和 `serve … off`），其他调用一律失败并被记录；以及 `registry.ts`，一个在回环地址上提供引入的包的 npm 注册表，它记录每个请求，对其他任何请求都回答 404。`codex-app-server.mjs` 是席位所运行的 Codex 程序的替身：它以 Codex 0.153.4 发送的格式回答打开线程的请求，每轮请求运行一条命令但并不运行，并报告它收到的决定及其环境变量的名称，从不报告其值。`src/fixtures/codex-pack.ts` 用它重新打包该版本自带的 Codex 包。
- `src/studio-client.ts` 驱动 studio 的 Web API：用启动链接登录、打开 chat 并记录一次回合。`src/studio.ts` 是场景所用的 studio：创建 chat、发送消息、列出并读回，以及列出 Host 的插件行及其所处阶段。
- `src/run.ts` 是命令本身；`src/options.ts` 是它的命令行，`src/cut-guard.ts` 是 `--channel` 拒绝的内容，`src/replays.ts` 是录制会话回放组，`src/scenario.ts` 是场景格式，`src/report.ts` 是报告，`src/pending.ts` 是 pending 标记，`src/live-calls.ts` 是场景调用本次运行的 studio 和信任句柄时经过的包装，它检查场景仍在运行，并把每个参数原样传下去，`src/trust.ts` 规定场景可以对发布日志和渠道做哪些改动，`src/packs.ts` 是各 pack 场景共用的 packs 路由、安装以及加载和 home 日志检查，`src/held-turns.ts` 是场景在重启或更新期间保持运行的 `bash` 调用及其读回的内容，`src/interrupt.ts` 规定 SIGINT 和 SIGTERM 如何停止一次运行。
- `src/faults/` 存放植入故障的运行器：其命令行（`command.ts`）、一轮的流程（`runner.ts`）、它在故障 worktree 中运行的步骤（`steps.ts`），以及结果行及其计数（`results.ts`）。
- `src/person/` 存放 person（`person.ts`）以及其询问到达的渠道：
  - `events.ts`：studio 的 `$events` 流，承载审批服务的请求和模型的提问；
  - `cards.ts`：studio 轮询的卡片：设备的配对请求或解锁请求，以及等待同意的 MCP 服务器启动。场景结束时 person 会再读一次，但在这最后一次读取之后创建的卡片不会被看到，而且卡片没有可用于核对计数的日志。设备的代码可以以 promise 的形式给出，卡片会等待它，因为场景只能从设备的请求中得知代码；卡片路由以 studio 自己的 `Origin` 发送，与它的页面一致；
  - `person.confirm`：场景发往 studio 路由的确认。没有任何机制阻止场景绕过它直接发送确认，因此由评审者检查每个确认都经过它；
  - `terminal.ts`：伪终端上的 CLI 问题。
  `watch.ts` 让 person 登录到运行中的 studio。`sessions.ts` 用会话日志核对计数，不计场景开始前 home 已有的记录。`seams.ts` 按规则找出源码树中每个询问 person 的位置，若其表格漏列一处，其规格即失败。
- `tests/` 存放 harness、替身模型和注册表、引入的包、studio 客户端、trust 句柄、命令、person 以及植入故障运行器的规格；后者用替身步骤在一个小仓库上运行。

每个模块按路径导入，例如 `@delorun/shake/harness/roots`。本包依赖 `@delorun/release` 提供的闭包和签名工具，因此发布版运行时闭包所包含的 `@delorun/cli` 永远不依赖本包。

## 引入的第三方包

`fixtures/registry/` 存放未经修改的第三方 npm 包，供场景从替身 npm 注册表安装插件时使用。每个包都是 npm 注册表提供的原样 tarball（逐字节相同），旁边是它自带的许可证文件。这些包合起来就是每个包完整的生产依赖闭包，因此从替身安装时不需要其他任何东西。`src/fixtures/registry-packages.ts` 记录每个包的来源、发布时间和完整性校验值。`tests/registry-packages.spec.ts` 据此重新校验 tarball，并检查发布版运行时闭包不会到达本包，且任何引入的包都不在发布版的分发包清单中（第三方声明正是据此生成），因此它们都不会随发布版分发。

| 包 | 许可证 | 来源 | 闭包 |
|---|---|---|---|
| `deep-view@0.1.2` | Apache-2.0（`deep-view-0.1.2.LICENSE`；该包没有 NOTICE 文件） | [npm](https://www.npmjs.com/package/deep-view/v/0.1.2)，发布于 2026-11-05T06:16:48.223Z，完整性校验值 `sha512-hOOWWAcdqtQ0M1/+Dg7vfE+qDhqaTcrao+3jwsWQskCJjVSl8NN7stfvPLP9pnNK5nrW3fLTxWTNMdK1hiFdcQ==` | 1 个包：没有依赖，也没有安装脚本。它的 peer 依赖是 Host 提供的包，profile 从不安装它们。 |

`deep-view` 是一个 DeepSeek Harness 0.2.2 插件，带有一个供模型调用的工具（`show_view`），以及一个在 studio 中显示该工具卡片的客户端部分。
