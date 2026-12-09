/**
 * `shake --channel` refuses production trust before anything runs: a keys folder that is not beside the channel, a
 * channel serving a preview or production root by its bytes or by the keys it lists, and a production signing key in
 * `--keys`. A channel signed for one run with that run's throwaway keys passes.
 */

import { createHash, type KeyObject } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { publicKeyEntry } from '@delorun/release-formats/sign/envelope'
import { PREVIEW_ROOT_KEY_IDS, PREVIEW_ROOTS } from '@delorun/release-formats/sign/pinned-roots'
import { rootFile, throwawayKeys, type Keys } from '@delorun/release/tests/sign/fixture'
import { cutChannelRefusal, cutRefusedTrust, type RefusedTrust } from '../src/cut-guard.ts'

const REPOSITORY = resolve(import.meta.dirname, '../../../..')
const PREVIEW_ROOT_2_FILE = join(REPOSITORY, 'delorun/apps/install/tests/preview-root-2.root.json')
const NOTHING: RefusedTrust = { roots: [], keys: [] }

const scratches: string[] = []
afterEach(() => { for (const scratch of scratches.splice(0)) rmSync(scratch, { recursive: true, force: true }) })

/**
 * A run folder as a release cut makes it: `channel/root/3.root.json` over throwaway keys, and `keys/` beside it.
 * @param keys - the run's keys.
 * @returns the run folder, its channel and its keys folder.
 */
function run(keys: Keys = throwawayKeys()): { readonly run: string, readonly channel: string, readonly keys: string, readonly root: Buffer } {
  const folder = mkdtempSync(join(tmpdir(), 'shake-cut-guard-'))
  scratches.push(folder)
  const channel = join(folder, 'channel')
  const keyFolder = join(folder, 'keys')
  mkdirSync(join(channel, 'root'), { recursive: true })
  mkdirSync(keyFolder, { mode: 0o700 })
  const root = rootFile(keys, { version: 3 }).bytes
  writeFileSync(join(channel, 'root', '3.root.json'), root)
  const pem = (key: KeyObject): string => key.export({ type: 'pkcs8', format: 'pem' }).toString()
  writeFileSync(join(keyFolder, 'timestamp.pem'), pem(keys.timestamp), { mode: 0o600 })
  writeFileSync(join(keyFolder, 'targets.pem'), pem(keys.targets), { mode: 0o600 })
  return { run: folder, channel, keys: keyFolder, root }
}

describe('shake --channel refuses production trust', () => {
  it('takes a channel signed for one run with the throwaway keys beside it', () => {
    const cut = run()
    expect(cutChannelRefusal(cut.channel, cut.keys, cutRefusedTrust(REPOSITORY))).toBeUndefined()
  })

  it('refuses a keys folder that is not beside the channel, a link to one included', () => {
    const cut = run()
    const elsewhere = run()
    expect(cutChannelRefusal(cut.channel, elsewhere.keys, NOTHING)).toMatch(/^--keys .* is not the folder beside --channel /u)
    const link = join(cut.run, 'linked-keys')
    symlinkSync(elsewhere.keys, link)
    expect(cutChannelRefusal(cut.channel, link, NOTHING)).toMatch(/is not the folder beside --channel/u)
    expect(cutChannelRefusal(cut.channel, cut.channel, NOTHING)).toMatch(/is not the folder beside --channel/u)
  })

  it('refuses a channel serving preview root 2, by its real bytes', () => {
    const cut = run()
    copyFileSync(PREVIEW_ROOT_2_FILE, join(cut.channel, 'root', '2.root.json'))
    expect(cutChannelRefusal(cut.channel, cut.keys, cutRefusedTrust(REPOSITORY))).toMatch(/2\.root\.json is preview root 2, which 0\.1\.0 preview launchers trust \(SHA-256 9a8bc638/u)
  })

  it('refuses both preview roots and the nightly\'s production roots by digest', () => {
    const digests = cutRefusedTrust(REPOSITORY).roots.map(root => root.sha256)
    for (const preview of PREVIEW_ROOTS) expect(digests).toContain(preview.sha256)
    expect(cutRefusedTrust(REPOSITORY).keys.map(key => key.keyid)).toContain(PREVIEW_ROOT_KEY_IDS.timestamp)
  })

  it('refuses a pinned root by its digest, and a root written differently that lists one of its keys', () => {
    const production = throwawayKeys()
    const pinned = run(production)
    const refused: RefusedTrust = { roots: [{ sha256: createHash('sha256').update(pinned.root).digest('hex'), what: 'the pinned root' }], keys: [{ keyid: publicKeyEntry(production.timestamp).keyid, what: 'the pinned timestamp key' }] }
    expect(cutChannelRefusal(pinned.channel, pinned.keys, refused)).toMatch(/3\.root\.json is the pinned root \(SHA-256 /u)
    // Other whitespace: another digest, the same keys.
    writeFileSync(join(pinned.channel, 'root', '3.root.json'), `${pinned.root.toString()}\n`)
    expect(cutChannelRefusal(pinned.channel, pinned.keys, refused)).toMatch(/3\.root\.json lists the pinned timestamp key \(key id [0-9a-f]{64}\) in /u)
  })

  it('refuses a production timestamp key in --keys under a throwaway root', () => {
    const production = throwawayKeys()
    const cut = run()
    writeFileSync(join(cut.keys, 'timestamp.pem'), production.timestamp.export({ type: 'pkcs8', format: 'pem' }).toString())
    const refused: RefusedTrust = { roots: [], keys: [{ keyid: publicKeyEntry(production.timestamp).keyid, what: 'the release root\'s timestamp key' }] }
    expect(cutChannelRefusal(cut.channel, cut.keys, refused)).toMatch(/keys\/timestamp\.pem is the release root's timestamp key \(key id [0-9a-f]{64}\); shake --channel takes only/u)
  })

  it('refuses a keys folder without a readable timestamp key, and a channel without roots', () => {
    const cut = run()
    writeFileSync(join(cut.keys, 'timestamp.pem'), 'not a key')
    expect(cutChannelRefusal(cut.channel, cut.keys, NOTHING)).toMatch(/timestamp\.pem does not read as a signing key/u)
    const empty = run()
    rmSync(join(empty.channel, 'root'), { recursive: true })
    expect(cutChannelRefusal(empty.channel, empty.keys, NOTHING)).toMatch(/serves no root under root\//u)
  })
})
