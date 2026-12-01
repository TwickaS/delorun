---
description: "Reference map of the Delorun repository: every top-level folder, every upstream package group and Delorun app, the groups of Delorun packages, and the commands that build, test and check the tree."
---

# Repository map

English | [中文](repository-map.zh.md)

This page lists where code lives and which command does what. The root [AGENTS.md](../../../AGENTS.md) holds the rules for working in the tree. `package.json` and `scripts/run-gates.ts` own the full script and check lists.

## Repository layout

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

A new Delorun app or package adds its row here.

## Delorun packages

- `contract-*` hold the frozen cross-package types ([contracts](../contracts/README.md)); a change goes to a maintainer. `bundle-*` are optional bundles, off until a person turns them on, except the `bundle-local`, `bundle-studio` and `bundle-headless` profile layers. `plugin-*` are studio and Host plugins on upstream's slots; `plugin-packs` and `install-queue` install the plugins outside the default install.
- `external-agents` alone starts Claude Code or Codex, through the `agent-claude-code` and `agent-codex` drivers (`gates:external-agent-spawns`).
- `home-auth` (sign-in, the pass, passkeys, device approval), `home`, `home-process`, `supervisor`, `reach` and `update` are trust-boundary packages: a change to one carries a denial test ([rules](../../../AGENTS.md#rules-no-check-can-enforce)).
- `preview-flags` gates unfinished studio features: a package lists its flags in `delorun.previewFlags` and exports `PREVIEW_FLAGS` (`gates:preview-flags`).

Package groups: [packages/README.md](../../../packages/README.md). [Experimental status](../../../packages/experimental/README.md#status) is independent of optional delivery; nonexperimental packages need product use or an explicit [classification](../../../scripts/product-package-policy.ts).

## Commands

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
