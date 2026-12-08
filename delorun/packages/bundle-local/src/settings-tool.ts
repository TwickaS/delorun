/**
 * The `delorun_settings` tool and the `delorun-settings` skill: the route by which a chat changes this profile's own
 * settings when the person asks in plain words, such as adding a model provider to the `llm-pi-ai` row.
 *
 * A change is the person's decision, so the tool asks them once, through the approval service, as a `lasting` ask that
 * full access's `never` policy does not answer for them. The schema checks the change before anyone is asked. Before
 * anything is written the current setup is saved as a version of the profile history, the one Settings → Setup versions shows,
 * so the way back exists. The change itself goes through upstream's configuration editor, which validates the row's new
 * config, writes the profile's `cordis.patch.yml`, reloads the row and puts the file back when the row does not load.
 * `go_back` switches to a saved version after asking once.
 *
 * The tool reads no secret: values of fields a plugin marks secret are left out of what the model reads and of what the
 * ask shows, and a change to a field that holds or would hold such a value is refused, because the model cannot see it
 * to keep it. A row plugin management protects is refused as `configure` refuses it.
 *
 * @module @delorun/bundle-local/settings-tool
 */
import { readFileSync } from 'node:fs'
import { isAbsolute, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { createConfigProjector, isNativeConfigSchema, LOADER_EXPRESSION_SCHEMA } from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-config-editor'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-plugin-manager'
import { redactSecrets } from '@deepseek-ai/dsh-settings/redact'
import { BUNDLED_SKILL_RANK, type SkillCandidate, type SkillProvider } from '@deepseek-ai/dsh-skill'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { parseSkill } from '@delorun/skill-report-problem'
import { ProfileVersions, versionsWhere } from './profile-versions.ts'

/** The plugin's name in the loader's diagnostics. */
export const name = 'delorun-settings'

/** The tool's name, as the model calls it. */
export const SETTINGS_TOOL = 'delorun_settings'

/** The skill's name, as the agent loads it. */
export const SETTINGS_SKILL = 'delorun-settings'

/** The code of a change the person declined when asked; the tool-failure guard does not count it. */
export const SETTINGS_DECLINED = 'APPROVAL_REJECTED'

/** The code of an ask withdrawn before the person answered. */
export const SETTINGS_CANCELLED = 'APPROVAL_CANCELLED'

/** The code of a change no one could be asked about. */
export const SETTINGS_UNASKABLE = 'APPROVAL_UNAVAILABLE'

/** The code of a change that is not valid, that the tool may not make, or that did not load and was put back. */
export const SETTINGS_REFUSED = 'SETTINGS_REFUSED'

/**
 * The name of the version saved before a change, which the person sees in Settings → Setup versions.
 * @param row - the changed row's id.
 * @returns the version's name.
 */
export function beforeChangeName(row: string): string {
  return `Before the agent changed ${row}`
}

const ACTIONS = ['rows', 'read', 'change', 'versions', 'go_back'] as const

/** One call's arguments. */
interface Args {
  readonly action: typeof ACTIONS[number]
  readonly row?: string
  readonly set?: Record<string, unknown>
  readonly reset?: string[]
  readonly version?: string
  readonly reason?: string
}

const DESCRIPTION = [
  'Read and change this Delorun profile\'s own settings: the config of one of its plugin rows, such as the model providers of the llm-pi-ai row. Load the delorun-settings skill first.',
  'rows lists the rows; read shows one row\'s settings (secret values left out), what the bundles give it, and the JSON Schema they must meet.',
  'change sets top-level fields of one row, each replacing that field\'s whole value, or resets them to what the bundles give: the schema checks it, the person is asked once (under full access too), the current setup is saved as a version, then the change is written to the profile\'s cordis.patch.yml and loaded, and put back if it does not load.',
  'versions lists the saved versions; go_back switches to one after asking the person once.',
  'Never put a key or token in a setting: name the environment variable that holds it, such as apiKeyEnv.',
].join(' ')

/** A config row as the configuration editor lists it. */
type ConfigRow = ReturnType<Context['configEditor']['configuration']>[number]

/**
 * Register the tool.
 * @param ctx - a context with the tool registry; the configuration editor, the approval service and plugin management
 *   are read at each call.
 * @param versions - the profile history the Setup versions page uses.
 */
export function registerSettingsTool(ctx: Context, versions: ProfileVersions): void {
  ctx.tools.register(defineTool({
    name: SETTINGS_TOOL,
    description: DESCRIPTION,
    parameters: {
      action: { type: 'string', required: true, enum: ACTIONS, description: 'rows, read, change, versions or go_back.' },
      row: { type: 'string', description: 'For read and change: the row\'s id from rows, such as llm-pi-ai.' },
      set: { type: 'object', additionalProperties: true, description: 'For change: top-level fields to set, each with its whole new value.' },
      reset: { type: 'array', items: { type: 'string' }, description: 'For change: top-level fields to put back to what the bundles give.' },
      version: { type: 'string', description: 'For go_back: a version id from versions, or the savedVersion a change returned.' },
      reason: { type: 'string', description: 'For change and go_back: one sentence for the person on why; the ask shows it as your words.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async (args, exec) => JSON.stringify(await run(ctx, versions, args as Args, exec)),
  }))
}

async function run(ctx: Context, versions: ProfileVersions, args: Args, exec: ToolRunContext): Promise<unknown> {
  switch (args.action) {
    case 'rows': return { rows: editorOf(ctx).configuration().map(row => ({ row: row.entry.options.id, plugin: row.entry.options.name })) }
    case 'read': return await read(ctx, required(args.row, 'row'))
    case 'change': return await change(ctx, versions, args, exec)
    case 'versions': return await versions.list()
    case 'go_back': return await goBack(versions, ctx, args, exec)
  }
}

function required(value: string | undefined, field: string): string {
  if (value === undefined || value.trim() === '') throw new HarnessError(`${field} is required for this action`, SETTINGS_REFUSED)
  return value
}

function editorOf(ctx: Context): Context['configEditor'] {
  const editor = ctx.get('configEditor')
  if (editor === undefined) throw new HarnessError('This profile has no configuration editor, so its settings cannot be read or changed here', SETTINGS_REFUSED)
  return editor
}

function rowOf(ctx: Context, id: string): ConfigRow {
  const row = editorOf(ctx).configuration().find(item => item.entry.options.id === id)
  if (row === undefined) throw new HarnessError(`No running row has the id ${JSON.stringify(id)}; call ${SETTINGS_TOOL} with action rows for the ids`, SETTINGS_REFUSED)
  return row
}

/**
 * A value as the model and the person read it: secret fields left out.
 * @returns the value, or undefined when the row's Config is no native schema, so nothing can be shown safely.
 */
function readable(schema: unknown, value: unknown): Record<string, unknown> | undefined {
  if (!isNativeConfigSchema(schema)) return undefined
  return JSON.parse(JSON.stringify(redactSecrets(schema as never, value).value ?? {})) as Record<string, unknown>
}

/**
 * The top-level fields of a value that hold a secret value, as the redaction records each secret it removes. Comparing
 * the redacted copy with the value would not do: the redaction rebuilds objects in the schema's key order, so a field
 * written in another order would read as holding a secret.
 */
function secretFields(schema: unknown, value: Record<string, unknown>): Set<string> {
  return new Set(storedSecrets(schema, value).map(path => path[0] ?? ''))
}

/** The paths of the secret values a value holds, each from its top-level field down. */
function storedSecrets(schema: unknown, value: unknown): string[][] {
  if (!isNativeConfigSchema(schema)) return []
  return redactSecrets(schema as never, value).secrets.filter(secret => secret.set).map(secret => secret.path)
}

async function read(ctx: Context, id: string): Promise<unknown> {
  const row = rowOf(ctx, id)
  const native: unknown = row.entry.fiber?.runtime?.Config
  const config = readable(native, row.entry.options.config)
  const inherited = readable(native, row.inherited)
  const overridden = Object.keys(row.override).length > 0
  if (!isNativeConfigSchema(native) || config === undefined || inherited === undefined) {
    return { row: id, plugin: row.entry.options.name, overridden, valuesWithheld: true }
  }
  const projected = (await createConfigProjector())(native, 'config')
  const schema = { $defs: { ...projected.definitions, loaderExpression: LOADER_EXPRESSION_SCHEMA }, ...projected.schema }
  const document: unknown = JSON.parse(JSON.stringify(schema))
  return { row: id, plugin: row.entry.options.name, config, inherited, overridden, schema: document }
}

/** The config a change leaves, computed as the editor computes it: a reset field takes what the bundles give, or goes. */
function nextConfig(current: Record<string, unknown>, inherited: Record<string, unknown>, set: Record<string, unknown>, reset: readonly string[]): Record<string, unknown> {
  const resets = Object.fromEntries(reset.filter(field => Object.hasOwn(inherited, field)).map(field => [field, inherited[field]]))
  return { ...Object.fromEntries(Object.entries({ ...current, ...set }).filter(([field]) => !reset.includes(field))), ...resets }
}

function changedFields(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(field => JSON.stringify(before[field]) !== JSON.stringify(after[field]))
}

/** Refuse a row plugin management protects, as its own `configure` refuses it. */
async function assertChangeable(ctx: Context, row: ConfigRow): Promise<void> {
  const manager = ctx.get('pluginManager')
  if (manager === undefined) return
  const listed = (await manager.listPlugins()).find(plugin => plugin.entryId === row.entry.id)
  if (listed?.readOnlyReason !== undefined) {
    throw new HarnessError(`the settings of ${row.entry.options.id} cannot be changed by an agent (${listed.readOnlyReason}); the person changes them in the studio's Settings`, SETTINGS_REFUSED)
  }
}

async function change(ctx: Context, versions: ProfileVersions, args: Args, exec: ToolRunContext): Promise<unknown> {
  const id = required(args.row, 'row')
  // A copy: the call's arguments are frozen, and resolving a config writes the schema's defaults into it.
  const set = structuredClone(args.set ?? {})
  const reset = args.reset ?? []
  if (Object.keys(set).length === 0 && reset.length === 0) throw new HarnessError('change needs fields to set or fields to reset', SETTINGS_REFUSED)
  const row = rowOf(ctx, id)
  const fiber = row.entry.fiber
  const native: unknown = fiber?.runtime?.Config
  if (fiber === undefined || !isNativeConfigSchema(native)) {
    throw new HarnessError(`the row ${id} is not running or declares no settings schema, so its settings cannot be changed here`, SETTINGS_REFUSED)
  }
  await assertChangeable(ctx, row)
  const current: Record<string, unknown> = { ...row.entry.options.config as Record<string, unknown> | undefined }
  const next = nextConfig(current, row.inherited, set, reset)
  const fields = changedFields(current, next)
  if (fields.length === 0) return { row: id, changed: [] }
  // The model cannot see a secret value, so it can neither keep one it would replace nor be trusted to write one.
  const stored = fields.filter(field => secretFields(native, current).has(field))
  if (stored.length > 0) {
    // A value is replaced whole, so changing a field that holds a stored secret anywhere inside it would lose that secret.
    const where = storedSecrets(native, current).filter(path => stored.includes(path[0] ?? '')).map(path => path.join(' › '))
    throw new HarnessError(`${id}'s ${stored.join(', ')} already holds a secret value stored in the profile (at ${where.join('; ')}), which an agent cannot read, so changing ${stored.length === 1 ? 'that field' : 'those fields'} would lose it; nothing was asked or written. Tell the person to move that secret to an environment variable first, in the studio's Settings (for a model provider: Settings → Agent → Models, its key read from a variable such as apiKeyEnv), then ask again`, SETTINGS_REFUSED)
  }
  const written = fields.filter(field => secretFields(native, next).has(field))
  if (written.length > 0) {
    throw new HarnessError(`the change would write a secret value into ${id}'s ${written.join(', ')}, which an agent may not do; nothing was asked or written. Name the environment variable that holds the secret instead (such as apiKeyEnv), and let the person put the value there`, SETTINGS_REFUSED)
  }
  // The schema decides before the person is asked: a change that cannot be valid costs them no question.
  // Each check gets a copy, since resolving writes the schema's defaults into what it resolves. The row's own schema
  // runs first: the fiber's resolution goes through its context's hooks, which need not reach it.
  try {
    if (typeof native === 'function') Reflect.apply(native, undefined, [structuredClone(next)])
    fiber.resolveConfig(structuredClone(next))
  } catch (error) {
    throw new HarnessError(`the change to ${id} is not valid, so nothing was asked or written: ${(error as Error).message}`, SETTINGS_REFUSED, { cause: error })
  }
  const shownBefore = readable(native, current) ?? {}
  const shownAfter = readable(native, next) ?? {}
  const shown = fields.map(field => ({ field, before: shownBefore[field] ?? null, after: shownAfter[field] ?? null }))
  const effect = `change the settings of ${id} (${row.entry.options.name}): ${fields.join(', ')}, in this profile's cordis.patch.yml, for every future chat of this profile`
  await ask(ctx, exec, {
    reason: `The agent wants to ${effect}.${said(args.reason)} The current setup is saved first as a version, so you can go back. The change, field by field:\n${JSON.stringify(shown, null, 2)}`,
    what: `the change to ${id}`, effect,
  })
  // The way back is saved before the change: a version that cannot be saved stops the change.
  let saved: string
  try {
    saved = (await versions.save(beforeChangeName(id))).id
  } catch (error) {
    throw new HarnessError(`the current setup could not be saved as a version to come back to, so ${id} was not changed: ${(error as Error).message}`, SETTINGS_REFUSED, { cause: error })
  }
  try {
    await editorOf(ctx).edit(row.entry, (latest, inherited) => nextConfig(latest, inherited, structuredClone(set), reset))
  } catch (error) {
    throw new HarnessError(`the change to ${id} did not load, so its settings are as they were: ${(error as Error).message}`, SETTINGS_REFUSED, { cause: error })
  }
  return { row: id, changed: shown, savedVersion: saved, wayBack: `${SETTINGS_TOOL} with action go_back and version ${saved}, or Settings → Setup versions in the studio` }
}

async function goBack(versions: ProfileVersions, ctx: Context, args: Args, exec: ToolRunContext): Promise<unknown> {
  const version = required(args.version, 'version')
  const changes = await versions.changes(version)
  if (changes.same) return { version, switched: false, reason: 'the profile already is that version' }
  const effect = `switch this profile's setup back to version ${version}`
  await ask(ctx, exec, {
    reason: `The agent wants to ${effect}.${said(args.reason)} The setup as it is now is saved first as a version. What changes:\n${JSON.stringify(changes, null, 2)}`,
    what: `the switch to version ${version}`, effect,
  })
  return { version, switched: true, ...await versions.switch(version) }
}

function said(reason: string | undefined): string {
  return reason === undefined || reason.trim() === '' ? '' : ` The agent says: ${reason.trim()}`
}

/**
 * Ask the person once, as a lasting ask, and refuse with who refused and what would have changed.
 * @throws HarnessError with an approval code when the answer is not an allowance.
 */
async function ask(ctx: Context, exec: ToolRunContext, question: { reason: string, what: string, effect: string }): Promise<void> {
  const would = ` (it would have ${question.effect})`
  const approver = ctx.get('approval')
  if (approver === undefined || exec.agent === undefined) {
    throw new HarnessError(`${question.what} needs the person's approval, but no one could be asked: no approval service is composed${would}; nothing was changed`, SETTINGS_UNASKABLE)
  }
  const outcome: ApprovalOutcome = await approver.request({
    agent: exec.agent, toolName: SETTINGS_TOOL, ...exec.callId === undefined ? {} : { callId: exec.callId },
    reason: question.reason, lasting: true, grants: 'workspace-management', ...exec.signal === undefined ? {} : { signal: exec.signal },
  })
  switch (outcome) {
    case 'allowed-once': return
    case 'rejected': throw new HarnessError(`the person was asked and declined ${question.what}${would}; nothing was changed, so stop and explain instead of working around it`, SETTINGS_DECLINED)
    case 'cancelled': throw new HarnessError(`the ask for ${question.what} was withdrawn before the person answered, because the call was stopped${would}; nothing was changed`, SETTINGS_CANCELLED)
    case 'unavailable': throw new HarnessError(`${question.what} needs the person's approval, but no one could be asked: no approval channel is available${would}; nothing was changed`, SETTINGS_UNASKABLE)
  }
}

/**
 * Register the skill that teaches the model the route.
 * @param ctx - the context carrying the skill registry.
 */
export function registerSettingsSkill(ctx: Context): void {
  const directory = fileURLToPath(new URL(`../assets/${SETTINGS_SKILL}/`, import.meta.url))
  if (!isAbsolute(directory)) throw new Error('delorun-settings: the assets directory is not absolute')
  const path = `${directory}SKILL.md`
  const { description } = parseSkill(readFileSync(path, 'utf8'), path)
  const candidate: SkillCandidate = {
    name: SETTINGS_SKILL, description,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: SETTINGS_SKILL, source: 'bundled', rank: BUNDLED_SKILL_RANK,
    resourceBase: { kind: 'directory', path: directory.split(sep).join('/') }, locator: path,
  }
  const provider: SkillProvider = {
    name: SETTINGS_SKILL,
    list: () => Promise.resolve([candidate]),
    get(chosen) {
      const { rank: _rank, locator, ...summary } = chosen
      return Promise.resolve({ ...summary, content: parseSkill(readFileSync(locator as string, 'utf8'), locator as string).content })
    },
  }
  ctx.skills.registerProvider(() => provider)
}

/**
 * Mount the tool and the skill: the tool where the tool registry is, the skill where the skill registry is.
 * @param ctx - the row's context.
 */
export function apply(ctx: Context): void {
  ctx.inject(['tools'], (scope) => { registerSettingsTool(scope, new ProfileVersions(() => versionsWhere(scope))) })
  ctx.inject(['skills'], (scope) => { registerSettingsSkill(scope) })
}
