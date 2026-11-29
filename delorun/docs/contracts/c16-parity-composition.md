---
description: "Contract C16: the switch registry that setup's prompts answer reads; the parity composition's promise, its overlay and its checks are retired."
---

# Contract C16: parity composition

English | [中文](c16-parity-composition.zh.md)

<a id="summary"></a>
## Summary

C16 promised that Delorun, with its model-visible additions switched off, replays upstream's recorded scenarios unchanged. Two checks held the promise: the parity replay and `parity-switches`. Both are retired, with the overlay and the staged scenarios they read, and the promise is retired with them. The 1.0 charter keeps stock plugins working through one compatibility layer instead ([`PLAN.md`](../../../PLAN.md) section 4). Upstream's own recorded-session replay, `tests:snapshots`, still runs, Delorun's recorded switch-on scenarios under `snapshots/` included.

<a id="status"></a>
## Status

Retired, except the switch registry. `PARITY_SWITCHES` in [`@delorun/contract-parity-composition`](../../packages/contract-parity-composition/README.md) remains the source of setup's prompt values: `promptRows` in `@delorun/setup-apply` takes each switch's parity value for the "Ask less" answer. The registry stays until stage 4 replaces presets and consents ([`PLAN.md`](../../../PLAN.md) section 3.6).

<a id="switch-registry"></a>
## Switch registry

Each entry names the switch `id`, what registers it, its `defaultValue` in Delorun's composition, its `parityValue` (upstream's behaviour), whether it reaches the model, and, for a built switch, its Config field and the source files it switches. `composition.integration.spec.ts` in `@delorun/bundle-local` holds each built switch's `defaultValue` to Delorun's default composition and lists the switches no default row reaches as known failures; nothing holds a Config schema default to its `parityValue`. A change to a switch's default or parity value changes setup's answers, so it is reviewed as a setup change; removing an entry or reusing an id increments `PARITY_REGISTRY_VERSION`.

<a id="changed-defaults"></a>
## Changed defaults

Delorun changes these upstream defaults on purpose.

| Default | Delorun | Upstream |
| --- | --- | --- |
| Agent preset selected in studio onboarding (`agent-preset-registry.config.default`) | `ptc` in the registry; no shipped row sets it, so the CLI profile keeps `standard` | `standard` |
| Per-workspace permission preset (`permission_defaults`) | A new workspace starts on `workspace-write`; `danger-full-access` for a workspace needs one consent for that workspace; each workspace's sandboxed commands and `web_fetch` reach the network its setting allows, `open` by default | `workspace-write` with `ask` approvals, and no consent for full access |
| Desktop analytics (`product-analytics.config.enabled`) | `false` | `false` |
| DeepSeek session-log upload (`session-log-deepseek.config.enabled`) | `false` in every profile that mounts `@delorun/bundle-local` | `true`; upstream's bare `dsh` launcher on the `web` profile, which Delorun also ships, still uploads |

<a id="security"></a>
## Security

Requirements:

- The composition a person runs mounts the consent plugins on: `@delorun/bundle-local`, the one Delorun layer a CLI profile adds, inserts the rows `delorun-instruction-consent`, `delorun-mcp-consent`, `delorun-permission-defaults`, `delorun-schedule-consent`, `delorun-fetch-guard`, `delorun-plugin-changes`, `delorun-workspace-rename` and `delorun-update-gate` with their switches on. `container_denial_marker` is a field of upstream's `sandbox-policy` row, which no shipped layer sets, so it runs its Config default, off.
- The shipped sandbox row protects the Delorun home: `@delorun/bundle-local` sets its `protectedHome` to the harness home, which is the Delorun home for every runtime process, with C1's read exemptions, so a confined command cannot read the consent stores under `<home>/secrets`; `delorun start` adds that profile's channel sockets as `deniedSockets`.
- `plugin_manager_read_exemption` exempts only the five read actions. Every write action still requires the `danger-full-access` escalation.
- A container denial is never answered with escalation guidance, and a policy denial from `bwrap` is never labelled `environment`.
- A model-authored write to an instruction-layer file, a scheduled task delivering into a full-access workspace and an added MCP server each wait for their consent before any effect.

Denial tests:

| Test name | Behaviour proven |
| --- | --- |
| `fetch guard refuses loopback, link-local and private targets` | `web_fetch` to `127.0.0.1`, `169.254.169.254` and `fe80::1` is refused in the default composition with a typed reason that the model reads. |
| `scheduled task delivery into a full-access workspace is refused without consent` | Delivery is refused with a typed reason, the task shows as paused, and no turn runs. |
| `instruction-layer write without approval changes nothing` | A model-authored write to a skill, a preset or an `AGENTS.md` leaves the file unchanged until the approval naming the effect and the diff is granted. |
| `MCP server add without consent starts no command` | The command named in the consent is not started before the consent is granted. |
| `plugin_manager write actions keep the escalation under the read exemption` | `set_plugin`, `set_bundle`, `install_bundle`, `remove_bundle`, `set_version_exemption`, `undo` and `restore` each require the `danger-full-access` escalation. |
| `plugin_manager history records no version` | `history` lists versions on the exempt path and records none. |
| `plugin_manager read_config withholds values of a non-native Config` | `read_config` returns no value of a Config that is not a native schema. |
| `container denial carries no escalation guidance` | A denial inside a container returns the environment marker and no escalation guidance in every permission mode of the default composition. |
| `bwrap policy denial is never labelled environment` | A `Read-only file system` denial from `bwrap` is not labelled `environment`. |
| `update gate refuses a new turn while held` | With a source attached to the `delorunTurnGate` service held, a new turn in the default composition ends with `UPDATE_PENDING` before any model request, and a turn that was already running takes its next step. |
| `confined command cannot read the home's secrets` | Under the sandbox row the default composition ships, a workspace command cannot read a canary under `<home>/secrets`, while the same command unconfined reads it and a file under a read exemption stays readable. |

The parity checks' denial tests are retired with the checks: `parity-switches refuses an unregistered model-visible contribution`, `parity replay refuses a model-visible switch left on`, `parity replay refuses record and refresh modes` and `parity overlay is not selected by a person's configuration`.
