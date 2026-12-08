/**
 * The release root's key ceremony script: the online keys it makes and never prints, the draft of root 3 it writes
 * for the owner's offline root key, and the check of the signed root that refuses a root a preview root signed, a key
 * a preview root lists, a key that is not its public half's, and keys left at other modes. Every key is a throwaway one
 * made in the test; preview root 2's public file is the repository's copy.
 */
import { createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import { signEnvelope } from '@delorun/release-formats/sign/envelope'
import { toJsonValue } from '@delorun/release-formats/sign/json'
import { PREVIEW_ROOT_KEY_IDS } from '@delorun/release-formats/sign/pinned-roots'
import { readRoot } from '@delorun/release-formats/sign/verify'
import { checkReleaseRoot, draftReleaseRoot, generateOnlineKeys, main, ONLINE_KEYS, publicName } from '../scripts/key-ceremony.ts'
import { rootFile, throwawayKeys } from './sign/fixture.ts'
import { scratch } from './support.ts'

/** Preview root 2 as published, which the install spec keeps a copy of. */
const PREVIEW_ROOT_2 = new URL('../../install/tests/preview-root-2.root.json', import.meta.url)

/** The public keys of preview root 2, as the install spec's `preview-root-2-public.json` copies them. */
const ROOT_2_PUBLIC = JSON.parse(readFileSync(new URL('../../install/tests/preview-root-2-public.json', import.meta.url), 'utf8')) as {
  readonly keys: Readonly<Record<string, { readonly public: string }>>
}

const NOW = Math.floor(Date.now() / 1000)

/** A ceremony's folders and the owner's offline root key, made in a scratch directory. */
interface Ceremony {
  readonly keys: string
  readonly publics: string
  readonly rootKey: KeyObject
  readonly rootPub: string
  readonly previous: string
  readonly directory: string
}

function ceremony(test: TestContext): Ceremony {
  const directory = scratch(test, 'delorun-key-ceremony-')
  const keys = join(directory, 'signer', 'release-keys')
  const publics = join(directory, 'public')
  const rootKey = generateKeyPairSync('ed25519').privateKey
  const rootPub = join(directory, 'root.pub.pem')
  writeFileSync(rootPub, createPublicKey(rootKey).export({ format: 'pem', type: 'spki' }))
  const previous = join(directory, '2.root.json')
  copyFileSync(PREVIEW_ROOT_2, previous)
  return { keys, publics, rootKey, rootPub, previous, directory }
}

/**
 * Draft and sign root 3 as the owner does offline.
 * @param c - the ceremony.
 * @param signers - the keys that sign it; the root key alone by default.
 * @returns the signed root's path.
 */
function signedRoot(c: Ceremony, signers: readonly KeyObject[] = [c.rootKey]): string {
  const draft = draftReleaseRoot({ publics: c.publics, rootKey: c.rootPub, previous: c.previous, now: NOW })
  const path = join(c.directory, `3.root.${String(signers.length)}.json`)
  writeFileSync(path, `${JSON.stringify(signEnvelope({ signed: toJsonValue(draft), signatures: [] }, signers), undefined, 2)}\n`)
  return path
}

describe('key-ceremony generate', () => {
  it('makes the four online keys at mode 600 in a directory of mode 700, writes their public halves and prints only ids', (test) => {
    const c = ceremony(test)
    const lines: string[] = []
    expect(main(['generate', '--keys', c.keys, '--public', c.publics], line => lines.push(line))).toBe(0)
    expect(lstatSync(c.keys).mode & 0o777).toBe(0o700)
    expect(readdirSync(c.keys).sort()).toEqual(ONLINE_KEYS.map(key => key.file).sort())
    for (const key of ONLINE_KEYS) {
      expect(lstatSync(join(c.keys, key.file)).mode & 0o777).toBe(0o600)
      const privateText = readFileSync(join(c.keys, key.file), 'utf8')
      expect(privateText).toContain('PRIVATE KEY')
      expect(readFileSync(join(c.publics, publicName(key.file)), 'utf8')).toContain('PUBLIC KEY')
      // Not a line of the private key's body reaches the output.
      for (const body of privateText.split('\n').filter(line => line.length > 0 && !line.startsWith('-----'))) expect(lines.join('\n')).not.toContain(body)
    }
    expect(lines.join('\n')).not.toContain('PRIVATE KEY')
    expect(lines.filter(line => line.includes('key id'))).toHaveLength(4)
    expect(createPublicKey(readFileSync(join(c.keys, 'log-entry-ecdsa.pem'))).asymmetricKeyDetails?.namedCurve).toBe('prime256v1')
  })

  it('ceremony-refuses-replacing-a-key: never replaces a key or its public half, and writes nothing then', (test) => {
    const c = ceremony(test)
    generateOnlineKeys(c.keys, c.publics)
    const before = readFileSync(join(c.keys, 'targets.pem'))
    expect(() => generateOnlineKeys(c.keys, join(c.directory, 'public-2'))).toThrow('exists; the ceremony never replaces a key')
    expect(readFileSync(join(c.keys, 'targets.pem'))).toEqual(before)
  })

  it('ceremony-refuses-open-key-directory: refuses a key directory other accounts can enter, and public halves inside it', (test) => {
    const c = ceremony(test)
    mkdirSync(c.keys, { recursive: true, mode: 0o755 })
    chmodSync(c.keys, 0o755)
    expect(main(['generate', '--keys', c.keys, '--public', c.publics], () => undefined)).toBe(1)
    expect(readdirSync(c.keys)).toEqual([])
    chmodSync(c.keys, 0o700)
    expect(() => generateOnlineKeys(c.keys, join(c.keys, 'public'))).toThrow('lies inside it')
    expect(readdirSync(c.keys)).toEqual(['public'])
  })

  it('exits 2 for a wrong command line', () => {
    expect(main(['generate'], () => undefined)).toBe(2)
    expect(main(['sign'], () => undefined)).toBe(2)
    expect(main(['generate', '--nope', 'x'], () => undefined)).toBe(2)
  })
})

describe('key-ceremony draft and check', () => {
  it('drafts root 3 with the new keys, the ECDSA log-entry key first, and preview root 2\'s log and witnesses', (test) => {
    const c = ceremony(test)
    generateOnlineKeys(c.keys, c.publics)
    const draft = draftReleaseRoot({ publics: c.publics, rootKey: c.rootPub, previous: c.previous, now: NOW })
    const previous = readRoot(readFileSync(c.previous)).metadata
    expect(draft.version).toBe(3)
    expect(draft.log).toEqual(previous.log)
    expect(draft.witnesses).toEqual(previous.witnesses)
    expect(draft.logEntryKeys?.map(key => key.keyDetails)).toEqual(['PKIX_ECDSA_P256_SHA_256', 'PKIX_ED25519_PH'])
    expect(Object.keys(draft.keys).filter(keyid => Object.values(PREVIEW_ROOT_KEY_IDS).includes(keyid))).toEqual([])
  })

  it('ceremony-refuses-preview-key: refuses a draft whose root key is preview root 2\'s', (test) => {
    const c = ceremony(test)
    generateOnlineKeys(c.keys, c.publics)
    const raw = Buffer.from(ROOT_2_PUBLIC.keys[PREVIEW_ROOT_KEY_IDS.root]!.public, 'base64')
    const preview = join(c.directory, 'preview-root.pub.pem')
    writeFileSync(preview, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' }).export({ format: 'pem', type: 'spki' }))
    expect(() => draftReleaseRoot({ publics: c.publics, rootKey: preview, previous: c.previous, now: NOW })).toThrow('is a key of preview root 2')
  })

  it('passes a root 3 its own root key signed, and prints the values the digest commit writes', (test) => {
    const c = ceremony(test)
    generateOnlineKeys(c.keys, c.publics)
    const root = signedRoot(c)
    const checked = checkReleaseRoot({ root, publics: c.publics, rootKey: c.rootPub, previous: c.previous, keys: c.keys })
    expect(checked.version).toBe(3)
    const lines: string[] = []
    expect(main(['check', '--root', root, '--public', c.publics, '--root-key', c.rootPub, '--previous', c.previous, '--keys', c.keys], line => lines.push(line))).toBe(0)
    const text = lines.join('\n')
    expect(text).toContain(`sha256: '${checked.sha256}',`)
    expect(text).toContain(`| Release root 3, SHA-256 of \`3.root.json\` | \`${checked.sha256}\` |`)
    expect(text).toContain(`| Targets key id | \`${checked.keyids.targets}\` |`)
    expect(text).not.toContain('PRIVATE KEY')
  })

  it('ceremony-refuses-chained-root: refuses a root 3 that also verifies as the next root after the previous root', (test) => {
    const c = ceremony(test)
    generateOnlineKeys(c.keys, c.publics)
    // A stand-in root 2 whose root key the test holds, with preview root 2's log and witnesses, so a root 3 can chain from it.
    const published = readRoot(readFileSync(c.previous)).metadata
    const previousKeys = throwawayKeys()
    const previous = join(c.directory, 'stand-in-2.root.json')
    writeFileSync(previous, rootFile(previousKeys, { version: 2, log: published.log, witnesses: published.witnesses, ...published.logs === undefined ? {} : { logs: published.logs } }).bytes)
    const draft = draftReleaseRoot({ publics: c.publics, rootKey: c.rootPub, previous, now: NOW })
    const chained = join(c.directory, '3.root.chained.json')
    writeFileSync(chained, `${JSON.stringify(signEnvelope({ signed: toJsonValue(draft), signatures: [] }, [c.rootKey, previousKeys.root]), undefined, 2)}\n`)
    expect(() => checkReleaseRoot({ root: chained, publics: c.publics, rootKey: c.rootPub, previous })).toThrow('verifies as the next root')
    const alone = join(c.directory, '3.root.alone.json')
    writeFileSync(alone, `${JSON.stringify(signEnvelope({ signed: toJsonValue(draft), signatures: [] }, [c.rootKey]), undefined, 2)}\n`)
    expect(checkReleaseRoot({ root: alone, publics: c.publics, rootKey: c.rootPub, previous }).version).toBe(3)
  })

  it('ceremony-refuses-wrong-private-key: refuses a key directory whose key is not its public half\'s, or is left at another mode', (test) => {
    const c = ceremony(test)
    generateOnlineKeys(c.keys, c.publics)
    const root = signedRoot(c)
    const targets = join(c.keys, 'targets.pem')
    const original = readFileSync(targets)
    chmodSync(targets, 0o644)
    expect(() => checkReleaseRoot({ root, publics: c.publics, rootKey: c.rootPub, previous: c.previous, keys: c.keys })).toThrow('is not a file of mode 600')
    writeFileSync(targets, generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }))
    chmodSync(targets, 0o600)
    expect(() => checkReleaseRoot({ root, publics: c.publics, rootKey: c.rootPub, previous: c.previous, keys: c.keys })).toThrow('is not the key whose public half')
    writeFileSync(targets, original)
    expect(checkReleaseRoot({ root, publics: c.publics, rootKey: c.rootPub, previous: c.previous, keys: c.keys }).version).toBe(3)
  })

  it('ceremony-refuses-other-root-key: refuses a root signed by another key than the owner\'s, or listing another root key', (test) => {
    const c = ceremony(test)
    generateOnlineKeys(c.keys, c.publics)
    const stranger = generateKeyPairSync('ed25519').privateKey
    expect(() => checkReleaseRoot({ root: signedRoot(c, [stranger]), publics: c.publics, rootKey: c.rootPub, previous: c.previous })).toThrow()
    const otherPub = join(c.directory, 'other.pub.pem')
    writeFileSync(otherPub, createPublicKey(stranger).export({ format: 'pem', type: 'spki' }))
    expect(() => checkReleaseRoot({ root: signedRoot(c), publics: c.publics, rootKey: otherPub, previous: c.previous })).toThrow('root role')
  })
})
