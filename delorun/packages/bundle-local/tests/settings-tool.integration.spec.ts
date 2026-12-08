/**
 * The `delorun_settings` tool over a real profile: upstream's configuration editor and a probe row booted from the
 * profile's patches, and the real profile history. Adding a provider asks once, saves the way back first, writes and
 * loads the change, and going back asks once more and restores the file; every refusal leaves the profile as it was.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { boot, initProfile, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import z from '@deepseek-ai/schemastery'
import { afterEach, describe, expect, it } from 'vitest'
import { ProfileVersions } from '../src/profile-versions.ts'
import { beforeChangeName, registerSettingsSkill, registerSettingsTool, SETTINGS_SKILL, SETTINGS_TOOL } from '../src/settings-tool.ts'

const hasGit = ((): boolean => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', timeout: 30_000 })
    return true
  } catch (_error) {
    return false
  }
})()

const roots: string[] = []
const running: Context[] = []
afterEach(async () => {
  for (const ctx of running.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** The probe row's settings: model providers as a map, and one secret field. */
const ProbeConfig = z.object({
  providers: z.dict(z.object({ baseURL: z.string().required(), apiKeyEnv: z.string(), apiKey: z.string().role('secret'), contextWindow: z.number().default(131072) })).default({}).volatile(),
  token: z.string().role('secret'),
})

const OPENROUTER = { baseURL: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY' }
const EXAMPLE = { baseURL: 'https://api.example.com/v1', apiKeyEnv: 'EXAMPLE_API_KEY' }

/** What one run of the tool met: each ask, and the tool. */
interface Harness {
  readonly ctx: Context
  readonly asks: ApprovalRequest[]
  readonly patch: () => string
  readonly call: (args: Record<string, unknown>) => Promise<Record<string, unknown>>
}

/**
 * Boot a profile whose patch gives the probe row one provider, with the tool over it.
 * @param answer - the person's answer to each ask, or `none` for a Host with no approval service.
 * @param extra - other services the tool reads, by name.
 */
async function harness(answer: ApprovalOutcome | 'none', extra: Record<string, unknown> = {}, openrouter: Record<string, unknown> = OPENROUTER): Promise<Harness> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'delorun-settings-tool-')))
  roots.push(home)
  const dir = join(home, 'profiles', 'default')
  initProfile(dir, [])
  writeFileSync(join(home, 'package.json'), '{"name":"test-installation"}\n')
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'cordis.patch.yml'), `${JSON.stringify([{ insert: [
    { id: 'config-editor', name: 'cordis:editor' },
    { id: 'llm-probe', name: 'cordis:probe', config: { providers: { openrouter }, token: 'private' } },
  ] }])}\n`)
  const profile: ProfileContext = {
    name: 'default', startedBundles: [], dir, patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: join(home, 'package.json'), cwd: home, home, overlays: [], telemetryDisabledEnv: undefined,
  }
  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (root) => {
    root.provide('profileContext', profile)
    Object.assign(root.loader.builtins, { editor: ConfigEditor, probe: { Config: ProbeConfig, apply: () => {} } })
  })
  running.push(ctx)
  const asks: ApprovalRequest[] = []
  const approval = { request: (request: ApprovalRequest) => { asks.push(request); return Promise.resolve(answer as ApprovalOutcome) } }
  const services: Record<string, unknown> = { ...answer === 'none' ? {} : { approval }, ...extra }
  let tool: { execute: (args: unknown, exec: unknown) => Promise<unknown> } | undefined
  const scope = {
    tools: { register: (definition: typeof tool) => { tool = definition } },
    get: (name: string) => (Object.hasOwn(services, name) ? services[name] : ctx.get(name as never)),
  }
  registerSettingsTool(scope as never, new ProfileVersions(() => ({ profile: 'default', profileDir: dir, homeDir: home })))
  return {
    ctx, asks,
    patch: () => readFileSync(profile.patchPath, 'utf8'),
    // Frozen, as the tool registry hands a call's arguments over.
    call: async args => JSON.parse(await tool!.execute(deepFreeze(args), { agent: {}, callId: 'call-1' }) as string) as Record<string, unknown>,
  }
}

