/**
 * The key ceremony of the release root (A760): the online keys, the draft of root 3 for the owner's offline root key,
 * and the check of the signed root before anything is pinned to it.
 *
 * `tsx delorun/apps/release/scripts/key-ceremony.ts generate --keys <dir> --public <dir>`
 *
 * `tsx delorun/apps/release/scripts/key-ceremony.ts draft --public <dir> --root-key <root.pub.pem> --previous <2.root.json>
 * --out <3.root.draft.json>`
 *
 * `tsx delorun/apps/release/scripts/key-ceremony.ts check --root <3.root.json> --public <dir> --root-key <root.pub.pem>
 * --previous <2.root.json> [--keys <dir>]`
 *
 * `generate` runs as the `signer` account. It makes the four online keys, each a PKCS #8 PEM file of mode 600 in
 * `--keys`, a directory of mode 700 that this account owns and that it creates when it is absent: `targets.pem`,
 * `timestamp.pem` and `catalogue.pem` (Ed25519) and `log-entry-ecdsa.pem` (ECDSA P-256), the names `local-release.ts`
 * and `cut-rc.ts` read. It refuses a `--keys` of another mode or owner, a key file that exists, and a `--public` that is
 * `--keys` or lies inside it. It writes each public key to `--public` as `<name>.pub.pem` and prints each key's id. No
 * private key is printed, logged or passed on a command line, and it never replaces a file.
 *
 * `draft` writes the signed content of root 3 for `sign-root.ts` on the owner's offline computer: the root key from
 * `--root-key` (the public half of the key the owner made offline), the online keys' public halves from `--public`,
 * the ECDSA log-entry key first and the targets key as the Ed25519 log-entry key second, and the log, witnesses and
 * witness threshold of `--previous`, preview root 2, which the release log has not changed since. It refuses a key that
 * preview root 2 lists, a root key that is also an online key, and an `--out` that exists. Root 3 is signed by its own
 * root key alone (`sign-root.ts` without `--previous`), so it begins a new chain that no preview root leads to.
 *
 * `check` reads the root the owner signed and exits 0 only when it is version 3, verifies by its own root threshold and
 * not as the next root after `--previous`, names exactly the keys in `--root-key` and `--public` in their roles with
 * every threshold 1, lists the two log-entry keys in that order, keeps `--previous`'s log and witnesses, and lists no key
 * of preview root 2. With `--keys`, run as `signer`, it also checks that each private key there is the one its public
 * half names, at mode 600 in a directory of mode 700. It then prints the file's SHA-256 and key ids as the digest commit
 * writes them into `RELEASE_ROOT` (`@delorun/release-formats/sign/pinned-roots`) and the trust page.
 *
 * Exit 0 on success, 1 on a refusal, 2 for a wrong command line.
 *
 * @module key-ceremony
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import type { RootMetadata } from '@delorun/contract-release-manifest'
import { entryKeyId } from '@delorun/release-formats/log/entry-keys'
import { publicKeyEntry } from '@delorun/release-formats/sign/envelope'
import { canonicalJson, toJsonValue } from '@delorun/release-formats/sign/json'
import { PREVIEW_ROOT_KEY_IDS, RELEASE_ROOT, type PinnedRootKeyIds } from '@delorun/release-formats/sign/pinned-roots'
import { readRoot, walkRootChain } from '@delorun/release-formats/sign/verify'
import { draftRoot } from '../src/draft-root.ts'

/** An online key the ceremony makes, by its file name in `--keys`. */
interface OnlineKey {
  /** The file name in `--keys`; the public half is `<name without .pem>.pub.pem` in `--public`. */
  readonly file: string
  /** What the key signs, for the printed line. */
  readonly role: string
  /** Makes a new private key. */
  readonly make: () => KeyObject
  /** The key's id as root metadata lists it. */
  readonly keyid: (key: KeyObject) => string
}

const ed25519 = (): KeyObject => generateKeyPairSync('ed25519').privateKey
const p256 = (): KeyObject => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
const roleKeyId = (key: KeyObject): string => publicKeyEntry(createPublicKey(key)).keyid

