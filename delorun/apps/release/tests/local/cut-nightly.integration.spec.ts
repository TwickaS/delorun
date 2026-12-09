/**
 * The `cut-nightly.ts` command line, version rule, plan and refusals: a nightly is `1.0.0-nightly.<n>` and nothing
 * else, the next one is one above the highest in the channel folder and the signer state, a repeat, a gap and a channel
 * that holds anything but nightlies are refused, and the plan has no changelog, notes-assembly or tagging step. Before
 * anything runs, a signer state of a preview or candidate, an unreadable state, the release root and preview root 2, a root that
 * lists any of its keys and a signing key that is one, a production root, `--artifacts existing` and
 * `--allow-builder-paths` are refused; `--closures-from` is refused at the tree check unless it names the closure this
 * command built and stamped at the checked commit. Git, the log probe, the closure build and the signing are stood in.
 */
import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { describe, expect, it, vi, type TestContext } from 'vitest'
import { RELEASE_SCHEMAS } from '@delorun/contract-release-manifest'
import { PREVIEW_ROOT_KEY_IDS, PREVIEW_ROOTS, RELEASE_ROOT, ROOT_DIGEST_PLACEHOLDER, type PinnedRoot } from '@delorun/release-formats/sign/pinned-roots'

/** The SHA-256 of preview root 2's file, which 0.1.0 preview launchers pin. */
const PREVIEW_ROOT_SHA256 = PREVIEW_ROOTS.find(root => root.version === 2)!.sha256
import { entryKeyId } from '@delorun/release-formats/log/entry-keys'
import { publicKeyEntry } from '@delorun/release-formats/sign/envelope'
import { createRecord } from '../../src/closure/build-root.ts'
import { PRODUCTION_KEYS_PATH, PRODUCTION_KEYS_SCHEMA } from '../../src/local/production-keys.ts'
import { builtClosureDirectory, closureStampPath, cutNightly, main, reverifyNightly, stateLockPath, unverifiedPath, nextNightly, nightlyNumber, nightlyRefusal, nightlyRefusedKeys, nightlyRefusedRoots, nightlyReleaseArgs, nightlySteps, parseNightlyArgs, printNightlyPlan, readClosureStamp, refusedKeyProblem, refusedRootProblem, type NightlyDeps, type RefusedKey, type RefusedRoot } from '../../scripts/cut-nightly.ts'
import { PUBLIC_LOG } from '../../scripts/cut-rc.ts'
import { rootFile, throwawayKeys, type Keys } from '../sign/fixture.ts'
import { REPO, scratch } from '../support.ts'
import { keyFile } from './support.ts'

const BASE = ['--version', '1.0.0-nightly.3', '--channel', '/n/channel', '--state', '/k/state.json', '--keys', '/k', '--root', '/k/1.root.json', '--commit', 'abc123']

/** The public keys of release root 2, as the install spec's `preview-root-2-public.json` copies them from `2.root.json`. */
const ROOT_2_PUBLIC = JSON.parse(readFileSync(new URL('../../../install/tests/preview-root-2-public.json', import.meta.url), 'utf8')) as {
  readonly keys: Readonly<Record<string, { readonly public: string }>>
  readonly logEntryKeys: ReadonlyArray<{ readonly keyDetails: string, readonly public: string }>
}

/** Each key root 2 lists, with how the refusal names it and, for a log-entry key, its type. */
const PREVIEW_KEYS: ReadonlyArray<{ readonly id: keyof typeof PREVIEW_ROOT_KEY_IDS, readonly what: string, readonly logEntry?: string }> = [
  { id: 'root', what: 'preview root 2\'s root key' },
  { id: 'targets', what: 'preview root 2\'s active targets key' },
  { id: 'timestamp', what: 'preview root 2\'s timestamp key' },
  { id: 'catalogue', what: 'preview root 2\'s catalogue key' },
  { id: 'logEntryEd25519', what: 'preview root 2\'s targets key as an Ed25519 log-entry key', logEntry: 'PKIX_ED25519_PH' },
  { id: 'logEntryEcdsa', what: 'preview root 2\'s ECDSA P-256 log-entry key', logEntry: 'PKIX_ECDSA_P256_SHA_256' },
]

/** The commit the stand-in git resolves `--commit` to by default. */
const RESOLVED = 'a'.repeat(40)

/** A scratch nightly setup with stand-ins for every command, and a `cut` that runs `cutNightly` against it. */
interface Harness {
  readonly keys: string
  /** The throwaway keys `keys` holds the targets and timestamp keys of, and `root` lists. */
  readonly trusted: Keys
  readonly root: string
  readonly state: string
  readonly work: string
  readonly repository: string
  readonly lines: string[]
  /** Each command run, as `git <subcommand>` or `tsx <script file name>`. */
  readonly ran: string[]
  /** The arguments of each `build-closure.ts` and `local-release.ts` run, by script file name. */
  readonly args: Array<{ readonly script: string, readonly args: readonly string[] }>
  /**
   * Cut `1.0.0-nightly.1` (or `version`), with the stand-in git resolving `--commit main` to `commit`; the stand-in
   * signing always fails, so no cut reaches the verification. `--first` is passed while the signer state does not
   * exist, unless `first` says otherwise; the refused roots are the scratch repository's and the refused keys the
   * release root's and preview root 2's, unless `refusedRoots` or `refusedKeys` names others.
   */
  cut(extra?: readonly string[], options?: CutOptions): Promise<number>
}

/** How {@link Harness.cut} runs one cut. */
interface CutOptions {
  readonly commit?: string
  readonly version?: string
  readonly first?: boolean
  readonly refusedRoots?: readonly RefusedRoot[]
  readonly refusedKeys?: readonly RefusedKey[]
  /** Awaited before the cut's first command runs, to hold a cut at its first step. */
  readonly beforeRun?: () => Promise<void>
}

/**
 * Make a scratch setup: throwaway targets and timestamp key files, a root over the throwaway keys, a repository holding
 * an empty production-keys registry, no signer state and no channel folder.
 * @param test - the running test.
 * @returns the harness.
 */
