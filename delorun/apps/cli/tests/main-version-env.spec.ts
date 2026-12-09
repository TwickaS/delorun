/**
 * The environment `main` hands a command names this Delorun's own version, never one inherited from the process that
 * started it: an update's successor is started by the previous release's home process, and a successor that read its
 * predecessor's version judged every `@delorun/` pack by the previous release's folders and failed its health check (#490).
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommandContext } from '../src/command.ts'
import { main } from '../src/main.ts'
import { delorunVersion } from '../src/version.ts'

const seen: { env: CommandContext['env'] | undefined } = { env: undefined }

vi.mock('../src/status.ts', () => ({
  statusCommand: {
    run: (_argv: readonly string[], context: CommandContext) => {
      seen.env = context.env
      return Promise.resolve(0)
    },
  },
}))

let home: string

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'delorun-version-env-')))
  seen.env = undefined
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

describe('the version a command reads from its environment', () => {
  it('is this Delorun\'s own, not the one the starting process had', async () => {
    const inherited = delorunVersion() === '0.0.1' ? '0.0.2' : '0.0.1'
    await main(['status'], { env: { DELORUN_HOME: join(home, '.delorun'), DELORUN_VERSION: inherited, KEPT: 'yes' }, stdout: () => undefined, stderr: () => undefined })
    expect(seen.env?.DELORUN_VERSION).toBe(delorunVersion())
    expect(seen.env?.KEPT).toBe('yes')
  })
})
