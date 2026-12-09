/**
 * A derived release carries the base closure's packs: the archives byte for byte under the derived version's names,
 * and a packs file naming that version and those archives, which reads as a packs file.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildPackArchive } from '@delorun/release-formats/packs/archive'
import { readEnvelope } from '@delorun/release-formats/sign/schemas'
import { carryPacks } from '../src/fixtures/closure.ts'

const scratches: string[] = []
afterEach(() => {
  for (const scratch of scratches.splice(0)) rmSync(scratch, { recursive: true, force: true })
})

/**
 * A base closure directory holding one pack and its packs file.
 * @param archiveName - the name the packs file gives the pack's archive.
 * @returns the directory and the archive's bytes.
 */
async function baseWithPack(archiveName = 'delorun-0.0.0-bench.0-pack-demo.any.tar.gz'): Promise<{ readonly directory: string, readonly bytes: Buffer }> {
  const directory = mkdtempSync(join(tmpdir(), 'shake-packs-'))
  scratches.push(directory)
  const built = await buildPackArchive(archiveName, [{ path: 'package.json', mode: '0644', data: Buffer.from('{}') }], 1_800_000_000)
  const signed = { schema: 'delorun.release-packs/1', version: '0.0.0-bench.0', manifest: '0'.repeat(64), packs: [{ name: 'demo', version: '1.0.0', experimental: false, variants: { any: { ...built.variant, external: [], peers: [] } } }] }
  writeFileSync(join(directory, 'delorun-0.0.0-bench.0.packs.json'), `${JSON.stringify({ signed, signatures: [] }, undefined, 2)}\n`)
  writeFileSync(join(directory, archiveName), built.bytes)
  return { directory, bytes: built.bytes }
}

describe('a derived release\'s packs', () => {
  it('are the base\'s archives under the derived version, named by a packs file of that version', async () => {
    const base = await baseWithPack()
    const out = join(base.directory, 'derived')
    mkdirSync(out)
    carryPacks({ directory: base.directory, version: '0.0.0-bench.0' }, '0.5.0', out)
    expect(readFileSync(join(out, 'delorun-0.5.0-pack-demo.any.tar.gz')).equals(base.bytes)).toBe(true)
    const { signed } = readEnvelope('packs', readFileSync(join(out, 'delorun-0.5.0.packs.json')))
    expect(signed.version).toBe('0.5.0')
    expect(signed.packs.map(pack => pack.variants.any?.archive.name)).toEqual(['delorun-0.5.0-pack-demo.any.tar.gz'])
  })

  it('are none when the base has no packs file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'shake-packs-'))
    scratches.push(directory)
    carryPacks({ directory, version: '0.0.0-bench.0' }, '0.5.0', directory)
    expect(() => readFileSync(join(directory, 'delorun-0.5.0.packs.json'))).toThrow()
  })

  it('refuses a packs file that names an archive of another release', async () => {
    const base = await baseWithPack('delorun-9.9.9-pack-demo.any.tar.gz')
    expect(() => { carryPacks({ directory: base.directory, version: '0.0.0-bench.0' }, '0.5.0', base.directory) }).toThrow(/not one of 0\.0\.0-bench\.0's/u)
  })
})