function harness(test: TestContext): Harness {
  const directory = scratch(test)
  const keys = join(directory, 'keys')
  mkdirSync(keys)
  const trusted = throwawayKeys()
  keyFile(keys, 'targets.pem', trusted.targets)
  keyFile(keys, 'timestamp.pem', trusted.timestamp)
  const root = join(keys, '1.root.json')
  writeFileSync(root, rootFile(trusted).bytes)
  const repository = join(directory, 'repository')
  mkdirSync(dirname(join(repository, PRODUCTION_KEYS_PATH)), { recursive: true })
  writeFileSync(join(repository, PRODUCTION_KEYS_PATH), registry([]))
  const state = join(keys, 'state.json')
  const work = join(directory, 'work')
  const lines: string[] = []
  const ran: string[] = []
  const args: Array<{ readonly script: string, readonly args: readonly string[] }> = []
  const cut = async (extra: readonly string[] = [], options: CutOptions = {}): Promise<number> => {
    const commit = options.commit ?? RESOLVED
    const first = options.first ?? !existsSync(state)
    const request = parseNightlyArgs(['--version', options.version ?? '1.0.0-nightly.1', '--channel', join(directory, 'channel'), '--state', state, '--keys', keys, '--root', root, '--commit', 'main', '--work', work, ...first ? ['--first'] : [], ...extra])
    const { refusedRoots, refusedKeys } = options
    const deps: NightlyDeps = {
      repository,
      refusedRoots: refusedRoots === undefined ? () => nightlyRefusedRoots(repository) : () => refusedRoots,
      refusedKeys: refusedKeys === undefined ? nightlyRefusedKeys : () => refusedKeys,
      say: line => lines.push(line),
      now: () => 0,
      clearStages: () => [],
      run: async (command, commandArgs) => {
        await options.beforeRun?.()
        if (command === 'git') {
          ran.push(`git ${commandArgs[0] ?? ''}`)
          return { status: 0, stdout: commandArgs[0] === 'status' || commandArgs[0] === 'merge-base' ? '' : `${commit}\n` }
        }
        const script = basename(commandArgs[0] ?? '')
        ran.push(`tsx ${script}`)
        args.push({ script, args: [...commandArgs] })
        if (script === 'build-closure.ts') {
          const out = commandArgs[commandArgs.indexOf('--out') + 1]!
          mkdirSync(out, { recursive: true })
          const version = commandArgs[commandArgs.indexOf('--version') + 1]!
          writeFileSync(join(out, `delorun-${version}-linux-x64.tar.gz`), `the closure of ${version} at ${commit}\n`)
          writeFileSync(join(out, `delorun-${version}-linux-x64.files.json`), '{}\n')
        }
        return { status: script === 'local-release.ts' ? 1 : 0, stdout: '' }
      },
    }
    return (await cutNightly(request, deps)).code
  }
  return { keys, trusted, root, state, work, repository, lines, ran, args, cut }
}

/**
 * A production-keys registry.
 * @param roots - the SHA-256 of each production root file.
 * @returns the registry text.
 */
function registry(roots: readonly string[]): string {
  return `${JSON.stringify({ schema: PRODUCTION_KEYS_SCHEMA, roots: roots.map((sha256, index) => ({ version: index + 1, sha256 })), keyids: [] })}\n`
}

/**
 * Write a timestamp signer state whose last timestamp names a release on both channels. The timestamp is unsigned:
 * the cut reads the release it names and verifies nothing.
 * @param path - the state file.
 * @param release - the release.
 */
function writeState(path: string, release: string): void {
  const pointer = { release, manifest: { name: `delorun-${release}.manifest.json`, length: 1, sha256: 'b'.repeat(64) } }
  const timestamp = Buffer.from(`${JSON.stringify({ signed: { schema: RELEASE_SCHEMAS.timestamp, version: 2, issued: '2026-11-28T00:00:00Z', expires: '2026-11-29T00:00:00Z', root: { version: 1, sha256: 'a'.repeat(64) }, channels: { stable: pointer, beta: pointer } }, signatures: [] })}\n`)
  writeFileSync(path, `${JSON.stringify({ schema: 'delorun.release-timestamp-state/1', root: { version: 1, sha256: 'a'.repeat(64) }, timestamp: { version: 2, sha256: createHash('sha256').update(timestamp).digest('hex'), file: timestamp.toString('base64') } })}\n`)
}

/**
 * The base command line with one flag's value replaced.
 * @param flag - the flag, with its dashes.
 * @param value - the new value.
 * @returns the arguments.
 */
function withFlag(flag: string, value: string): string[] {
  const index = BASE.indexOf(flag)
  return [...BASE.slice(0, index + 1), value, ...BASE.slice(index + 2)]
}

describe('nightly versions', () => {
  it('reads the number of 1.0.0-nightly.<n> and of nothing else', () => {
    expect(nightlyNumber('1.0.0-nightly.1')).toBe(1)
    expect(nightlyNumber('1.0.0-nightly.120')).toBe(120)
    for (const other of ['1.0.0-nightly.0', '1.0.0-nightly.03', '1.0.0-nightly', '1.0.0-nightly.3.1', '1.0.1-nightly.3', '0.1.0-nightly.3', '0.1.0-preview.5', '1.0.0-rc.1', '1.0.0', 'v1.0.0-nightly.3', '1.0.0-nightly.3 ', `1.0.0-nightly.${'9'.repeat(20)}`]) {
      expect(nightlyNumber(other), other).toBeUndefined()
    }
  })

  it('names the next nightly: .1 for an empty channel, and one above the highest number whatever the order', () => {
    expect(nextNightly([])).toBe('1.0.0-nightly.1')
    expect(nextNightly(['1.0.0-nightly.1', '1.0.0-nightly.2'])).toBe('1.0.0-nightly.3')
    expect(nextNightly(['1.0.0-nightly.10', '1.0.0-nightly.9', '1.0.0-nightly.2'])).toBe('1.0.0-nightly.11')
  })

  it('accepts 1.0.0-nightly.3 after .2, and .1 into an empty channel', () => {
    expect(nightlyRefusal('1.0.0-nightly.3', ['1.0.0-nightly.1', '1.0.0-nightly.2'])).toBeUndefined()
    expect(nightlyRefusal('1.0.0-nightly.1', [])).toBeUndefined()
  })

  it('refuses a repeat, because a signed version is never signed again', () => {
    const channel = ['1.0.0-nightly.1', '1.0.0-nightly.2']
    expect(nightlyRefusal('1.0.0-nightly.2', channel)).toBe('the channel already holds 1.0.0-nightly.2; a signed version is never signed again, and the next nightly is 1.0.0-nightly.3')
    expect(nightlyRefusal('1.0.0-nightly.1', channel)).toContain('the channel already holds 1.0.0-nightly.1')
  })

  it('refuses a gap, and a first nightly that is not .1', () => {
    expect(nightlyRefusal('1.0.0-nightly.4', ['1.0.0-nightly.1', '1.0.0-nightly.2'])).toBe('the channel\'s newest nightly is 1.0.0-nightly.2, so the next is 1.0.0-nightly.3, not 1.0.0-nightly.4; nightly numbers rise by one')
    expect(nightlyRefusal('1.0.0-nightly.2', [])).toBe('the channel holds no nightly, so the first is 1.0.0-nightly.1, not 1.0.0-nightly.2')
  })

  it('refuses a number below the newest that the channel folder no longer holds', () => {
    expect(nightlyRefusal('1.0.0-nightly.2', ['1.0.0-nightly.5'])).toBe('1.0.0-nightly.2 is below the channel\'s newest nightly; nightly numbers only rise, and the next nightly is 1.0.0-nightly.6')
  })

  it('refuses a preview, a release candidate and a release on the nightly path', () => {
    for (const version of ['0.1.0-preview.5', '1.0.0-rc.1', '1.0.0']) {
      expect(nightlyRefusal(version, [])).toBe(`${version} is not a nightly such as 1.0.0-nightly.3`)
      expect(() => parseNightlyArgs(withFlag('--version', version))).toThrow(`--version ${version} is not a nightly`)
    }
  })

  it('refuses a channel folder that holds anything but nightlies', () => {
    const refusal = nightlyRefusal('1.0.0-nightly.1', ['0.1.0-preview.4'])
    expect(refusal).toBe('the channel holds 0.1.0-preview.4, which is not a nightly; the nightly channel is a folder of its own, with its own root and origin')
    expect(nightlyRefusal('1.0.0-nightly.3', ['1.0.0-nightly.1', '1.0.0-nightly.2', '1.0.0-rc.1'])).toContain('the channel holds 1.0.0-rc.1, which is not a nightly')
    expect(() => nextNightly(['0.1.0-preview.4'])).toThrow('which is not a nightly')
  })
})

