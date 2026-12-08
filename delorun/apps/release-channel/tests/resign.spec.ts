/**
 * The timestamp re-signing: the next version continues the current one with the same channel entries, `issued` an
 * hour back and the contract's lifetime, and refuses, writing nothing, what does not verify.
 */
import { createHash, generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { TIMESTAMP_LIFETIME_SECONDS } from '@delorun/contract-release-manifest'
import { readEnvelope } from '@delorun/release-formats/sign/schemas'
import { publicKeyEntry, signEnvelope } from '@delorun/release-formats/sign/envelope'
import { toJsonValue } from '@delorun/release-formats/sign/json'
import { RELEASE_ROOT, ROOT_DIGEST_PLACEHOLDER, type PinnedRoot } from '@delorun/release-formats/sign/pinned-roots'
import { rootFile, throwawayKeys, type Keys } from '@delorun/release/tests/sign/fixture'
import { trustRootChain, verifyTimestamp } from '@delorun/release-formats/sign/verify'
import { newestRoot, resignTimestamp, timestampKey } from '../src/resign-core.ts'
import { FIRST, MemoryMark, signedChannel, storeWith } from './support.ts'

const DAY = 86_400

describe('timestamp re-signing', () => {
  it('writes version + 1 with the same channels, issued an hour before now and the contract lifetime', async () => {
    const channel = signedChannel()
    const store = storeWith(channel)
    const now = FIRST + DAY
    const result = await resignTimestamp({ store, mark: new MemoryMark(), key: channel.keys.timestamp, now })
    expect(result).toMatchObject({ outcome: 'resigned', version: 2 })
    const bytes = store.objects.get('timestamp.json')!.bytes
    const written = readEnvelope('timestamp', bytes).signed
    expect(written.channels).toEqual(channel.timestamp.metadata.channels)
    expect(written.root).toEqual(channel.timestamp.metadata.root)
    expect(Date.parse(written.issued) / 1000).toBe(now - 3600)
    expect(Date.parse(written.expires) / 1000 - Date.parse(written.issued) / 1000).toBe(TIMESTAMP_LIFETIME_SECONDS)
    const root = trustRootChain([channel.rootBytes], now).at(-1)!
    expect(verifyTimestamp(root, bytes, now).version).toBe(2)
  })

  it('continues a timestamp that expired while the schedule was down', async () => {
    const channel = signedChannel()
    const store = storeWith(channel)
    const result = await resignTimestamp({ store, mark: new MemoryMark(), key: channel.keys.timestamp, now: FIRST + 10 * DAY })
    expect(result).toMatchObject({ outcome: 'resigned', version: 2 })
  })

  it('refuses a root whose timestamp threshold is above 1, before it writes', async () => {
    const channel = signedChannel()
    const trusted = trustRootChain([channel.rootBytes], FIRST).at(-1)!.metadata
    const second = publicKeyEntry(generateKeyPairSync('ed25519').privateKey)
    const { bytes } = rootFile(channel.keys, { keys: { ...trusted.keys, [second.keyid]: second.entry }, roles: { ...trusted.roles, timestamp: { keyids: [...trusted.roles.timestamp.keyids, second.keyid], threshold: 2 } } })
    const store = storeWith({ ...channel, rootBytes: bytes })
    await expect(resignTimestamp({ store, mark: new MemoryMark(), key: channel.keys.timestamp, now: FIRST + DAY })).rejects.toThrow(/requires 2 timestamp signatures/u)
    expect(store.writes).toEqual([])
  })

  it('refuses a current timestamp signed by another key and writes nothing', async () => {
    const channel = signedChannel({ signer: generateKeyPairSync('ed25519').privateKey })
    const store = storeWith(channel)
    await expect(resignTimestamp({ store, mark: new MemoryMark(), key: channel.keys.timestamp, now: FIRST + DAY })).rejects.toThrow(/timestamp/u)
    expect(store.writes).toEqual([])
  })

  it('refuses a current timestamp whose lifetime is not the contract lifetime', async () => {
    const channel = signedChannel({ lifetime: 100 })
    const store = storeWith(channel)
    await expect(resignTimestamp({ store, mark: new MemoryMark(), key: channel.keys.timestamp, now: FIRST + 60 })).rejects.toThrow(/exactly/u)
    expect(store.writes).toEqual([])
  })

  it('refuses a key that is not a timestamp key of the root, before it writes', async () => {
    const channel = signedChannel()
    const store = storeWith(channel)
    await expect(resignTimestamp({ store, mark: new MemoryMark(), key: generateKeyPairSync('ed25519').privateKey, now: FIRST + DAY })).rejects.toThrow(/timestamp/u)
    expect(store.writes).toEqual([])
  })

  it('refuses when the bucket holds no timestamp or no root', async () => {
    const channel = signedChannel()
    const store = storeWith(channel)
    store.objects.delete('root/1.root.json')
    await expect(resignTimestamp({ store, mark: new MemoryMark(), key: channel.keys.timestamp, now: FIRST })).rejects.toThrow(/no root/u)
    store.objects.delete('timestamp.json')
    await expect(resignTimestamp({ store, mark: new MemoryMark(), key: channel.keys.timestamp, now: FIRST })).rejects.toThrow(/no timestamp\.json/u)
  })

  it('leaves a racing publish in place and reports the race', async () => {
    const channel = signedChannel()
    const store = storeWith(channel)
    const racing = Buffer.from('published by a release')
    store.beforeWrite = key => { if (key === 'timestamp.json') store.force(key, racing) }
    const result = await resignTimestamp({ store, mark: new MemoryMark(), key: channel.keys.timestamp, now: FIRST + DAY })
    expect(result).toEqual({ outcome: 'raced' })
    expect(store.objects.get('timestamp.json')!.bytes).toEqual(racing)
  })

  it('refuses a bucket rolled back below the high-water mark and writes nothing', async () => {
    const channel = signedChannel({ version: 3 })
    const store = storeWith(channel)
    const mark = new MemoryMark()
    mark.value = { version: 9, channels: { stable: '0.1.0', beta: '0.1.0' } }
    await expect(resignTimestamp({ store, mark, key: channel.keys.timestamp, now: FIRST + DAY })).rejects.toThrow(/below the re-signer's high-water mark 9.*rolled back/u)
    expect(store.writes).toEqual([])
    expect(mark.writes).toEqual([])
  })

  it('refuses a channel that names a lower release than the mark', async () => {
    const channel = signedChannel()
    const store = storeWith(channel)
    const mark = new MemoryMark()
    mark.value = { version: 1, channels: { stable: '0.2.0', beta: '0.1.0' } }
    await expect(resignTimestamp({ store, mark, key: channel.keys.timestamp, now: FIRST + DAY })).rejects.toThrow(/stable release 0\.1\.0, below .* 0\.2\.0/u)
    expect(store.writes).toEqual([])
  })

  it('records the mark after a write, learns a higher published version, and accepts the version it wrote', async () => {
    const channel = signedChannel({ version: 5 })
    const store = storeWith(channel)
    const mark = new MemoryMark()
    mark.value = { version: 2, channels: { stable: '0.1.0', beta: '0.1.0' } }
    await resignTimestamp({ store, mark, key: channel.keys.timestamp, now: FIRST + DAY })
    expect(mark.value).toEqual({ version: 6, channels: { stable: '0.1.0', beta: '0.1.0' } })
    await resignTimestamp({ store, mark, key: channel.keys.timestamp, now: FIRST + 2 * DAY })
    expect(mark.value.version).toBe(7)
  })

  it('does not move the mark when a publish wins the race', async () => {
    const channel = signedChannel()
    const store = storeWith(channel)
    const mark = new MemoryMark()
    store.beforeWrite = key => { if (key === 'timestamp.json') store.force(key, Buffer.from('published')) }
    expect(await resignTimestamp({ store, mark, key: channel.keys.timestamp, now: FIRST + DAY })).toEqual({ outcome: 'raced' })
    expect(mark.writes).toEqual([])
  })

  it('re-signs a current timestamp with a channel key it does not know, keeping that key byte-identical', async () => {
    const channel = signedChannel({ extra: { nightly: { release: '0.2.0-nightly.1' } } })
    const store = storeWith(channel)
    await resignTimestamp({ store, mark: new MemoryMark(), key: channel.keys.timestamp, now: FIRST + DAY })
    const after = JSON.parse(Buffer.from(store.objects.get('timestamp.json')!.bytes).toString()).signed
    const before = JSON.parse(Buffer.from(channel.timestamp.bytes).toString()).signed
    expect(JSON.stringify(after.nightly ?? after.channels)).toBe(JSON.stringify(before.nightly ?? before.channels))
    expect(Object.keys(after)).toEqual(Object.keys(before))
  })

  it('re-signs from the signed JSON: every field but version, issued and expires is byte-identical', async () => {
    const channel = signedChannel()
    const store = storeWith(channel)
    await resignTimestamp({ store, mark: new MemoryMark(), key: channel.keys.timestamp, now: FIRST + DAY })
    const before = JSON.parse(Buffer.from(channel.timestamp.bytes).toString()).signed
    const after = JSON.parse(Buffer.from(store.objects.get('timestamp.json')!.bytes).toString()).signed
    expect(JSON.stringify(after.channels)).toBe(JSON.stringify(before.channels))
    expect(Object.keys(after)).toEqual(Object.keys(before))
    const { version, issued, expires, ...rest } = after
    const { version: _version, issued: _issued, expires: _expires, ...beforeRest } = before
    expect(JSON.stringify(rest)).toBe(JSON.stringify(beforeRest))
    expect([version, issued === before.issued, expires === before.expires]).toEqual([2, false, false])
  })

  it('reads the timestamp key as an Ed25519 PEM and refuses anything else', () => {
    const pem = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
    expect(timestampKey(pem).asymmetricKeyType).toBe('ed25519')
    expect(() => timestampKey(undefined)).toThrow(/not set/u)
    expect(() => timestampKey(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString())).toThrow(/Ed25519/u)
  })
})

describe('the root chain the Worker walks', () => {
  /** Preview roots 1 and 2 over one set of keys, and a release root 3 that its own new root key alone signs. */
  function rotatedBucket() {
    const preview = signedChannel()
    const two = rootFile(preview.keys, { version: 2 })
    const release = throwawayKeys()
    const three = rootFile(release, { version: 3 })
    const store = storeWith(preview)
    store.force('root/2.root.json', two.bytes)
    store.force('root/3.root.json', three.bytes)
    const pinned: PinnedRoot = { version: 3, sha256: createHash('sha256').update(three.bytes).digest('hex'), keyids: RELEASE_ROOT.keyids }
    return { preview, release, three, store, pinned }
  }

  /** A timestamp under root 3, signed by its timestamp key. */
  function underThree(release: Keys, threeBytes: Buffer, version: number): Buffer {
    const root = trustRootChain([threeBytes], FIRST).at(-1)!
    const metadata = { ...signedChannel({ keys: release }).timestamp.metadata, version, root: { version: 3, sha256: root.sha256 } }
    return Buffer.from(`${JSON.stringify(signEnvelope({ signed: toJsonValue(metadata), signatures: [] }, [release.timestamp]), undefined, 2)}\n`)
  }

  it('worker-anchors-at-pinned-root: walks from the pinned root 3, which no preview root signed, and re-signs under it', async () => {
    const { release, three, store, pinned } = rotatedBucket()
    expect((await newestRoot(store, pinned)).metadata.version).toBe(3)
    store.force('timestamp.json', underThree(release, three.bytes, 41))
    const result = await resignTimestamp({ store, mark: new MemoryMark(), key: release.timestamp, now: FIRST + DAY, pinned })
    expect(result).toMatchObject({ outcome: 'resigned', version: 42 })
  })

  it('walks from the first root, as before, while the bucket does not hold the pinned root or the pin is the placeholder', async () => {
    const { store, pinned } = rotatedBucket()
    store.objects.delete('root/3.root.json')
    expect((await newestRoot(store, pinned)).metadata.version).toBe(2)
    const placeholder: PinnedRoot = { ...pinned, sha256: ROOT_DIGEST_PLACEHOLDER }
    expect((await newestRoot(store, placeholder)).metadata.version).toBe(2)
  })

  it('worker-refuses-unchained-root-3: refuses a root 3 that does not chain from root 2 when it is not pinned, and writes nothing', async () => {
    const { preview, store, pinned } = rotatedBucket()
    const placeholder: PinnedRoot = { ...pinned, sha256: ROOT_DIGEST_PLACEHOLDER }
    await expect(newestRoot(store, placeholder)).rejects.toThrow()
    await expect(resignTimestamp({ store, mark: new MemoryMark(), key: preview.keys.timestamp, now: FIRST + DAY, pinned: placeholder })).rejects.toThrow()
    expect(store.writes).toEqual([])
  })

  it('worker-refuses-other-root-3: refuses a root 3 in the bucket that is not the pinned file', async () => {
    const { store, pinned } = rotatedBucket()
    store.force('root/3.root.json', rootFile(throwawayKeys(), { version: 3 }).bytes)
    await expect(newestRoot(store, pinned)).rejects.toThrow('not the pinned release root')
  })

  it('worker-refuses-unchained-root-4: refuses a root 4 that root 3\'s root key did not sign', async () => {
    const { store, pinned } = rotatedBucket()
    store.force('root/4.root.json', rootFile(throwawayKeys(), { version: 4 }).bytes)
    await expect(newestRoot(store, pinned)).rejects.toThrow()
  })

  it('worker-refuses-preview-timestamp: refuses to re-sign a timestamp still under preview root 2 once root 3 is pinned and served', async () => {
    const { preview, release, store, pinned } = rotatedBucket()
    const two = trustRootChain([preview.rootBytes, store.objects.get('root/2.root.json')!.bytes], FIRST).at(-1)!
    const metadata = { ...preview.timestamp.metadata, root: { version: 2, sha256: two.sha256 } }
    store.force('timestamp.json', Buffer.from(`${JSON.stringify(signEnvelope({ signed: toJsonValue(metadata), signatures: [] }, [preview.keys.timestamp]), undefined, 2)}\n`))
    for (const key of [preview.keys.timestamp, release.timestamp]) {
      await expect(resignTimestamp({ store, mark: new MemoryMark(), key, now: FIRST + DAY, pinned })).rejects.toThrow()
    }
    expect(store.writes).toEqual([])
  })
})