/** The four online keys, in the order they are made and printed. */
export const ONLINE_KEYS: readonly OnlineKey[] = [
  { file: 'targets.pem', role: 'targets', make: ed25519, keyid: roleKeyId },
  { file: 'timestamp.pem', role: 'timestamp', make: ed25519, keyid: roleKeyId },
  { file: 'catalogue.pem', role: 'catalogue', make: ed25519, keyid: roleKeyId },
  { file: 'log-entry-ecdsa.pem', role: 'log-entry (ECDSA P-256)', make: p256, keyid: key => entryKeyId(createPublicKey(key)) },
]

/** The mode of the `--keys` directory. */
const KEYS_DIRECTORY_MODE = 0o700

/** The mode of each private key file. */
const KEY_FILE_MODE = 0o600

/**
 * The public file name of an online key.
 * @param file - the private key's file name.
 * @returns `<name>.pub.pem`.
 */
export function publicName(file: string): string {
  return file.replace(/\.pem$/u, '.pub.pem')
}

/**
 * Refuse a directory that is not this account's with exactly the given mode, or is a link.
 * @param path - the directory.
 * @param mode - the mode it must have.
 * @throws Error naming the path and what is wrong.
 */
function requireDirectory(path: string, mode: number): void {
  const stat = lstatSync(path)
  if (!stat.isDirectory()) throw new Error(`${path} is not a directory (a link is refused too)`)
  if (process.getuid !== undefined && stat.uid !== process.getuid()) throw new Error(`${path} belongs to uid ${String(stat.uid)}, not to this account`)
  if ((stat.mode & 0o777) !== mode) throw new Error(`${path} has mode ${(stat.mode & 0o777).toString(8)}, not ${mode.toString(8)}`)
}

/**
 * Whether one path is the other or lies inside it, by their real paths.
 * @param inner - the path that may lie inside.
 * @param outer - the directory.
 * @returns whether it does.
 */
function within(inner: string, outer: string): boolean {
  const path = relative(realpathSync(outer), realpathSync(inner))
  return path === '' || (!path.startsWith('..') && !isAbsolute(path))
}

/** One key the ceremony made or checked: its file and its id. */
export interface MadeKey {
  /** The private key's file name in `--keys`. */
  readonly file: string
  /** What it signs. */
  readonly role: string
  /** Its id as root metadata lists it. */
  readonly keyid: string
}

/**
 * Make the online keys.
 * @param keys - the directory of the private keys; created at mode 700 when absent.
 * @param publics - the directory the public halves are written to; created when absent.
 * @returns each key's file and id, in {@link ONLINE_KEYS} order.
 * @throws Error when `keys` is not this account's at mode 700, a key or public file exists, or `publics` is `keys` or
 *   lies inside it; nothing is written in those cases.
 */
export function generateOnlineKeys(keys: string, publics: string): MadeKey[] {
  if (!existsSync(keys)) mkdirSync(keys, { recursive: true, mode: KEYS_DIRECTORY_MODE })
  requireDirectory(keys, KEYS_DIRECTORY_MODE)
  if (!existsSync(publics)) mkdirSync(publics, { recursive: true, mode: 0o755 })
  if (within(publics, keys)) throw new Error(`--public ${publics} is --keys or lies inside it; the public halves go where other accounts may read them, never beside the private keys`)
  for (const key of ONLINE_KEYS) {
    for (const path of [join(keys, key.file), join(publics, publicName(key.file))]) {
      if (existsSync(path)) throw new Error(`${path} exists; the ceremony never replaces a key or its public half`)
    }
  }
  return ONLINE_KEYS.map((key) => {
    const made = key.make()
    const path = join(keys, key.file)
    writeFileSync(path, made.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: KEY_FILE_MODE })
    chmodSync(path, KEY_FILE_MODE)
    writeFileSync(join(publics, publicName(key.file)), createPublicKey(made).export({ format: 'pem', type: 'spki' }), { flag: 'wx', mode: 0o644 })
    return { file: key.file, role: key.role, keyid: key.keyid(made) }
  })
}

/**
 * Read a public key file, refusing one that holds a private key.
 * @param path - the PEM file.
 * @returns the public key.
 * @throws Error when the file holds a private key or no public key.
 */
function publicKeyFile(path: string): KeyObject {
  const text = readFileSync(path, 'utf8')
  if (text.includes('PRIVATE KEY')) throw new Error(`${path} holds a private key; pass its public half`)
  return createPublicKey(text)
}