describe('cut-nightly arguments', () => {
  it('requires the version, channel, state, keys, root and commit', () => {
    for (const flag of ['version', 'channel', 'state', 'keys', 'root', 'commit']) {
      const index = BASE.indexOf(`--${flag}`)
      expect(() => parseNightlyArgs([...BASE.slice(0, index), ...BASE.slice(index + 2)])).toThrow(`pass --${flag}`)
    }
  })

  it('builds artifacts for the public log by default, on Linux x64, with the public log\'s endpoints and no notes', () => {
    const request = parseNightlyArgs(BASE)
    expect(request).toMatchObject({ version: '1.0.0-nightly.3', number: 3, channel: '/n/channel', work: '/n', platforms: ['linux-x64'], log: PUBLIC_LOG, notes: undefined, summary: 'Nightly 3.', dryRun: false })
    expect(request).not.toHaveProperty('allowBuilderPaths')
    expect(request).not.toHaveProperty('artifacts')
    expect(nightlySteps(request).find(step => step.id === 'closure')!.commands[1]).toContain('--artifacts build')
    expect(nightlySteps(parseNightlyArgs([...BASE, '--artifacts', 'build'])).find(step => step.id === 'closure')!.commands[1]).toContain('--artifacts build')
    expect(nightlyReleaseArgs(request)).not.toContain('--notes')
    expect(nightlyReleaseArgs(request)).not.toContain('--allow-builder-paths')
  })

  it('refuses --artifacts existing with exit 2, before anything runs, and says to leave --artifacts out', async () => {
    expect(() => parseNightlyArgs([...BASE, '--artifacts', 'existing'])).toThrow('--artifacts existing is not taken by a nightly: a closure built from the worktree\'s artifacts names the worktree\'s paths, which a release in the public log may not; leave --artifacts out, and the cut builds the closure from the checked commit\'s exported tree')
    expect(() => parseNightlyArgs([...BASE, '--closures-from', '/n/closure-1.0.0-nightly.3', '--artifacts', 'existing'])).toThrow('--artifacts existing is not taken by a nightly')
    expect(await main([...BASE, '--artifacts', 'existing'])).toBe(2)
    expect(await main([...BASE, '--artifacts', 'existing', '--dry-run'])).toBe(2)
  })

  it('refuses --allow-builder-paths with exit 2, before anything runs, because every nightly is written to the public log', async () => {
    expect(() => parseNightlyArgs([...BASE, '--allow-builder-paths'])).toThrow('--allow-builder-paths is not taken by a nightly: every nightly is written to the public log, and a release there names none of the building user\'s paths')
    expect(() => parseNightlyArgs([...BASE, '--artifacts', 'existing', '--allow-builder-paths'])).toThrow('--allow-builder-paths is not taken by a nightly')
    expect(await main([...BASE, '--allow-builder-paths'])).toBe(2)
  })

  it('passes the notes file and the whole root chain, oldest first, to signing', () => {
    const request = parseNightlyArgs([...BASE, '--root', '/k/2.root.json', '--notes', '/w/notes.txt', '--summary', 'What merged since nightly 2.'])
    const args = nightlyReleaseArgs(request)
    expect(args.slice(args.indexOf('--root'), args.indexOf('--root') + 4)).toEqual(['--root', '/k/1.root.json', '--root', '/k/2.root.json'])
    expect(args.slice(args.indexOf('--notes'), args.indexOf('--notes') + 2)).toEqual(['--notes', '/w/notes.txt'])
    expect(args.slice(args.indexOf('--summary'), args.indexOf('--summary') + 2)).toEqual(['--summary', 'What merged since nightly 2.'])
    expect(args.slice(args.indexOf('--version'), args.indexOf('--version') + 2)).toEqual(['--version', '1.0.0-nightly.3'])
  })

  it('exits 2 for a wrong command line, a preview version included, before anything runs', async () => {
    expect(await main(withFlag('--version', '0.1.0-preview.5'))).toBe(2)
    expect(await main(BASE.slice(2))).toBe(2)
  })

  it('refuses an unknown platform, an unknown artifact source and an unknown flag', () => {
    expect(() => parseNightlyArgs([...BASE, '--platform', 'plan9-x64'])).toThrow('--platform plan9-x64 is not one of')
    expect(() => parseNightlyArgs([...BASE, '--artifacts', 'cached'])).toThrow('--artifacts is build, not cached')
    expect(() => parseNightlyArgs([...BASE, '--highlights', '/w/notes.txt'])).toThrow()
    expect(() => parseNightlyArgs([...BASE, '--no-smoke'])).toThrow()
  })
})

