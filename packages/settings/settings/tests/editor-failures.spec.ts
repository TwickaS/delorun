/** File failures between validation and commit must not persist partial edits. */
import * as fs from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { FiberState } from '@deepseek-ai/cordis'
import { configurationFixture } from './configuration-fixture.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return { ...original, readFile: vi.fn(original.readFile) }
})
afterEach(() => { vi.mocked(fs.readFile).mockReset() })

it.each([
  ['denied read', Object.assign(new Error('denied read'), { code: 'EACCES' })],
  ['truncated YAML', '- id: ['],
  ['wrong document', '{}'],
] as const)('refuses %s observed after initial validation', async (_name, result) => {
  const { ctx, profile } = await configurationFixture({ hmr: false })
  const entry = ctx.configEditor.entries().find(row => row.options.id === 'first')!
  const before = readFileSync(profile.patchPath, 'utf8')
  const read = vi.mocked(fs.readFile)
  if (typeof result === 'string') read.mockResolvedValueOnce(result)
  else read.mockRejectedValueOnce(result)
  await expect(ctx.configEditor.edit(entry, raw => ({ ...raw, count: 6 }))).rejects.toThrow()
  expect(readFileSync(profile.patchPath, 'utf8')).toBe(before)
})

it('creates a patch removed between validation and reading the document', async () => {
  const { ctx, profile } = await configurationFixture({ hmr: false })
  const entry = ctx.configEditor.entries().find(row => row.options.id === 'first')!
  vi.mocked(fs.readFile).mockRejectedValueOnce(Object.assign(new Error('removed'), { code: 'ENOENT' }))
  await ctx.configEditor.edit(entry, raw => ({ ...raw, count: 6 }))
  expect(readFileSync(profile.patchPath, 'utf8')).toContain('count: 6')
})

it('keeps a saved edit when the app stops while the editor is still reloading it', async () => {
  // An ordinary field restarts the probe, and its restart with the new value waits until the test releases it, so the app
  // can stop while the editor's reload is still running.
  let entered!: () => void
  const reloading = new Promise<void>((resolve) => { entered = resolve })
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const { ctx, profile } = await configurationFixture({ hmr: false, apply: (_ctx, config) => {
    if ((config as { ordinary?: string }).ordinary !== 'slow') return
    entered()
    return held
  } })
  const entry = ctx.configEditor.entries().find(row => row.options.id === 'first')!
  const edit = ctx.configEditor.edit(entry, raw => ({ ...raw, ordinary: 'slow' }))
  const outcome = edit.then(() => 'resolved', (error: unknown) => error)
  await reloading
  const stopped = ctx.fiber.dispose()
  release()
  await stopped
  const error = await outcome
  expect(readFileSync(profile.patchPath, 'utf8')).toContain('ordinary: slow')
  // The edit still rejects: the reload never confirmed it, so no caller may report it as applied.
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toContain('the app stopped before the reload confirmed it')
})

it('still rolls back an edit the plugin refused when the app stops before the reload finishes', async () => {
  // The probe refuses the new value at once; the reload then waits in the Loader until the test releases it, so the app
  // stops after the plugin's own failure and before the reload judges it.
  let refused = false
  const { ctx, profile } = await configurationFixture({ hmr: false, apply: (_ctx, config) => {
    if ((config as { ordinary?: string }).ordinary !== 'refused') return
    refused = true
    throw new Error('activation refused')
  } })
  let entered!: () => void
  const reloading = new Promise<void>((resolve) => { entered = resolve })
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  // The editor must see the stop, so the rollback below is its choice and not a running app's: the app is already
  // stopping when the held reload returns to the editor.
  let stateOnReturn: FiberState | undefined
  const loader = ctx.loader
  const settle = loader.await.bind(loader)
  vi.spyOn(loader, 'await').mockImplementation(async () => {
    if (refused) {
      entered()
      await held
      stateOnReturn = ctx.fiber.state
    }
    return settle()
  })
  const entry = ctx.configEditor.entries().find(row => row.options.id === 'first')!
  const before = readFileSync(profile.patchPath, 'utf8')
  const outcome = ctx.configEditor.edit(entry, raw => ({ ...raw, ordinary: 'refused' })).then(() => 'resolved', (error: unknown) => error)
  await reloading
  const stopped = ctx.fiber.dispose()
  release()
  await stopped
  const error = await outcome
  expect([FiberState.UNLOADING, FiberState.DISPOSED]).toContain(stateOnReturn)
  expect(readFileSync(profile.patchPath, 'utf8')).toBe(before)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).not.toContain('the app stopped before the reload confirmed it')
})
