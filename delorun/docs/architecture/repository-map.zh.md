---
description: "Delorun 仓库的参考地图：每个顶层目录、上游的每个包分组与 Delorun 的每个应用、Delorun 包的各个分组，以及构建、测试和检查整棵树的命令。"
---

# 仓库地图

[English](repository-map.md) | 中文

> 英文页面是当前版本；本页可能落后于它。

本页列出代码所在的位置，以及每条命令的用途。根目录的 [AGENTS.md](../../../AGENTS.md) 包含在这棵树中工作的规则。`package.json` 与 `scripts/run-gates.ts` 掌管完整的脚本与检查清单。

## 仓库布局

```
vendor/      Vendored Cordis (vendor/README.md)
packages/    @deepseek-ai/dsh-<pkg> workspaces at packages/<group>/<pkg>/
  core/                 agent/session API
  api/                  remote BFF
  typert/               type graphs
  llm/                  model providers
  shell/                command execution
  subprocess/           child-process management
  ssh/                  SSH execution providers
  terminal/             persistent terminals
  ptc-runtime/          PTC execution
  sandbox/              process confinement
  deliverables/         turn deliverables
  fs/                   filesystem access
  lsp/                  language servers
  skill/                skill loading
  web/                  search/fetch tools
  computer-use/         computer interaction
  browser-use/          browser interaction
  compaction/           context compaction
  context/              request context
  subagent/             delegated agents
  team/                 shared task coordination
  jobs/                 background jobs
  bundle/               profile bundles
  workflow/             workflow execution
  todo/                 todo_write tool
  plan/                 logged planning
  goal/                 session goals
  schedule/             scheduled follow-ups
  preset/               agent composition
  guard/                loop/tool guards
  extensions/           runtime self-modification
  session/              durable sessions
  session-query/        browsing/search/export
  attachment/           binary attachments
  spill/                output spill
  storage/              non-session storage
  workspace/            workspace entities
  feedback/             human feedback
  identity/             anonymous identity
  settings/             user settings
  credentials/          credentials/authorization
  acp/                  automation-only ACP
  interaction/          human interaction
  boot/                 application boot
  sdk/                  JSON-RPC SDK
  host/                 GUI host
  client/               GUI client
  mcp/                  external tools
  experimental/         evaluated capabilities without a product-support commitment
  test-support/         test infrastructure
  util/                 zero-dependency utilities
  document/             Office rendering and Office tools
  telemetry/            OTel reporting channels
apps/        upstream's product assemblies (cli, desktop, desktop-host, web, plugin-market-generator)
python/      Python SDK/runtime (python/README.md)
native/      @deepseek-ai/node-addon-system source (native/README.md)
benchmarks/  performance gates
.agents/     Agent workflows/notes
docs/        Documentation (docs/AGENTS.md)
scripts/     gates and generators
website/     upstream's VitePress documentation projection, unmodified
delorun/        Delorun-owned code and documentation
  apps/cli              `delorun` command
  apps/release          closures, signing, release log
  apps/release-channel  production release channel on Cloudflare
  apps/install, apps/npm-launcher  installers
  apps/docs             Fumadocs documentation website
  apps/website          delorun.com product website
  apps/relay            self-hostable passthrough relay
  apps/runtime-closure  root package of the release's runtime closures
  apps/benchmarks       wait-time benchmarks
  apps/shake            shake test: scenarios against a real install; the install harness
  apps/tools            check runner, gates, fork tooling
  packages/             @delorun/* plugins and libraries (see Delorun packages)
  packages/site-design  design the two websites import by path
  docs/                 Delorun's docs (docs/AGENTS.md)
  changelog/            changelog fragments
  upstream-patches.json divergence ledger
```

新增的 Delorun 应用或包在此处添加自己的一行。

## Delorun 的包

- `contract-*` 存放已冻结的跨包类型（[契约](../contracts/README.zh.md)）；对它们的修改交给维护者。`bundle-*` 是可选组合包，在用户开启之前保持关闭，`bundle-local`、`bundle-studio` 与 `bundle-headless` 这三个 profile 层除外。`plugin-*` 是位于上游 slot 上的 studio 插件与 Host 插件；`plugin-packs` 与 `install-queue` 安装默认安装之外的插件。
- 只有 `external-agents` 启动 Claude Code 或 Codex，并通过 `agent-claude-code` 与 `agent-codex` 驱动完成（`gates:external-agent-spawns`）。
- `home-auth`（登录、通行期、通行密钥、设备批准）、`home`、`home-process`、`supervisor`、`reach` 与 `update` 是信任边界包：对其中任何一个的修改都带有一项拒绝测试（[规则](../../../AGENTS.md#rules-no-check-can-enforce)）。
- `preview-flags` 管控未完成的 studio 功能：包在 `delorun.previewFlags` 中列出自己的预览开关，并导出 `PREVIEW_FLAGS`（`gates:preview-flags`）。

包分组：[packages/README.md](../../../packages/README.zh.md)。[实验性状态](../../../packages/experimental/README.zh.md#status)与可选交付无关；非实验性的包需要有产品用途，或有明确的[分类](../../../scripts/product-package-policy.ts)。

## 命令

```sh
pnpm install            # pnpm workspaces, node >=24.9
pnpm run clean           # remove build outputs and safe residue from deleted packages
pnpm run test           # unit tests
pnpm run test:coverage  # CI coverage gate: per-file 100% on packages/*/*/src
pnpm run test:e2e       # real-API tests; self-skip without DEEPSEEK_API_KEY
pnpm run test:expected  # owner-local process expectations
pnpm run test:snapshot  # keyless recorded-session replay through shipped profiles; filter: -t <name>
pnpm run test:snapshot:record  # re-record expected outputs (needs key)
pnpm run typecheck
pnpm run lint
pnpm run duplication    # cross-file TypeScript clone detection
pnpm run build          # build:artifacts + build:check, concurrently
pnpm run build:artifacts # artifacts: tsc emits lib/types, tsdown bundles runtime, Web
pnpm run build:check    # typecheck aggregate tests/scripts against current build:artifacts output
pnpm run hygiene        # publint + workspace/package/dependency checks + NodeNext consumer check
pnpm run check:windows-wine  # ONLY when diagnosing a known Windows failure (needs wine); no workflow in this repository runs it
pnpm run doc-sync       # documentation gates (scripts/run-gates.ts)
pnpm run test:docs      # quick documentation checks (no build; doc-quick aggregate)
pnpm run website:build  # VitePress build (doubles as dead-link check)
pnpm dsh --profile headless "task"  # run one task from source (needs DEEPSEEK_API_KEY)
pnpm run demo:ptc -- "task"  # headless PTC mode run (needs key)
pnpm run dev:web | dev:desktop  # build:artifacts, then launch; Web also rebuilds client bundles on edits. start:web | start:desktop skip the build
make web|dev-web|desktop|dev-desktop|build  # the same commands; ARGS='--no-open' forwards options
pnpm check               # Delorun's checks of what changed (agent tier); check:merge adds the merge tier, check:full runs everything
```
