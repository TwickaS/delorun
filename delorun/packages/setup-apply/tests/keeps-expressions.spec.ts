import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeMayAskAt } from '../src/pairing-row.ts'
import { setPatchRow } from '../src/patch-file.ts'
import { writePromptRows } from '../src/prompt-rows.ts'
import { readReachRowAt, REACH_OFF, writeReachRowAt } from '../src/reach-row.ts'
import { studioRow } from '../src/studio-row.ts'

/** The studio's row with the address the web app bundle computes, and a comment the person wrote. */
const COMPUTED = [
  '# Kept by hand.',
  '- id: webserver',
  '  config:',
  '    host: !!js ctx.webStartup.host ?? \'127.0.0.1\'',
  '',
].join('\n')

let directory: string
let path: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'delorun-keeps-expressions-'))
  path = join(directory, 'cordis.patch.yml')
  writeFileSync(path, COMPUTED)
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

describe('every setup writer of the profile patch', () => {
  it('keeps the studio\'s computed address an expression, and the person\'s comment, through every writer of another row', () => {
    writeReachRowAt(path, REACH_OFF)
    writeMayAskAt(path, 'window-only')
    writePromptRows(path, 'safer')
    const written = readFileSync(path, 'utf8')
    expect(written.startsWith(COMPUTED)).toBe(true)
    expect(written.split('\n- id: ').length).toBeGreaterThan(3)
    expect(readReachRowAt(path)).toEqual(REACH_OFF)
  })

  it('writes the studio\'s port with the concrete address setup chooses, keeping the comment', () => {
    setPatchRow(path, studioRow(4000))
    expect(readFileSync(path, 'utf8')).toBe('# Kept by hand.\n- id: webserver\n  config:\n    host: 127.0.0.1\n    port: 4000\n    compression: gzip\n    compressionLevel: 1\n    compressionThresholdBytes: 1024\n')
  })
})