/** The ids of every key preview root 2 lists, which root 3 must not list. */
const PREVIEW_KEY_IDS: ReadonlySet<string> = new Set(Object.values(PREVIEW_ROOT_KEY_IDS))

/** The key ids of root 3 as the public files name them. */
export type CeremonyKeyIds = PinnedRootKeyIds

/**
 * The key ids the public files name.
 * @param publics - the `--public` directory.
 * @param rootKey - the root key's public file.
 * @returns the ids, as `RELEASE_ROOT.keyids` lists them.
 * @throws Error when a file is missing, holds a private key, or is not of its kind.
 */
export function ceremonyKeyIds(publics: string, rootKey: string): CeremonyKeyIds {
  const key = (file: string): KeyObject => publicKeyFile(join(publics, publicName(file)))
  const targets = key('targets.pem')
  return {
    root: publicKeyEntry(publicKeyFile(rootKey)).keyid,
    targets: publicKeyEntry(targets).keyid,
    timestamp: publicKeyEntry(key('timestamp.pem')).keyid,
    catalogue: publicKeyEntry(key('catalogue.pem')).keyid,
    logEntryEd25519: entryKeyId(targets),
    logEntryEcdsa: entryKeyId(key('log-entry-ecdsa.pem')),
  }
}

/**
 * Refuse a set of key ids that reuses a preview key, or a root key that is an online key.
 * @param ids - root 3's key ids.
 * @throws Error naming the first such key.
 */
function refuseReusedKeys(ids: CeremonyKeyIds): void {
  for (const [name, keyid] of Object.entries(ids)) {
    if (PREVIEW_KEY_IDS.has(keyid)) throw new Error(`the ${name} key (key id ${keyid}) is a key of preview root 2; root 3 lists new keys only`)
  }
  const online = [ids.targets, ids.timestamp, ids.catalogue]
  if (online.includes(ids.root)) throw new Error(`the root key (key id ${ids.root}) is also an online key; the root key stays offline and signs root files only`)
  if (new Set(online).size !== online.length) throw new Error('two online roles name the same key')
}

/**
 * Compose root 3's draft.
 * @param request - the public files, the previous root and the time.
 * @param request.publics - the `--public` directory.
 * @param request.rootKey - the root key's public file.
 * @param request.previous - preview root 2's file, whose log and witnesses root 3 keeps.
 * @param request.now - the time in Unix seconds, the draft's `issued`.
 * @returns the draft.
 * @throws Error when a key is reused, a file does not read, or the draft is not root metadata.
 */
export function draftReleaseRoot(request: { readonly publics: string, readonly rootKey: string, readonly previous: string, readonly now: number }): RootMetadata {
  refuseReusedKeys(ceremonyKeyIds(request.publics, request.rootKey))
  const previous = readRoot(readFileSync(request.previous)).metadata
  const pub = (file: string): string => join(request.publics, publicName(file))
  return draftRoot([
    '--version', String(RELEASE_ROOT.version),
    '--root-key', request.rootKey,
    '--targets-key', pub('targets.pem'),
    '--timestamp-key', pub('timestamp.pem'),
    '--catalogue-key', pub('catalogue.pem'),
    '--log-origin', previous.log.origin,
    '--log-vkey', previous.log.vkey,
    ...previous.witnesses.keys.flatMap(witness => ['--witness', witness.vkey]),
    '--witness-threshold', String(previous.witnesses.threshold),
    '--log-entry-key', `PKIX_ECDSA_P256_SHA_256=${pub('log-entry-ecdsa.pem')}`,
    '--log-entry-key', `PKIX_ED25519_PH=${pub('targets.pem')}`,
  ], request.now)
}

/** What `check` proved of a signed root 3. */
export interface CheckedRoot {
  /** The SHA-256 of the root file's bytes. */
  readonly sha256: string
  /** Its version. */
  readonly version: number
  /** When it expires. */
  readonly expires: string
  /** Its key ids. */
  readonly keyids: CeremonyKeyIds
}

/**
 * Check the root the owner signed.
 * @param request - the signed root, the public files, the previous root and, when run as `signer`, the private keys.
 * @param request.root - the signed `3.root.json`.
 * @param request.publics - the `--public` directory.
 * @param request.rootKey - the root key's public file.
 * @param request.previous - preview root 2's file.
 * @param request.keys - the `--keys` directory, to prove each private key is its public half's.
 * @returns the root's digest, version, expiry and key ids.
 * @throws Error naming the first check that fails.
 */