describe('the cut-nightly plan', () => {
  it('checks the tree and that the commit is on main, probes the log, builds, signs and verifies, with no changelog or notes step', () => {
    const steps = nightlySteps(parseNightlyArgs(BASE))
    expect(steps.map(step => step.id)).toEqual(['tree', 'probe', 'clear-stages', 'closure', 'sign', 'verify'])
    expect(steps[0]!.commands).toContain('git merge-base --is-ancestor abc123 origin/main')
    expect(steps.flatMap(step => step.commands).join('\n')).not.toContain('assemble.ts')
  })

  it('builds into closure-<version> in the work directory and stamps it, beside the directory and not in it', () => {
    const request = parseNightlyArgs(BASE)
    expect(builtClosureDirectory(request)).toBe('/n/closure-1.0.0-nightly.3')
    expect(closureStampPath(request)).toBe('/n/closure-1.0.0-nightly.3.built.json')
    expect(nightlySteps(request).find(step => step.id === 'closure')!.commands).toEqual([
      'remove /n/closure-1.0.0-nightly.3 and /n/closure-1.0.0-nightly.3.built.json',
      expect.stringContaining('build-closure.ts --version 1.0.0-nightly.3 --commit abc123 --out /n/closure-1.0.0-nightly.3'),
      'write /n/closure-1.0.0-nightly.3.built.json',
    ])
  })

  it('skips the build with --closures-from, checks that directory against its stamp at the tree check, and signs what it holds', () => {
    const request = parseNightlyArgs([...BASE, '--closures-from', '/n/closure-1.0.0-nightly.3'])
    const steps = nightlySteps(request)
    expect(steps.map(step => step.id)).toEqual(['tree', 'probe', 'sign', 'verify'])
    expect(steps[0]!.commands.at(-1)).toBe('check that /n/closure-1.0.0-nightly.3 is /n/closure-1.0.0-nightly.3 and holds exactly the files /n/closure-1.0.0-nightly.3.built.json records for 1.0.0-nightly.3 at the checked commit')
    const args = nightlyReleaseArgs(request)
    expect(args.slice(args.indexOf('--closures-from'), args.indexOf('--closures-from') + 2)).toEqual(['--closures-from', '/n/closure-1.0.0-nightly.3'])
  })

  it('prints the plan with key files by path only, and what is left to the owner: no tag, the origin and the launcher build', () => {
    const lines: string[] = []
    printNightlyPlan(parseNightlyArgs(BASE), line => lines.push(line))
    const text = lines.join('\n')
    expect(lines[0]).toBe('cut-nightly plan for 1.0.0-nightly.3 at abc123 (nothing runs)')
    expect(text).toContain('--targets-key /k/targets.pem')
    expect(text).toContain('npm-launcher/src/build.ts --root /k/1.root.json --channel-origin <nightly origin> --out <dir>')
    expect(text).not.toContain('git tag')
    expect(text).not.toContain('PRIVATE KEY')
  })
})

describe('the nightly\'s own signer state', () => {
  it.for(['0.1.0-preview.4', '1.0.0-rc.1'])('refuses a --state whose last timestamp names %s, before anything runs', async (release, test) => {
    const { state, work, lines, ran, cut } = harness(test)
    writeState(state, release)
    expect(await cut()).toBe(1)
    expect(lines.join('\n')).toContain(`stopped before the first step: the timestamp signer's state ${state} last signed ${release}, which is not a nightly; the nightly's root, keys and state are never a preview's or a release candidate's`)
    expect(ran).toEqual([])
    expect(existsSync(work)).toBe(false)
  })

  it('refuses a --state that exists and does not read, and one whose last timestamp does not read, before anything runs', async (test) => {
    const { state, lines, ran, cut } = harness(test)
    writeFileSync(state, 'not a signer state\n')
    expect(await cut()).toBe(1)
    expect(lines.join('\n')).toContain(`stopped before the first step: the timestamp signer's state ${state} does not read (`)
    const notTimestamp = Buffer.from('{}\n')
    writeFileSync(state, `${JSON.stringify({ schema: 'delorun.release-timestamp-state/1', root: { version: 1, sha256: 'a'.repeat(64) }, timestamp: { version: 2, sha256: createHash('sha256').update(notTimestamp).digest('hex'), file: notTimestamp.toString('base64') } })}\n`)
    lines.length = 0
    expect(await cut()).toBe(1)
    expect(lines.join('\n')).toContain(`the timestamp signer's state ${state} does not read (timestamp file:`)
    expect(ran).toEqual([])
  })

  it('refuses the number the state last signed when the channel folder is empty, before anything runs, and takes the next one', async (test) => {
    const { state, lines, ran, cut } = harness(test)
    writeState(state, '1.0.0-nightly.1')
    expect(await cut()).toBe(1)
    expect(lines.join('\n')).toContain(`the channel already holds 1.0.0-nightly.1; a signed version is never signed again, and the next nightly is 1.0.0-nightly.2; 1.0.0-nightly.1 is the release the timestamp signer's state ${state} last signed`)
    expect(await cut([], { version: '1.0.0-nightly.3' })).toBe(1)
    expect(lines.join('\n')).toContain('the next is 1.0.0-nightly.2, not 1.0.0-nightly.3')
    expect(ran).toEqual([])
    expect(await cut([], { version: '1.0.0-nightly.2' })).toBe(1)
    expect(ran[0]).toBe('git rev-parse')
  })
})

describe('the first nightly', () => {
  it('refuses a --state that does not exist without --first, before anything runs', async (test) => {
    const { state, work, lines, ran, cut } = harness(test)
    expect(await cut([], { first: false })).toBe(1)
    expect(lines.join('\n')).toContain(`stopped before the first step: the timestamp signer's state ${state} does not exist, so it has signed nothing`)
    expect(lines.join('\n')).toContain('pass --first for the first nightly; every later nightly passes the state the earlier ones wrote')
    expect(ran).toEqual([])
    expect(existsSync(work)).toBe(false)
  })

  it('refuses a --state that records no timestamp yet without --first, and takes it with --first', async (test) => {
    const { state, lines, ran, cut } = harness(test)
    writeFileSync(state, `${JSON.stringify({ schema: 'delorun.release-timestamp-state/1', root: { version: 1, sha256: 'a'.repeat(64) }, timestamp: null })}\n`)
    expect(await cut([], { first: false })).toBe(1)
    expect(lines.join('\n')).toContain(`the timestamp signer's state ${state} records no timestamp yet, so it has signed nothing`)
    expect(ran).toEqual([])
    expect(await cut([], { first: true })).toBe(1)
    expect(ran[0]).toBe('git rev-parse')
  })

  it('refuses --first when the state has signed a nightly', async (test) => {
    const { state, lines, ran, cut } = harness(test)
    writeState(state, '1.0.0-nightly.1')
    expect(await cut([], { first: true, version: '1.0.0-nightly.2' })).toBe(1)
    expect(lines.join('\n')).toContain(`stopped before the first step: --first is for the first nightly, but the timestamp signer's state ${state} last signed 1.0.0-nightly.1`)
    expect(ran).toEqual([])
  })

  it('refuses --first when the channel folder holds a nightly, even with no state', async (test) => {
    const { work, lines, ran, cut } = harness(test)
    const channel = join(dirname(work), 'channel')
    mkdirSync(join(channel, 'releases', 'download', 'v1.0.0-nightly.1'), { recursive: true })
    expect(await cut([], { first: true, version: '1.0.0-nightly.2' })).toBe(1)
    expect(lines.join('\n')).toContain('stopped before the first step: --first is for the first nightly, but the channel folder holds 1.0.0-nightly.1')
    expect(ran).toEqual([])
  })
})