/** Freeze a value and everything in it. */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const inner of Object.values(value)) deepFreeze(inner)
    Object.freeze(value)
  }
  return value
}

/** The probe row's config as the running Host holds it. */
function probeConfig(ctx: Context): unknown {
  return ctx.configEditor.configuration().find(row => row.entry.options.id === 'llm-probe')?.entry.options.config
}

describe.skipIf(!hasGit)(`the ${SETTINGS_TOOL} tool`, () => {
  it('reads a row with its secret left out', async () => {
    const run = await harness('allowed-once')
    const read = await run.call({ action: 'read', row: 'llm-probe' })
    expect(read).toMatchObject({ row: 'llm-probe', config: { providers: { openrouter: OPENROUTER } } })
    expect(JSON.stringify(read)).not.toContain('private')
    expect(run.asks).toEqual([])
  })

  it('adds a provider with one lasting ask, after saving the way back, and goes back with one more', async () => {
    const run = await harness('allowed-once')
    const before = run.patch()
    const changed = await run.call({ action: 'change', row: 'llm-probe', set: { providers: { openrouter: OPENROUTER, example: EXAMPLE } }, reason: 'You asked for the Example provider.' })
    // One question, which full access's `never` does not answer for the person.
    expect(run.asks).toHaveLength(1)
    expect(run.asks[0]).toMatchObject({ toolName: SETTINGS_TOOL, lasting: true, grants: 'workspace-management' })
    expect(run.asks[0]!.reason).toContain('change the settings of llm-probe')
    expect(run.asks[0]!.reason).toContain('The agent says: You asked for the Example provider.')
    expect(run.asks[0]!.reason).toContain('https://api.example.com/v1')
    expect(run.asks[0]!.reason).not.toContain('private')
    expect(changed).toMatchObject({ row: 'llm-probe', changed: [{ field: 'providers' }] })
    // Written and loaded.
    expect(run.patch()).toContain('api.example.com')
    expect(probeConfig(run.ctx)).toMatchObject({ providers: { example: EXAMPLE } })
    // The way back was saved first, under its name, holding the file as it was.
    const listing = await run.call({ action: 'versions' })
    expect(listing).toMatchObject({ versions: [{ id: changed.savedVersion, name: beforeChangeName('llm-probe') }] })
    const back = await run.call({ action: 'go_back', version: changed.savedVersion, reason: 'Undo the provider.' })
    expect(back).toMatchObject({ version: changed.savedVersion, switched: true })
    expect(run.asks).toHaveLength(2)
    expect(run.asks[1]).toMatchObject({ lasting: true })
    expect(run.patch()).toBe(before)
  })

  it('takes a provider written in another key order than the schema for no secret', async () => {
    // A real profile writes a provider's keys in any order; the redaction rebuilds them in the schema's.
    const run = await harness('allowed-once', {}, { apiKeyEnv: 'OPENROUTER_API_KEY', baseURL: 'https://openrouter.ai/api/v1' })
    const changed = await run.call({ action: 'change', row: 'llm-probe', set: { providers: { openrouter: { apiKeyEnv: 'OPENROUTER_API_KEY', baseURL: 'https://openrouter.ai/api/v1' }, example: { apiKeyEnv: EXAMPLE.apiKeyEnv, baseURL: EXAMPLE.baseURL } } } })
    expect(changed).toMatchObject({ row: 'llm-probe', changed: [{ field: 'providers' }] })
    expect(run.asks).toHaveLength(1)
    expect(run.patch()).toContain('api.example.com')
    // Validation resolves a copy: the schema's defaults stay out of the person's file.
    expect(run.patch()).not.toContain('contextWindow')
  })

  it('changes nothing, and saves no version, when the person declines', async () => {
    const run = await harness('rejected')
    const before = run.patch()
    const refused = await run.call({ action: 'change', row: 'llm-probe', set: { providers: { openrouter: OPENROUTER, example: EXAMPLE } } })
      .then(() => undefined, (error: Error & { code?: string }) => error)
    expect(refused?.code).toBe('APPROVAL_REJECTED')
    expect(refused?.message).toMatch(/^the person was asked and declined the change to llm-probe \(it would have change the settings of llm-probe/)
    expect(run.patch()).toBe(before)
    expect(await run.call({ action: 'versions' })).toMatchObject({ versions: [] })
  })

  it('says no one could be asked when no approval service is composed, and changes nothing', async () => {
    const run = await harness('none')
    const before = run.patch()
    await expect(run.call({ action: 'change', row: 'llm-probe', set: { providers: {} } })).rejects.toMatchObject({ code: 'APPROVAL_UNAVAILABLE' })
    expect(run.patch()).toBe(before)
  })

  it('refuses a change the schema rejects before anyone is asked', async () => {
    const run = await harness('allowed-once')
    const before = run.patch()
    await expect(run.call({ action: 'change', row: 'llm-probe', set: { providers: { broken: { apiKeyEnv: 'X' } } } })).rejects.toMatchObject({ code: 'SETTINGS_REFUSED' })
    expect(run.asks).toEqual([])
    expect(run.patch()).toBe(before)
  })

  it('refuses to write or replace a secret value, before anyone is asked', async () => {
    const run = await harness('allowed-once')
    const before = run.patch()
    for (const set of [{ token: 'from-the-model' }, { token: '' }]) {
      await expect(run.call({ action: 'change', row: 'llm-probe', set })).rejects.toMatchObject({ code: 'SETTINGS_REFUSED' })
    }
    expect(run.asks).toEqual([])
    expect(run.patch()).toBe(before)
  })

  it('refuses to change a field that already holds a stored secret, and says where it is and how to move it', async () => {
    const run = await harness('allowed-once', {}, { ...OPENROUTER, apiKey: 'inline-key' })
    const before = run.patch()
    const refused = await run.call({ action: 'change', row: 'llm-probe', set: { providers: { openrouter: OPENROUTER, example: EXAMPLE } } })
      .then(() => undefined, (error: Error & { code?: string }) => error)
    expect(refused?.code).toBe('SETTINGS_REFUSED')
    expect(refused?.message).toContain('llm-probe\'s providers already holds a secret value stored in the profile (at providers › openrouter › apiKey)')
    expect(refused?.message).toContain('move that secret to an environment variable first')
    expect(refused?.message).not.toContain('inline-key')
    expect(run.asks).toEqual([])
    expect(run.patch()).toBe(before)
  })

  it('refuses a change that would write a secret inside a field', async () => {
    const run = await harness('allowed-once')
    const before = run.patch()
    const refused = await run.call({ action: 'change', row: 'llm-probe', set: { providers: { openrouter: OPENROUTER, example: { ...EXAMPLE, apiKey: 'from-the-model' } } } })
      .then(() => undefined, (error: Error & { code?: string }) => error)
    expect(refused?.code).toBe('SETTINGS_REFUSED')
    expect(refused?.message).toContain('would write a secret value into llm-probe\'s providers')
    expect(run.asks).toEqual([])
    expect(run.patch()).toBe(before)
  })

  it('refuses a row plugin management protects', async () => {
    let entryId: unknown
    const run = await harness('allowed-once', { pluginManager: { listPlugins: () => Promise.resolve([{ entryId, readOnlyReason: 'management-required' }]) } })
    entryId = run.ctx.configEditor.configuration().find(row => row.entry.options.id === 'llm-probe')!.entry.id
    await expect(run.call({ action: 'change', row: 'llm-probe', set: { providers: {} } })).rejects.toMatchObject({ code: 'SETTINGS_REFUSED' })
    expect(run.asks).toEqual([])
  })
})

describe(`the ${SETTINGS_SKILL} skill`, () => {
  it('is offered as a bundled skill whose body teaches the tool and keeps the shell out', async () => {
    let provider: (() => { list: () => Promise<Array<{ name: string, description: string }>>, get: (chosen: unknown) => Promise<{ content: string }> }) | undefined
    registerSettingsSkill({ skills: { registerProvider: (registered: typeof provider) => { provider = registered } } } as never)
    const [candidate] = await provider!().list()
    expect(candidate).toMatchObject({ name: SETTINGS_SKILL, source: 'bundled' })
    expect(candidate!.description).toContain('model provider')
    const { content } = await provider!().get(candidate)
    expect(content).toContain(SETTINGS_TOOL)
    expect(content).toContain('Do not use the shell to change Delorun\'s settings.')
  })
})