export function checkReleaseRoot(request: { readonly root: string, readonly publics: string, readonly rootKey: string, readonly previous: string, readonly keys?: string }): CheckedRoot {
  const bytes = readFileSync(request.root)
  const [root] = walkRootChain([bytes])
  const metadata = root!.metadata
  if (metadata.version !== RELEASE_ROOT.version) throw new Error(`${request.root} is root version ${String(metadata.version)}, not ${String(RELEASE_ROOT.version)}`)
  const previousBytes = readFileSync(request.previous)
  const previous = readRoot(previousBytes).metadata
  let chains = true
  try {
    walkRootChain([previousBytes, bytes])
  } catch {
    chains = false
  }
  if (chains) throw new Error(`${request.root} verifies as the next root after ${request.previous}: a preview root's key signed it, so preview installs would follow it; root 3 is signed by its own root key alone`)
  const ids = ceremonyKeyIds(request.publics, request.rootKey)
  refuseReusedKeys(ids)
  const same = (what: string, actual: unknown, expected: unknown): void => {
    const json = (value: unknown): string => value === undefined || value === null ? 'null' : canonicalJson(toJsonValue(value as object))
    const [a, b] = [json(actual), json(expected)]
    if (a !== b) throw new Error(`${request.root}'s ${what} is ${a}, not ${b}`)
  }
  same('root role', metadata.roles.root, { keyids: [ids.root], threshold: 1 })
  same('targets role', metadata.roles.targets, { keys: [{ keyid: ids.targets, status: 'active' }], threshold: 1 })
  same('timestamp role', metadata.roles.timestamp, { keyids: [ids.timestamp], threshold: 1 })
  same('catalogue role', metadata.roles.catalogue, { keyids: [ids.catalogue], threshold: 1 })
  same('keys', Object.keys(metadata.keys).sort(), [ids.root, ids.targets, ids.timestamp, ids.catalogue].sort())
  const entries = (metadata.logEntryKeys ?? []).map(key => ({ keyDetails: key.keyDetails, keyid: createHash('sha256').update(Buffer.from(key.public, 'base64')).digest('hex'), status: key.status }))
  same('logEntryKeys', entries, [
    { keyDetails: 'PKIX_ECDSA_P256_SHA_256', keyid: ids.logEntryEcdsa, status: 'active' },
    { keyDetails: 'PKIX_ED25519_PH', keyid: ids.logEntryEd25519, status: 'active' },
  ])
  same('log', metadata.log, previous.log)
  same('logs', metadata.logs, [{ origin: previous.log.origin, vkey: previous.log.vkey }])
  same('witnesses', metadata.witnesses, previous.witnesses)
  if (request.keys !== undefined) checkPrivateKeys(request.keys, ids)
  return { sha256: root!.sha256, version: metadata.version, expires: metadata.expires, keyids: ids }
}

/**
 * Prove each private key in `--keys` is the one its public half names, and that the files keep their modes.
 * @param keys - the `--keys` directory.
 * @param ids - the ids the public files name.
 * @throws Error naming the first key that differs or whose file or directory has another mode.
 */
function checkPrivateKeys(keys: string, ids: CeremonyKeyIds): void {
  requireDirectory(keys, KEYS_DIRECTORY_MODE)
  const expected: Record<string, string> = { 'targets.pem': ids.targets, 'timestamp.pem': ids.timestamp, 'catalogue.pem': ids.catalogue, 'log-entry-ecdsa.pem': ids.logEntryEcdsa }
  for (const key of ONLINE_KEYS) {
    const path = join(keys, key.file)
    const stat = lstatSync(path)
    if (!stat.isFile() || (stat.mode & 0o777) !== KEY_FILE_MODE) throw new Error(`${path} is not a file of mode 600`)
    if (key.keyid(createPrivateKey(readFileSync(path))) !== expected[key.file]) throw new Error(`${path} is not the key whose public half ${publicName(key.file)} is`)
  }
}

/**
 * The lines the digest commit writes: `RELEASE_ROOT` and the trust page's rows.
 * @param checked - what `check` proved.
 * @returns the text to print.
 */