describe('the plan with --dry-run', () => {
  it('runs the refusals first: a state of a preview exits 1 with the refusal and no plan, and writes nothing', async (test) => {
    const { keys, root, state, work } = harness(test)
    writeState(state, '0.1.0-preview.4')
    const printed: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => printed.push(line))
    test.onTestFinished(() => { vi.restoreAllMocks() })
    const args = ['--version', '1.0.0-nightly.1', '--channel', join(dirname(work), 'channel'), '--state', state, '--keys', keys, '--root', root, '--commit', 'main', '--work', work, '--dry-run']
    expect(await main(args)).toBe(1)
    expect(printed.join('\n')).toContain(`cut-nightly: refused before the first step: the timestamp signer's state ${state} last signed 0.1.0-preview.4, which is not a nightly`)
    expect(printed.join('\n')).not.toContain('cut-nightly plan for')
    expect(existsSync(work)).toBe(false)
  })

  it('prints the plan when no refusal applies, reading this checkout\'s refused roots, and writes nothing', async (test) => {
    const { keys, root, state, work } = harness(test)
    const printed: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => printed.push(line))
    test.onTestFinished(() => { vi.restoreAllMocks() })
    const args = ['--version', '1.0.0-nightly.1', '--channel', join(dirname(work), 'channel'), '--state', state, '--keys', keys, '--root', root, '--commit', 'main', '--work', work, '--dry-run']
    expect(await main(args)).toBe(1)
    expect(printed.join('\n')).toContain('pass --first for the first nightly')
    printed.length = 0
    expect(await main([...args, '--first'])).toBe(0)
    expect(printed[0]).toBe('cut-nightly plan for 1.0.0-nightly.1 at main (nothing runs)')
    expect(existsSync(work)).toBe(false)
    expect(existsSync(state)).toBe(false)
  })
})

describe('the nightly\'s own root', () => {
  it('names the first --root file whose digest is a refused root\'s, and passes every other', () => {
    const roots = [{ path: '/k/1.root.json', sha256: 'c'.repeat(64) }, { path: '/k/2.root.json', sha256: 'd'.repeat(64) }]
    const refused = [{ sha256: 'd'.repeat(64), what: 'the pinned preview root' }]
    expect(refusedRootProblem(roots, refused)).toBe(`/k/2.root.json is the pinned preview root (SHA-256 ${'d'.repeat(64)}); a nightly is signed under the nightly's own root only`)
    expect(refusedRootProblem(roots.slice(0, 1), refused)).toBeUndefined()
    expect(refusedRootProblem(roots, [])).toBeUndefined()
  })

  it('refuses preview root 2, which 0.1.0 preview launchers trust, and every production root delorun/release/production-keys.json lists', (test) => {
    const { repository } = harness(test)
    writeFileSync(join(repository, PRODUCTION_KEYS_PATH), registry(['e'.repeat(64), 'f'.repeat(64)]))
    // Before the key ceremony pins the release root; the spec below covers it pinned.
    expect(nightlyRefusedRoots(repository, { ...RELEASE_ROOT, sha256: ROOT_DIGEST_PLACEHOLDER })).toEqual([
      { sha256: PREVIEW_ROOT_SHA256, what: 'preview root 2, which 0.1.0 preview launchers trust' },
      { sha256: 'e'.repeat(64), what: 'a production root that delorun/release/production-keys.json lists' },
      { sha256: 'f'.repeat(64), what: 'a production root that delorun/release/production-keys.json lists' },
    ])
    expect(nightlyRefusedRoots(REPO)).toContainEqual({ sha256: PREVIEW_ROOT_SHA256, what: 'preview root 2, which 0.1.0 preview launchers trust' })
  })

  it('refuses a --root chain that holds preview root 2, wherever it stands in the chain', (test) => {
    const { repository } = harness(test)
    const chain = [{ path: '/k/1.root.json', sha256: 'c'.repeat(64) }, { path: '/k/2.root.json', sha256: PREVIEW_ROOT_SHA256 }, { path: '/k/3.root.json', sha256: 'd'.repeat(64) }]
    const refusal = `/k/2.root.json is preview root 2, which 0.1.0 preview launchers trust (SHA-256 ${PREVIEW_ROOT_SHA256}); a nightly is signed under the nightly's own root only`
    expect(refusedRootProblem(chain, nightlyRefusedRoots(repository))).toBe(refusal)
    expect(refusedRootProblem(chain.slice(1, 2), nightlyRefusedRoots(REPO))).toBe(refusal)
    expect(refusedRootProblem([chain[0]!, chain[2]!], nightlyRefusedRoots(repository))).toBeUndefined()
  })

  it('refuses a --root that the production-keys registry lists, before anything runs', async (test) => {
    const { repository, root, work, lines, ran, cut } = harness(test)
    const digest = createHash('sha256').update(readFileSync(root)).digest('hex')
    writeFileSync(join(repository, PRODUCTION_KEYS_PATH), registry([digest]))
    expect(await cut()).toBe(1)
    expect(lines.join('\n')).toContain(`stopped before the first step: ${root} is a production root that delorun/release/production-keys.json lists (SHA-256 ${digest}); a nightly is signed under the nightly's own root only`)
    expect(ran).toEqual([])
    expect(existsSync(work)).toBe(false)
  })

  it('refuses the pinned preview root through the cut, before anything runs, from the refused list it is given', async (test) => {
    const { root, work, lines, ran, cut } = harness(test)
    const digest = createHash('sha256').update(readFileSync(root)).digest('hex')
    expect(await cut([], { refusedRoots: [{ sha256: digest, what: 'the pinned preview root, which production launchers trust' }] })).toBe(1)
    expect(lines.join('\n')).toContain(`stopped before the first step: ${root} is the pinned preview root, which production launchers trust (SHA-256 ${digest}); a nightly is signed under the nightly's own root only`)
    expect(ran).toEqual([])
    expect(existsSync(work)).toBe(false)
  })

  it('refuses when the production-keys registry does not read, before anything runs', async (test) => {
    const { repository, lines, ran, cut } = harness(test)
    writeFileSync(join(repository, PRODUCTION_KEYS_PATH), '{}\n')
    expect(await cut()).toBe(1)
    expect(lines.join('\n')).toContain('stopped before the first step: the roots a nightly refuses cannot be read (the production-keys registry does not read')
    expect(ran).toEqual([])
  })
})

