/**
 * The consent's words for an edit to a composition file: the rows and settings the edit changes, read from the file
 * and the tool's diff, so the person is not told "presets and instructions" when a model provider is being added.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { ProfileContext } from '@deepseek-ai/dsh-app-boot'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { editedText, editPlaces, effectText } from '../src/classify.ts'
import { InstructionConsent } from '../src/index.ts'

const PATCH = `# The person's settings.
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      openrouter:
        api: openai-completions
        baseURL: https://openrouter.ai/api/v1
        apiKeyEnv: OPENROUTER_API_KEY
- id: agent-default-model
  config:
    model: deepseek-chat
`

const ADDED = `      example:
        api: openai-completions
        baseURL: https://api.example.com/v1
        apiKeyEnv: EXAMPLE_API_KEY
        models:
          - id: example-large
            contextWindow: 131072
`

/** The patch with a provider added after the existing one. */
const WITH_PROVIDER = PATCH.replace('        apiKeyEnv: OPENROUTER_API_KEY\n', `        apiKeyEnv: OPENROUTER_API_KEY\n${ADDED}`)

describe('where an edit to a composition file lands', () => {
  it('names the row, what it holds, and the key path of an added provider, once', () => {
    expect(editPlaces(PATCH, WITH_PROVIDER)).toEqual(['the row llm-pi-ai (the model providers), at config › providers › example'])
  })

  it('names each row a changed value sits in', () => {
    const after = WITH_PROVIDER.replace('model: deepseek-chat', 'model: example/example-large')
    expect(editPlaces(PATCH, after)).toEqual([
      'the row llm-pi-ai (the model providers), at config › providers › example',
      'the row agent-default-model (the model new chats start on), at config › model',
    ])
  })

  it('names a removed value by where it was', () => {
    const after = PATCH.replace('        apiKeyEnv: OPENROUTER_API_KEY\n', '')
    expect(editPlaces(PATCH, after)).toEqual(['the row llm-pi-ai (the model providers), at config › providers › openrouter › apiKeyEnv'])
  })

  it('names a new row by its id', () => {
    const after = `${PATCH}- id: my-plugin\n  name: my-plugin\n  config:\n    level: 2\n`
    expect(editPlaces(PATCH, after)).toEqual(['the row my-plugin'])
  })

  it('counts the places it does not name, so a fourth change is never hidden', () => {
    const rows = ['alpha', 'beta', 'gamma', 'delta'].map(id => `- id: ${id}\n  config:\n    level: 1\n`).join('')
    const after = rows.replaceAll('level: 1', 'level: 2')
    const places = editPlaces(rows, after)
    expect(places).toEqual(['alpha', 'beta', 'gamma', 'delta'].map(id => `the row ${id}, at config › level`))
    const sentence = effectText({ kind: 'preset', layer: 'profile' }, places)
    expect(sentence).toContain('the row gamma, at config › level; and 1 other place: the change loads')
    expect(sentence).not.toContain('delta')
    expect(effectText({ kind: 'preset', layer: 'profile' }, [...places, 'the row epsilon'])).toContain('; and 2 other places:')
    expect(effectText({ kind: 'preset', layer: 'profile' }, places.slice(0, 3))).not.toContain('other place')
  })

  it('quotes a long name from the edit only in part', () => {
    const long = 'k'.repeat(80)
    const [place] = editPlaces(PATCH, PATCH.replace('      openrouter:\n', `      ${long}:\n`))
    expect(place).toBe(`the row llm-pi-ai (the model providers), at config › providers › ${'k'.repeat(48)}…`)
  })

  it('names nothing when the text is no patch list', () => {
    expect(editPlaces('', 'not: a list\n')).toEqual([])
    expect(editPlaces(PATCH, PATCH)).toEqual([])
  })

  it('reads the text after a whole write, an edit and a patch', () => {
    expect(editedText(PATCH, { old: null, new: WITH_PROVIDER })).toBe(WITH_PROVIDER)
    expect(editedText(PATCH, { old: '        apiKeyEnv: OPENROUTER_API_KEY\n', new: `        apiKeyEnv: OPENROUTER_API_KEY\n${ADDED}` })).toBe(WITH_PROVIDER)
    const patch = [
      '*** Begin Patch',
      '*** Update File: cordis.patch.yml',
      '@@',
      ' - id: agent-default-model',
      '   config:',
      '-    model: deepseek-chat',
      '+    model: example/example-large',
      '*** End Patch',
    ].join('\n')
    expect(editedText(PATCH, patch)).toBe(PATCH.replace('model: deepseek-chat', 'model: example/example-large'))
  })

  it('places no edit whose old text is missing or not unique', () => {
    expect(editedText(PATCH, { old: 'absent', new: 'x' })).toBeUndefined()
    expect(editedText(PATCH, { old: 'config:', new: 'x' })).toBeUndefined()
    expect(editedText(PATCH, undefined)).toBeUndefined()
  })

  it('says what the edit changes, and what the file holds when that cannot be read', () => {
    expect(effectText({ kind: 'preset', layer: 'profile' }, ['the row llm-pi-ai (the model providers), at config › providers › example'])).toBe(
      'A model-authored write to this profile\'s settings (its cordis.patch.yml) that changes the row llm-pi-ai (the model providers), at config › providers › example: the change loads in every future chat of this profile.',
    )
    expect(effectText({ kind: 'preset', layer: 'profile' })).toBe(
      'A model-authored write to this profile\'s settings (its cordis.patch.yml), which declares the plugins that load and their settings: the change loads in every future chat of this profile.',
    )
    for (const layer of ['bundle', 'profile', 'home'] as const) {
      expect(effectText({ kind: 'preset', layer })).not.toContain('presets and instructions')
    }
  })
})

describe('the review of an edit to the profile\'s settings', () => {
  let root: string
  let ctx: Context

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'edit-places-'))
    ctx = new Context()
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  it('names the row and the setting in the ask and in what a refusal repeats', () => {
    const home = join(root, '.delorun')
    const dir = join(home, 'profiles', 'default')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: [] } } }))
    writeFileSync(join(dir, 'cordis.patch.yml'), PATCH)
    const context: ProfileContext = {
      name: 'default', dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor: join(dir, 'package.json'),
      cwd: root, home, startedBundles: [], overlays: [], telemetryDisabledEnv: undefined,
    }
    ctx.provide('profileContext', context)
    const consent = new InstructionConsent(ctx)
    const verdict = consent.review({ tool: 'edit', path: context.patchPath, diff: { old: '        apiKeyEnv: OPENROUTER_API_KEY\n', new: `        apiKeyEnv: OPENROUTER_API_KEY\n${ADDED}` } })
    expect(verdict).toMatchObject({
      required: true,
      effect: 'A model-authored write to this profile\'s settings (its cordis.patch.yml) that changes the row llm-pi-ai (the model providers), at config › providers › example: the change loads in every future chat of this profile.',
    })
    expect((verdict as { note: string }).note).toContain('that changes the row llm-pi-ai (the model providers), at config › providers › example')
    // An edit the review cannot place still asks, with the file's own effect.
    const unplaced = consent.review({ tool: 'edit', path: context.patchPath, diff: { old: 'absent', new: 'x' } })
    expect(unplaced).toMatchObject({ required: true })
    expect((unplaced as { effect: string }).effect).toContain('which declares the plugins that load and their settings')
  })
})