export function digestCommitText(checked: CheckedRoot): string {
  const { keyids } = checked
  return [
    `release root ${String(checked.version)}: SHA-256 ${checked.sha256}, expires ${checked.expires}`,
    '',
    'RELEASE_ROOT in delorun/packages/release-formats/src/sign/pinned-roots.ts:',
    `  version: ${String(checked.version)},`,
    `  sha256: '${checked.sha256}',`,
    ...(['root', 'targets', 'timestamp', 'catalogue', 'logEntryEd25519', 'logEntryEcdsa'] as const).map(name => `    ${name}: '${keyids[name]}',`),
    '',
    'The trust page rows (delorun/docs/guide/safety-and-updates/trust.md):',
    `| Release root ${String(checked.version)}, SHA-256 of \`${String(checked.version)}.root.json\` | \`${checked.sha256}\` |`,
    `| Log-entry key (ECDSA P-256), SHA-256 of its DER public key | \`${keyids.logEntryEcdsa}\` |`,
    `| Root key id | \`${keyids.root}\` |`,
    `| Targets key id | \`${keyids.targets}\` |`,
    `| Timestamp key id | \`${keyids.timestamp}\` |`,
    `| Catalogue key id | \`${keyids.catalogue}\` |`,
  ].join('\n')
}

/**
 * Run the command line.
 * @param argv - the arguments after the script.
 * @param out - where lines are printed.
 * @param now - the time in Unix seconds.
 * @returns the exit code.
 */
export function main(argv: readonly string[], out: (line: string) => void = console.log, now: number = Math.floor(Date.now() / 1000)): number {
  const [command, ...rest] = argv
  let values: Record<string, string | undefined>
  try {
    values = parseArgs({ args: rest, strict: true, options: { 'keys': { type: 'string' }, 'public': { type: 'string' }, 'root-key': { type: 'string' }, 'previous': { type: 'string' }, 'out': { type: 'string' }, 'root': { type: 'string' } } }).values
  } catch (error) {
    out(`key-ceremony: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  const need = (...names: string[]): string[] => {
    const missing = names.filter(name => values[name] === undefined)
    if (missing.length > 0) throw new UsageError(`${String(command)} needs ${missing.map(name => `--${name}`).join(', ')}`)
    return names.map(name => resolve(values[name]!))
  }
  try {
    switch (command) {
      case 'generate': {
        const [keys, publics] = need('keys', 'public')
        for (const made of generateOnlineKeys(keys!, publics!)) out(`key-ceremony: made ${made.file} (${made.role}), key id ${made.keyid}; its public half is ${join(publics!, publicName(made.file))}`)
        out(`key-ceremony: the private keys are in ${keys!}, mode 700, each file mode 600; nothing printed here is secret`)
        return 0
      }
      case 'draft': {
        const [publics, rootKey, previous, file] = need('public', 'root-key', 'previous', 'out')
        const draft = draftReleaseRoot({ publics: publics!, rootKey: rootKey!, previous: previous!, now })
        writeFileSync(file!, `${JSON.stringify(toJsonValue(draft), undefined, 2)}\n`, { flag: 'wx', mode: 0o644 })
        out(`key-ceremony: wrote the draft of root ${String(draft.version)}, expiring ${draft.expires}, to ${file!}; sign it offline with sign-root.ts --draft ${file!} --key <root.pem> --out ${String(draft.version)}.root.json, with no --previous`)
        return 0
      }
      case 'check': {
        const [root, publics, rootKey, previous] = need('root', 'public', 'root-key', 'previous')
        const checked = checkReleaseRoot({ root: root!, publics: publics!, rootKey: rootKey!, previous: previous!, ...values.keys === undefined ? {} : { keys: resolve(values.keys) } })
        out(`key-ceremony: ${root!} passed every check${values.keys === undefined ? '' : ', and each private key in --keys is its public half\'s'}`)
        out(digestCommitText(checked))
        return 0
      }
      default:
        throw new UsageError('the command is generate, draft or check')
    }
  } catch (error) {
    out(`key-ceremony: ${error instanceof Error ? error.message : String(error)}`)
    return error instanceof UsageError ? 2 : 1
  }
}

/** A wrong command line, which exits 2. */
class UsageError extends Error {}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2))
}
