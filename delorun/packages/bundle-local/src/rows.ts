/**
 * The rows `@delorun/bundle-local` writes, and why each differs from upstream's web profile. The module has no runtime
 * import, so tooling reads it from source without a build.
 *
 * @module @delorun/bundle-local/rows
 */

/** One row of the composition that `@delorun/bundle-local` changes or adds, with the reason the change exists. */
export interface LocalRow {
  /** The row's entry id. */
  readonly id: string
  /** `changed` for an upstream row whose fields the bundle sets, `added` for a row the bundle inserts. */
  readonly kind: 'changed' | 'added'
  /** Why the row differs from upstream's web profile, in one sentence. */
  readonly reason: string
}

/** Every row in which a Delorun CLI profile's composition differs from upstream's web profile. */
export const LOCAL_ROWS: readonly LocalRow[] = [
  {
    id: 'plugin-manager',
    kind: 'changed',
    reason: 'Plugin management protects Delorun\'s consent and guard rows, the start gate of live external agents, the plugin changes held for review, the update gate, the update check, the trust bill, the plugin install check and the sandbox rows (`protectedPlugins`), so the `plugin_manager` tool, which full access runs without a prompt, can neither disable them, change their settings, nor deselect or remove this bundle; upstream protects only its management components. It asks the npmmirror registry only when the install check\'s `npmMirror` setting is on (`fallbackRegistries` reads `DELORUN_NPM_MIRROR`, which `delorun` sets at each start), where upstream asks it by default.',
  },
  {
    id: 'session-log-deepseek',
    kind: 'changed',
    reason: 'DeepSeek\'s session-log upload is off until the person turns it on, as contract C11 requires; upstream turns it on.',
  },
  {
    id: 'deepseek-account',
    kind: 'changed',
    reason: 'DeepSeek\'s account and Platform sign-in is removed from Delorun\'s CLI profiles, because the first release has no DeepSeek account service; upstream mounts it.',
  },
  {
    id: 'session-telemetry-otel',
    kind: 'changed',
    reason: 'Feedback is not sent to DeepSeek\'s collector: the feedback exporter is disabled, because Delorun\'s feedback has no DeepSeek destination.',
  },
  {
    id: 'sandbox',
    kind: 'changed',
    reason: 'The sandbox row carries C1\'s home protection: `protectedHome` is the Delorun home, with C1\'s read exemptions, so a confined command cannot read the consent stores under its `secrets/` directory, and the read and search tools of every row, the agent presets\' included, refuse the same paths; upstream mounts the row with no protected home.',
  },
  {
    id: 'command-feedback',
    kind: 'changed',
    reason: 'The /feedback command is hidden, because it sends through the disabled feedback exporter and Delorun has no feedback destination yet.',
  },
  {
    id: 'product-analytics',
    kind: 'changed',
    reason: 'The desktop app\'s analytics is off until the person turns it on, as contract C11 requires; upstream turns it on.',
  },
  {
    id: 'ui-settings-account',
    kind: 'changed',
    reason: 'The DeepSeek account menu, sign-in dialog and account section are hidden, because the first release has no DeepSeek account service.',
  },
  {
    id: 'ui-account-notifications',
    kind: 'changed',
    reason: 'The account notifications are hidden, because they poll DeepSeek\'s servers for cards shown beside the account menu and the first release has no DeepSeek account service.',
  },
  {
    id: 'workspace-controller',
    kind: 'changed',
    reason: 'The studio\'s first-use workspace folder is the one `delorun start` resolves, `<documents>/Delorun/default-workspace` or `<home>/Delorun/default-workspace` where the platform reports no documents folder, so the studio has a default workspace on every platform; upstream\'s row sets none, and its own lookup gives up where the platform reports no documents folder.',
  },
  {
    id: 'connection',
    kind: 'changed',
    reason: 'The C16 switch `one_time_launch_tokens` on: a studio sign-in link works once, within 60 seconds, and a refused request tells the person to run `delorun open`; upstream keeps one reusable launch token for the life of the Host.',
  },
  {
    id: 'ui-settings-models',
    kind: 'changed',
    reason: 'Upstream\'s preview notice is replaced by Delorun\'s own notice (welcomeNotice off), and the other onboarding settings keep upstream\'s values.',
  },
  {
    id: 'ui-message-feedback',
    kind: 'changed',
    reason: 'The message feedback surface (Like, Dislike and the dialog) is hidden, for the same reason as command-feedback.',
  },
  {
    id: 'delorun-privacy',
    kind: 'added',
    reason: 'The browser half of this bundle: the Privacy and About sections and the release check\'s switch in Settings, the Delorun sidebar brand, and Delorun\'s own preview notice.',
  },
  {
    id: 'delorun-instruction-consent',
    kind: 'added',
    reason: 'The C16 switches `instruction_layer_consent` and `approved_plugin_write_consent` on: a model-authored write to a skill, a preset or an `AGENTS.md` asks, with the effect and the diff, before it commits, and the agent\'s first write in a chat to the folder of a plugin the person approved under Changes asks, naming the plugin, with the diff; the plugin\'s own defaults, off, are the parity values.',
  },
  {
    id: 'delorun-mcp-consent',
    kind: 'added',
    reason: 'The C16 switch `mcp_add_consent` on: a stdio MCP server command starts only once the acceptance store holds an acceptance for it; the plugin\'s own default, off, is the parity value.',
  },
  {
    id: 'delorun-permission-defaults',
    kind: 'added',
    reason: 'The C16 switch `permission_defaults` on: a new workspace starts on the safer preset, and full access needs one consent per workspace, whose `sandboxModeGuard` is the one provider of that seam; the plugin\'s own default, off, is the parity value.',
  },
  {
    id: 'delorun-schedule-consent',
    kind: 'added',
    reason: 'The C16 switch `scheduled_task_consent` on: an approved schedule_create or schedule_edit names the recurrence and its target, and a due delivery is refused when the target chat left the preset the approval named; the plugin\'s own default, off, is the parity value.',
  },
  {
    id: 'delorun-fetch-guard',
    kind: 'added',
    reason: 'The C16 switch `fetch_guard` on: `web_fetch` refuses loopback, link-local, private-network and unique-local destinations with a typed reason; the plugin\'s own default, off, is the parity value.',
  },
  {
    id: 'delorun-tool-failure-guard',
    kind: 'added',
    reason: 'The C16 switch `tool_failure_guard` on: after 3 failed tool calls in a row the model reads one reminder, and a turn with 6 failed calls in a row, or 8 of its last 12, stops before its next model request with one notice in the chat; the plugin\'s own default, off, is the parity value.',
  },
  {
    id: 'delorun-plugin-authoring',
    kind: 'added',
    reason: 'The delorun-plugin-authoring skill: it teaches the agent to scaffold a plugin in the chat\'s workspace with `delorun plugin new`, and that turning the plugin on is the person\'s step at the computer; upstream has no such skill.',
  },
  {
    id: 'delorun-report-problem',
    kind: 'added',
    reason: 'The delorun-report-problem skill, behind "Help me report this": it teaches the agent to ask what went wrong, read the version and recent logs through the CLI and draft a GitHub issue in the bug form\'s sections, and that the person reviews and sends it; upstream has no such skill.',
  },
  {
    id: 'delorun-delegation-consent',
    kind: 'added',
    reason: 'The C16 switch `external_agent_consent` on: an external agent such as Claude Code or Codex starts only after the person approves it at the home\'s computer or allowed it for the workspace, a read-only chat never starts one, each run stops after its time limit, and the model cannot install or enable one through `plugin_manager`; the person turns it off in Settings, External agents, which setup\'s prompts answer does not change, and the plugin\'s own default, off, is the parity value.',
  },
  {
    id: 'delorun-external-agents',
    kind: 'added',
    reason: 'The start gate of live external agents, the only path that starts Claude Code or Codex for a seat or a limits check, with the C16 switch `external_agent_limit_refusal` on: a reached plan limit with a reset time in the future refuses a start with a fixed sentence to the model; upstream has no gate, and the plugin\'s own default, off, is the parity value.',
  },
  {
    id: 'delorun-agent-claude-code',
    kind: 'added',
    reason: 'The Claude Code driver of the live external-agent start gate: it registers with the gate only while upstream\'s `claude-code` provider is registered, which needs the Claude Code pack the person adds; upstream has no live agents, and a disabled row is the parity value.',
  },
  {
    id: 'delorun-agent-codex',
    kind: 'added',
    reason: 'The Codex driver of the live external-agent start gate: it registers with the gate only while upstream\'s `codex` provider is registered, which needs the Codex pack the person adds; upstream has no live agents, and a disabled row is the parity value.',
  },
  {
    id: 'delorun-agent-seats',
    kind: 'added',
    reason: 'The C16 switch `live_agents` on, with live external agents behind the `externalAgents.liveAgents` preview flag, off unless a profile row sets it: with it on, the lead\'s model gets a hand-off tool per agent, and the agent\'s chat, approvals and lists appear; with it off the row adds no tool and no UI. Upstream has no live agents.',
  },
  {
    id: 'delorun-multiview',
    kind: 'added',
    reason: 'Multiview: agents pinned from the agents list, or pinned and opened when a hand-off starts, show beside the main chat in a layout the person arranges; it does nothing until an agent is pinned or handed work, and its settings choose auto-open, the pane limit, the pane composer and reopening on return. Upstream has no such view.',
  },
  {
    id: 'delorun-plugin-changes',
    kind: 'added',
    reason: 'The C16 switch `plugin_changes_pending` on: an agent\'s `plugin_manager` install or removal does not run, it is recorded in the profile\'s change log as a pending change for the person\'s review, and the model reads that nothing was installed; the plugin\'s own default, off, is the parity value.',
  },
  {
    id: 'delorun-plugin-update',
    kind: 'added',
    reason: 'The studio\'s update: Check now, Update now with the update report, Go back after an update, and Stop Delorun, as Host routes that hand each step to the home process, which verifies, installs, switches and rolls back; upstream has no such routes.',
  },
  {
    id: 'delorun-packs',
    kind: 'added',
    reason: 'Plugin packs: plugins outside the default install download from the release channel, verify against the release\'s signed packs file and load through the plugin manager, from one Host install queue that survives a reload; the `packs` remote lists and changes that queue.',
  },
  {
    id: 'delorun-workspace-rename',
    kind: 'added',
    reason: 'The C16 switch `rename_workspace_tool` on: the agent has a `rename_workspace` tool that renames a workspace through the workspace registry, the way the studio\'s rename does, after the person allows it; the plugin\'s own default, off, is the parity value.',
  },
  {
    id: 'delorun-prompt-wording',
    kind: 'added',
    reason: 'The C16 switch `model_prompt` on: the system prompt\'s checkout and studio paragraphs say Delorun, and the workflow and terminal paragraphs and the checkout text follow Delorun\'s rules (a tool\'s paragraph only while the step offers the tool; the checkout text only in a real checkout); the plugin\'s own default, off, is the parity value.',
  },
  {
    id: 'delorun-update-gate',
    kind: 'added',
    reason: 'The C16 switch `update_turn_refusal` on: while `delorun update` or a stop waits for running chats, the first step of every new turn is refused with `UPDATE_PENDING`, so the wait ends once the running turns end; and the first step of every turn waits until `delorun` has checked the booted Host\'s rows and services (`holdUntilChecked`). The plugin\'s own default, off, is the parity value.',
  },
  {
    id: 'delorun-update-check',
    kind: 'added',
    reason: 'The C16 switch `update_check` on: at start and once a day while the Host runs, the channel\'s newest release is fetched and verified as an update verifies it, and the studio shows a notice when it is newer; upstream makes no such request, and the plugin\'s own default, off, is the parity value.',
  },
  {
    id: 'delorun-trust',
    kind: 'added',
    reason: 'The trust bill of contract C15: the studio\'s sidebar shows a badge of what this Delorun runs and how much of it was checked, with a panel that names the signed release, the release log, the plugins and the person\'s changes and runs the `verify` stage on request at the home\'s own computer; upstream has no such surface, and the plugin\'s own default, off, is the parity value.',
  },
  {
    id: 'delorun-profile-versions',
    kind: 'added',
    reason: 'Setup versions in Settings: the profile history\'s versions are listed and compared for any signed-in studio, and saving the setup or switching to a version is answered only on the loopback listener, at the home\'s computer; upstream has no such page.',
  },
  {
    id: 'delorun-settings',
    kind: 'added',
    reason: 'Settings by asking: the `delorun_settings` tool and the `delorun-settings` skill let a chat change a row\'s settings, such as adding a model provider, with one question to the person, after saving the setup as a version; upstream\'s configuration editor validates, writes and loads the change, and the tool sends nothing anywhere.',
  },
  {
    id: 'delorun-requirements',
    kind: 'added',
    reason: 'Needs setup in Plugins: one read-only route tells the studio which rows of an optional bundle need a program, a setting or a platform they lack, from the bundle\'s own declaration; it changes nothing and upstream has no such state.',
  },
  {
    id: 'delorun-report',
    kind: 'added',
    reason: 'Report a problem: one read-only route gives the studio the versions, the system and a redacted excerpt of recent errors, and the address of the issue form, so the person can review a pre-filled GitHub issue and send it themselves; the row makes no request, and upstream has no such page.',
  },
  {
    id: 'delorun-run-settings',
    kind: 'added',
    reason: 'How Delorun runs in Settings: how much Delorun asks, running in the background, the studio\'s port and phone access are read for any signed-in studio and changed through the same writes `delorun setup` makes; turning questions off or the background on needs a device\'s Face ID or PIN, and dangerous mode, the port and phone access are answered only on the loopback listener, at the home\'s computer; upstream has no such page.',
  },
  {
    id: 'delorun-plugin-install-check',
    kind: 'added',
    reason: 'The plugin install check provides upstream\'s `pluginAudit` hook: every package an installation brings is checked for integrity, known advisories, very new versions and lookalike names, a known critical advisory needs the person\'s acceptance, and each installed plugin\'s files are recorded and compared at every start; upstream audits nothing.',
  },
  {
    id: 'delorun-trash',
    kind: 'added',
    reason: 'Contract C8\'s trash: deleting a chat or a workspace in the studio moves it to the trash, the Trash section in Settings restores it or deletes it forever, and each start deletes what is older than 30 days; upstream has no chat delete and its workspace Delete keeps every chat.',
  },
  {
    id: 'delorun-home-auth',
    kind: 'added',
    reason: 'The home\'s sign-in for remote access: it provides upstream\'s authenticator, keeping upstream\'s admission on the loopback listener, and serves the device routes and the reach sign-in (C4, C5).',
  },
  {
    id: 'delorun-reach',
    kind: 'added',
    reason: 'The C16 switch `reach` on: the reach service mounts, with every option off until the person turns it on (C7).',
  },
]