describe('the nightly\'s own keys', () => {
  it('refuses every key preview root 2 lists, and no placeholder while the release root is not pinned', () => {
    expect(RELEASE_ROOT.sha256 === '0'.repeat(64) ? nightlyRefusedKeys() : nightlyRefusedKeys().slice(6)).toEqual(PREVIEW_KEYS.map(({ id, what }) => ({ keyid: PREVIEW_ROOT_KEY_IDS[id], what })))
    expect(nightlyRefusedKeys().map(key => key.keyid)).not.toContain('0'.repeat(64))
    expect(nightlyRefusedRoots(REPO).map(root => root.sha256)).not.toContain('0'.repeat(64))
  })

  it('refuses the release root and every key it lists once the key ceremony pins it, first', () => {
    const release: PinnedRoot = { version: 3, sha256: '3'.repeat(64), keyids: { root: '4'.repeat(64), targets: '5'.repeat(64), timestamp: '6'.repeat(64), catalogue: '7'.repeat(64), logEntryEd25519: '8'.repeat(64), logEntryEcdsa: '9'.repeat(64) } }
    expect(nightlyRefusedRoots(REPO, release)[0]).toEqual({ sha256: '3'.repeat(64), what: 'the release root, which production launchers trust' })
    const keys = nightlyRefusedKeys(release)
    expect(keys.slice(0, 6)).toEqual([
      { keyid: '4'.repeat(64), what: 'the release root\'s root key' },
      { keyid: '5'.repeat(64), what: 'the release root\'s active targets key' },
      { keyid: '6'.repeat(64), what: 'the release root\'s timestamp key' },
      { keyid: '7'.repeat(64), what: 'the release root\'s catalogue key' },
      { keyid: '8'.repeat(64), what: 'the release root\'s targets key as an Ed25519 log-entry key' },
      { keyid: '9'.repeat(64), what: 'the release root\'s ECDSA P-256 log-entry key' },
    ])
    expect(keys.slice(6)).toEqual(PREVIEW_KEYS.map(({ id, what }) => ({ keyid: PREVIEW_ROOT_KEY_IDS[id], what })))
  })

  it('refuses a --root that lists a refused key in a role, before anything runs', async (test) => {
    const { trusted, root, work, lines, ran, cut } = harness(test)
    const keyid = publicKeyEntry(trusted.targets).keyid
    expect(await cut([], { refusedKeys: [{ keyid, what: 'preview root 2\'s active targets key' }] })).toBe(1)
    expect(lines.join('\n')).toContain(`stopped before the first step: ${root} lists preview root 2's active targets key (key id ${keyid}) in roles.targets; a nightly is signed under the nightly's own root and keys only`)
    expect(ran).toEqual([])
    expect(existsSync(work)).toBe(false)
  })

  it.for(PREVIEW_KEYS)('refuses a --root that lists $what, as root 2 lists it, through the real list, before anything runs', async ({ id, what, logEntry }, test) => {
    const { root, work, lines, ran, cut } = harness(test)
    const file = JSON.parse(readFileSync(root, 'utf8')) as { signed: { keys: Record<string, unknown>, roles: { catalogue: { keyids: string[] } }, logEntryKeys: unknown[] } }
    const keyid = PREVIEW_ROOT_KEY_IDS[id]
    if (logEntry === undefined) {
      file.signed.keys[keyid] = ROOT_2_PUBLIC.keys[keyid]
      file.signed.roles.catalogue.keyids = [keyid]
    } else {
      file.signed.logEntryKeys.push(ROOT_2_PUBLIC.logEntryKeys.find(key => key.keyDetails === logEntry))
    }
    // Other whitespace than root 2's: the key ids, not the file's digest, are what is refused.
    writeFileSync(root, `${JSON.stringify(file, undefined, 4)}\n`)
    expect(await cut()).toBe(1)
    expect(lines.join('\n')).toContain(`stopped before the first step: ${root} lists ${what} (key id ${keyid}) in ${logEntry === undefined ? 'roles.catalogue' : 'logEntryKeys[1]'}; a nightly is signed under the nightly's own root and keys only`)
    expect(ran).toEqual([])
    expect(existsSync(work)).toBe(false)
  })

  it('refuses a --keys signing key whose key id is refused, though no --root lists it, before anything runs', async (test) => {
    const { keys, work, lines, ran, cut } = harness(test)
    const other = throwawayKeys().timestamp
    keyFile(keys, 'timestamp.pem', other)
    const keyid = publicKeyEntry(other).keyid
    expect(await cut([], { refusedKeys: [{ keyid, what: 'preview root 2\'s timestamp key' }] })).toBe(1)
    expect(lines.join('\n')).toContain(`stopped before the first step: ${join(keys, 'timestamp.pem')} is preview root 2's timestamp key (key id ${keyid}); a nightly is signed with the nightly's own keys only`)
    expect(ran).toEqual([])
    expect(existsSync(work)).toBe(false)
  })

  it('refuses a --root that does not read as a root and a targets.pem that holds no Ed25519 private key', async (test) => {
    const { keys, root, lines, ran, cut } = harness(test)
    const bytes = readFileSync(root)
    writeFileSync(root, '{"a nightly root":1}\n')
    expect(await cut()).toBe(1)
    expect(lines.join('\n')).toContain('stopped before the first step: a --root file does not read as a root (')
    writeFileSync(root, bytes)
    keyFile(keys, 'targets.pem', generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
    expect(await cut()).toBe(1)
    expect(lines.join('\n')).toContain(`stopped before the first step: ${join(keys, 'targets.pem')} does not read as a signing key of its kind (the key is ec, not Ed25519)`)
    expect(ran).toEqual([])
  })

  it('refuses a log-entry-ecdsa.pem in --keys whose key id is refused, before anything runs, and takes another', async (test) => {
    const { keys, work, lines, ran, cut } = harness(test)
    const ecdsa = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
    keyFile(keys, 'log-entry-ecdsa.pem', ecdsa)
    const keyid = entryKeyId(ecdsa)
    expect(await cut([], { refusedKeys: [{ keyid, what: 'preview root 2\'s ECDSA P-256 log-entry key' }] })).toBe(1)
    expect(lines.join('\n')).toContain(`stopped before the first step: ${join(keys, 'log-entry-ecdsa.pem')} is preview root 2's ECDSA P-256 log-entry key (key id ${keyid}); a nightly is signed with the nightly's own keys only`)
    expect(ran).toEqual([])
    expect(existsSync(work)).toBe(false)
    expect(await cut()).toBe(1)
    expect(ran[0]).toBe('git rev-parse')
  })

  it.for(PREVIEW_KEYS.filter(({ id }) => id === 'root' || id === 'timestamp' || id === 'catalogue'))('refuses a --root that lists $what as an Ed25519 log-entry key, by its raw key\'s id', async ({ id, what }, test) => {
    const { root, work, lines, ran, cut } = harness(test)
    const file = JSON.parse(readFileSync(root, 'utf8')) as { signed: { logEntryKeys: unknown[] } }
    const keyid = PREVIEW_ROOT_KEY_IDS[id]
    const raw = Buffer.from(ROOT_2_PUBLIC.keys[keyid]!.public, 'base64')
    const der = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' }).export({ format: 'der', type: 'spki' })
    file.signed.logEntryKeys.push({ keyDetails: 'PKIX_ED25519_PH', public: der.toString('base64'), status: 'active' })
    writeFileSync(root, `${JSON.stringify(file, undefined, 2)}\n`)
    expect(await cut()).toBe(1)
    expect(lines.join('\n')).toContain(`stopped before the first step: ${root} lists ${what} (key id ${keyid}) in logEntryKeys[1]`)
    expect(ran).toEqual([])
    expect(existsSync(work)).toBe(false)
  })

  it('computes the id of root 2\'s ECDSA log-entry key as the cut computes a log-entry-ecdsa.pem\'s', () => {
    const der = Buffer.from(ROOT_2_PUBLIC.logEntryKeys.find(key => key.keyDetails === 'PKIX_ECDSA_P256_SHA_256')!.public, 'base64')
    expect(entryKeyId(createPublicKey({ key: der, format: 'der', type: 'spki' }))).toBe(PREVIEW_ROOT_KEY_IDS.logEntryEcdsa)
  })

  it('refuses a log-entry-ecdsa.pem in --keys that holds an Ed25519 key, before anything runs', async (test) => {
    const { keys, work, lines, ran, cut } = harness(test)
    keyFile(keys, 'log-entry-ecdsa.pem', generateKeyPairSync('ed25519').privateKey)
    expect(await cut()).toBe(1)
    expect(lines.join('\n')).toContain(`stopped before the first step: ${join(keys, 'log-entry-ecdsa.pem')} does not read as a signing key of its kind (the key is ed25519, not ECDSA)`)
    expect(ran).toEqual([])
    expect(existsSync(work)).toBe(false)
  })

  it('refuses a log-entry-ecdsa.pem in --keys that holds no private key', async (test) => {
    const { keys, lines, ran, cut } = harness(test)
    writeFileSync(join(keys, 'log-entry-ecdsa.pem'), 'not a key\n')
    expect(await cut()).toBe(1)
    expect(lines.join('\n')).toContain(`stopped before the first step: ${join(keys, 'log-entry-ecdsa.pem')} does not read as a signing key of its kind (`)
    expect(ran).toEqual([])
  })

  it('names the first refused key a root lists, then a signing key, and passes every other', () => {
    const metadata = rootFile(throwawayKeys()).metadata
    const refused = [{ keyid: 'e'.repeat(64), what: 'a refused key' }]
    expect(refusedKeyProblem([{ path: '/k/1.root.json', metadata }], [{ path: '/k/targets.pem', keyid: 'f'.repeat(64) }], refused)).toBeUndefined()
    expect(refusedKeyProblem([{ path: '/k/1.root.json', metadata }], [{ path: '/k/targets.pem', keyid: 'e'.repeat(64) }], refused)).toBe(`/k/targets.pem is a refused key (key id ${'e'.repeat(64)}); a nightly is signed with the nightly's own keys only`)
  })
})

describe('a closure the nightly signs', () => {
  const TREE = ['git rev-parse', 'git rev-parse', 'git status', 'git merge-base']

  it('builds from the checked commit\'s exported tree, passing that commit, not the name given', async (test) => {
    const { args, cut } = harness(test)
    expect(await cut()).toBe(1)
    const build = args.find(run => run.script === 'build-closure.ts')!.args
    expect(build.slice(build.indexOf('--commit'), build.indexOf('--commit') + 2)).toEqual(['--commit', RESOLVED])
    expect(build.slice(build.indexOf('--artifacts'), build.indexOf('--artifacts') + 2)).toEqual(['--artifacts', 'build'])
  })

  it('stamps its own build, and signs it again with --closures-from at the same commit', async (test) => {
    const { work, lines, ran, args, cut } = harness(test)
    expect(await cut()).toBe(1)
    expect(lines.join('\n')).toContain('signing or logging failed; the channel still serves what it served')
    expect(lines.join('\n')).toContain(`otherwise run again at ${RESOLVED} with --closures-from ${join(work, 'closure-1.0.0-nightly.1')}`)
    const stamp = readClosureStamp(readFileSync(join(work, 'closure-1.0.0-nightly.1.built.json')))
    expect(stamp).toMatchObject({ version: '1.0.0-nightly.1', commit: RESOLVED })
    expect(stamp.files.map(file => file.name)).toEqual(['delorun-1.0.0-nightly.1-linux-x64.files.json', 'delorun-1.0.0-nightly.1-linux-x64.tar.gz'])
    const before = ran.length
    expect(await cut(['--closures-from', join(work, 'closure-1.0.0-nightly.1')])).toBe(1)
    expect(ran.slice(before)).toEqual([...TREE, 'tsx probe-log.ts', 'tsx local-release.ts'])
    const signing = args.at(-1)!.args
    expect(signing.slice(signing.indexOf('--closures-from'), signing.indexOf('--closures-from') + 2)).toEqual(['--closures-from', join(work, 'closure-1.0.0-nightly.1')])
    expect(signing.slice(signing.indexOf('--commit'), signing.indexOf('--commit') + 2)).toEqual(['--commit', RESOLVED])
  })

  it('refuses --closures-from with no stamp, at the tree check, before the log is asked anything', async (test) => {
    const { work, lines, ran, cut } = harness(test)
    expect(await cut()).toBe(1)
    rmSync(join(work, 'closure-1.0.0-nightly.1.built.json'))
    const before = ran.length
    expect(await cut(['--closures-from', join(work, 'closure-1.0.0-nightly.1')])).toBe(1)
    expect(lines.join('\n')).toContain(`stopped at step 1: ${join(work, 'closure-1.0.0-nightly.1.built.json')} does not exist, so nothing records that this command built ${join(work, 'closure-1.0.0-nightly.1')} at ${RESOLVED}`)
    expect(ran.slice(before)).toEqual(TREE)
  })

  it('refuses --closures-from whose stamp names another commit', async (test) => {
    const { work, lines, ran, cut } = harness(test)
    expect(await cut([], { commit: 'b'.repeat(40) })).toBe(1)
    const before = ran.length
    expect(await cut(['--closures-from', join(work, 'closure-1.0.0-nightly.1')])).toBe(1)
    expect(lines.join('\n')).toContain(`stopped at step 1: ${join(work, 'closure-1.0.0-nightly.1')} was built at ${'b'.repeat(40)}, not at the checked commit ${RESOLVED}`)
    expect(ran.slice(before)).toEqual(TREE)
  })

  it('refuses --closures-from whose directory holds a changed file, or has lost one', async (test) => {
    const { work, lines, ran, cut } = harness(test)
    expect(await cut()).toBe(1)
    const closure = join(work, 'closure-1.0.0-nightly.1')
    writeFileSync(join(closure, 'delorun-1.0.0-nightly.1-linux-x64.tar.gz'), 'another closure\n')
    const before = ran.length
    expect(await cut(['--closures-from', closure])).toBe(1)
    expect(lines.join('\n')).toContain(`stopped at step 1: ${closure} is not the closure this command built at ${RESOLVED}: delorun-1.0.0-nightly.1-linux-x64.tar.gz has changed`)
    rmSync(join(closure, 'delorun-1.0.0-nightly.1-linux-x64.files.json'))
    expect(await cut(['--closures-from', closure])).toBe(1)
    expect(lines.join('\n')).toContain('delorun-1.0.0-nightly.1-linux-x64.files.json is missing; delorun-1.0.0-nightly.1-linux-x64.tar.gz has changed')
    expect(ran.slice(before)).toEqual([...TREE, ...TREE])
  })

  it('refuses --closures-from whose directory holds a file the stamp does not list', async (test) => {
    const { work, lines, ran, cut } = harness(test)
    expect(await cut()).toBe(1)
    const closure = join(work, 'closure-1.0.0-nightly.1')
    writeFileSync(join(closure, 'delorun-1.0.0-nightly.1-darwin-arm64.tar.gz'), 'a closure from elsewhere\n')
    const before = ran.length
    expect(await cut(['--closures-from', closure])).toBe(1)
    expect(lines.join('\n')).toContain(`stopped at step 1: ${closure} is not the closure this command built at ${RESOLVED}: delorun-1.0.0-nightly.1-darwin-arm64.tar.gz is not in the stamp`)
    expect(ran.slice(before)).toEqual(TREE)
  })

  it('refuses --closures-from that names another directory, even one holding the same files', async (test) => {
    const { work, lines, ran, cut } = harness(test)
    expect(await cut()).toBe(1)
    const copy = join(dirname(work), 'copied-closure')
    cpSync(join(work, 'closure-1.0.0-nightly.1'), copy, { recursive: true })
    const before = ran.length
    expect(await cut(['--closures-from', copy])).toBe(1)
    expect(lines.join('\n')).toContain(`stopped at step 1: --closures-from ${copy} is not ${join(work, 'closure-1.0.0-nightly.1')}, the directory this command builds the closure into; a nightly signs only a closure this command built at the checked commit`)
    expect(ran.slice(before)).toEqual(TREE)
  })
})

describe('one run on a signer state at a time', () => {
  /** A process id that no process has any more: a child that already exited. */
  const ended = (): number => spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 }).pid

  it('refuses a cut while another run holds <state>.lock, before anything runs, and leaves the lock as it was', async (test) => {
    const { state, work, lines, ran, cut } = harness(test)
    const lock = stateLockPath(state)
    createRecord(lock)
    expect(await cut()).toBe(1)
    expect(lines.join('\n')).toContain(`cut-nightly: stopped before the first step: ${lock} names process ${String(process.pid)}, which runs: another cut, --reverify or nightly publish holds the signer state`)
    expect(lines.join('\n')).toContain('cut-nightly: next: wait for the other cut, --reverify or nightly publish to end')
    expect(ran).toEqual([])
    expect(existsSync(work)).toBe(false)
    expect(existsSync(unverifiedPath(state))).toBe(false)
    expect(readFileSync(lock, 'utf8')).toBe(`${String(process.pid)}\n`)
  })

  it('two cuts at once: the second refuses while the first runs, and the first gives the lock up when it ends', async (test) => {
    const { state, lines, ran, cut } = harness(test)
    let reached!: () => void
    let resume!: () => void
    const atFirstStep = new Promise<void>((resolve) => { reached = resolve })
    const held = new Promise<void>((resolve) => { resume = resolve })
    const first = cut([], { beforeRun: async () => { reached(); await held } })
    await atFirstStep
    expect(existsSync(stateLockPath(state))).toBe(true)
    const ranByFirst = ran.length
    expect(await cut([], { first: true })).toBe(1)
    expect(lines.join('\n')).toContain(`${stateLockPath(state)} names process ${String(process.pid)}, which runs: another cut, --reverify or nightly publish holds the signer state`)
    expect(ran).toHaveLength(ranByFirst)
    resume()
    // The stand-in signing fails, so the first cut stops at its signing step; it still gives the lock up.
    expect(await first).toBe(1)
    expect(ran).toContain('tsx local-release.ts')
    expect(existsSync(stateLockPath(state))).toBe(false)
  })

  it('takes a lock whose process has ended, and gives it up', async (test) => {
    const { state, ran, cut } = harness(test)
    writeFileSync(stateLockPath(state), `${String(ended())}\n`)
    expect(await cut()).toBe(1)
    expect(ran[0]).toBe('git rev-parse')
    expect(existsSync(stateLockPath(state))).toBe(false)
  })

  it('refuses --reverify while a cut holds the lock, and leaves the record of a nightly not verified', (test) => {
    const { state, root, lines } = harness(test)
    writeFileSync(unverifiedPath(state), '{"kept":"as it was"}\n')
    createRecord(stateLockPath(state))
    expect(reverifyNightly({ version: '1.0.0-nightly.1', number: 1, channel: join(dirname(state), 'channel'), state, roots: [root] }, { say: line => lines.push(line), now: () => 0 })).toBe(1)
    expect(lines.join('\n')).toContain(`cut-nightly: stopped: ${stateLockPath(state)} names process ${String(process.pid)}, which runs: another cut, --reverify or nightly publish holds the signer state`)
    expect(readFileSync(unverifiedPath(state), 'utf8')).toBe('{"kept":"as it was"}\n')
  })
})
