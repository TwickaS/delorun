/**
 * The nightly job's command line, its notes, the refusals its build phase makes before it writes anything, and publish's
 * copy of the hand-off and its work directory, against fake git, fake check runs, an empty scratch channel and scratch
 * folders. The phases' signing, logging and hand-off run on test keys and a stand-in log in
 * `nightly-job.integration.spec.ts`.
 */
import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import { isValidNotes, RELEASE_FILE_SIZE_LIMITS, TIMESTAMP_RESIGN_INTERVAL_SECONDS } from '@delorun/contract-release-manifest'
import { MAX_ARCHIVE_BYTES } from '@delorun/release-formats/archive/entry'
import { buildPhase, CLOSURE_ENTRIES_LIMIT, CLOSURE_TOTAL_LIMIT, copyHandoff, EXIT_INSTALL, flagLines, handoffText, lockfilePackages, main, openEntry, openHandoff, parseNightlyJobArgs, parseRequiredCheck, publishPhase, pullRequestNumber, renderNotes, RESIGN_DUE_SECONDS, unpassedChecks, workRefusal, type BuildRequest, type CheckRun, type HandoffCopies, type JobDeps, type MergedChange, type PublishRequest } from '../../scripts/nightly.ts'
import { closedSigner, signerView } from './job-views.ts'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const LOG = ['--log-submit', 'http://127.0.0.1:1/api/v2/log/entries', '--log-checkpoint', 'http://127.0.0.1:1/checkpoint', '--log-tiles', 'http://127.0.0.1:1/tiles']
const PUBLISH = ['publish', '--handoff', 'h', '--channel', 'c', '--root', 'r.json', '--keys', 'k', '--state', 's.json', '--work', 'w', '--signer-dir', 'k']
const BUILD = ['build', '--channel', 'c', '--work', 'w', '--handoff', 'h', '--signer-dir', 'k', '--repository', 'example/delorun', '--required-check', 'gates']

/**
 * A scratch directory removed when the test ends.
 * @param test - the running test.
 * @returns its path.
 */
function scratchDirectory(test: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'delorun-nightly-job-'))
  test.onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

describe('the nightly job\'s command line', () => {
  it('names the phase first', () => {
    expect(() => parseNightlyJobArgs([])).toThrow('name the phase first: build or publish, not nothing')
    expect(() => parseNightlyJobArgs(['sign'])).toThrow('not "sign"')
  })

  it.each(['--log-submit', '--log-checkpoint', '--log-tiles'])('refuses a publish without %s: the log has no default', (flag) => {
    const index = LOG.indexOf(flag)
    const without = [...LOG.slice(0, index), ...LOG.slice(index + 2)]
    expect(() => parseNightlyJobArgs([...PUBLISH, ...without])).toThrow(`pass ${flag}`)
    expect(() => parseNightlyJobArgs([...PUBLISH, ...without, flag, ''])).toThrow(`pass ${flag}`)
  })

  it('refuses a publish without its log flags before it makes any of its dependencies', async () => {
    let made = 0
    const code = await main(PUBLISH, () => {
      made++
      throw new Error('a dependency was made')
    })
    expect(code).toBe(2)
    expect(made).toBe(0)
  })

  it('carries the log endpoints exactly as given, and passes the poll interval on only when given', () => {
    const request = parseNightlyJobArgs([...PUBLISH, ...LOG])
    expect(request).toMatchObject({ phase: 'publish', log: { submit: LOG[1], checkpoint: LOG[3], tiles: LOG[5] }, logPollSeconds: undefined, first: false })
    expect(parseNightlyJobArgs([...PUBLISH, ...LOG, '--log-poll-seconds', '0', '--first'])).toMatchObject({ logPollSeconds: '0', first: true })
  })

  it('takes no log flag in the build phase, which contacts no log', () => {
    expect(parseNightlyJobArgs(BUILD)).toMatchObject({ phase: 'build', repository: 'example/delorun', requiredChecks: [{ name: 'gates', app: undefined }], platforms: ['linux-x64'], dryRun: false })
    expect(parseNightlyJobArgs(BUILD)).not.toHaveProperty('log')
    expect(() => parseNightlyJobArgs([...BUILD, LOG[0]!, LOG[1]!])).toThrow(/Unknown option '--log-submit'/u)
  })

  it('needs the build\'s repository, required checks and signer directories', () => {
    expect(() => parseNightlyJobArgs(BUILD.filter((_, index) => index < 9 || index > 10))).toThrow('pass --repository')
    expect(() => parseNightlyJobArgs(BUILD.slice(0, 11))).toThrow('pass --required-check at least once')
    expect(() => parseNightlyJobArgs([...BUILD.slice(0, 7), ...BUILD.slice(9)])).toThrow('pass --signer-dir at least once')
    expect(() => parseNightlyJobArgs([...BUILD.slice(0, 10), 'not a repository', ...BUILD.slice(11)])).toThrow('--repository is owner/name')
    expect(() => parseNightlyJobArgs([...BUILD, '--platform', 'plan9'])).toThrow('--platform plan9 is not a runtime platform')
  })
})

describe('re-signing and exit codes', () => {
  it('re-signs a timestamp once it has lived half the contract\'s re-signing interval', () => {
    expect(RESIGN_DUE_SECONDS).toBe(TIMESTAMP_RESIGN_INTERVAL_SECONDS / 2)
  })

  it('gives the install refusal its own exit code, apart from a refusal and a wrong command line', () => {
    expect(EXIT_INSTALL).toBe(3)
  })
})

describe('picking the commit and the pull request', () => {
  const run = (id: number, name: string, status: string, conclusion: string | null): CheckRun => ({ id, name, status, conclusion })

  const gates = [parseRequiredCheck('gates')]

  it('takes the latest run of each required check, and wants every one completed with success', () => {
    expect(unpassedChecks([run(1, 'gates', 'completed', 'success')], gates)).toEqual([])
    expect(unpassedChecks([run(1, 'gates', 'completed', 'success'), run(2, 'gates', 'completed', 'failure')], gates)).toEqual(['gates'])
    expect(unpassedChecks([run(2, 'gates', 'completed', 'success'), run(1, 'gates', 'completed', 'failure')], gates)).toEqual([])
    expect(unpassedChecks([run(1, 'gates', 'in_progress', null)], gates)).toEqual(['gates'])
    expect(unpassedChecks([run(1, 'gates', 'completed', 'success')], [...gates, parseRequiredCheck('docker')])).toEqual(['docker'])
    expect(unpassedChecks([], gates)).toEqual(['gates'])
  })

  it('counts only the named GitHub App\'s runs when a required check names one', () => {
    expect(parseRequiredCheck('Delorun gates@15368')).toEqual({ name: 'Delorun gates', app: 15368 })
    expect(parseRequiredCheck('gates')).toEqual({ name: 'gates', app: undefined })
    const byActions = [parseRequiredCheck('gates@15368')]
    expect(unpassedChecks([{ ...run(1, 'gates', 'completed', 'success'), app: 99 }], byActions)).toEqual(['gates@15368'])
    expect(unpassedChecks([run(1, 'gates', 'completed', 'success')], byActions)).toEqual(['gates@15368'])
    const both = [{ ...run(1, 'gates', 'completed', 'success'), app: 15368 }, { ...run(2, 'gates', 'completed', 'failure'), app: 99 }]
    expect(unpassedChecks(both, byActions)).toEqual([])
    expect(unpassedChecks(both, gates)).toEqual(['gates'])
  })

  it('reads the pull request a squash merge or a merge commit names', () => {
    expect(pullRequestNumber('feat(release): the nightly job (#165)')).toBe(165)
    expect(pullRequestNumber('Merge pull request #12 from someone/branch')).toBe(12)
    // A batch's landing merge (the batch tool's `--land-merge`): the landing pull request, whose labels are the members'.
    expect(pullRequestNumber('chore(batch): land batch 20261110-120000 (#101)')).toBe(101)
    expect(pullRequestNumber('chore: a direct commit')).toBeUndefined()
    expect(pullRequestNumber('fix: see #12 for why')).toBeUndefined()
  })

  it('reads the package names a pnpm lockfile resolves, from its packages section only', () => {
    const lockfile = [
      'lockfileVersion: \'9.0\'',
      'importers:',
      '  .:',
      '    dependencies:',
      '      importer-only:',
      '        specifier: 1.0.0',
      'packages:',
      '  left-pad@1.3.0:',
      '    resolution: {integrity: sha512-x}',
      '  \'@scope/name@2.0.0\':',
      '    resolution: {integrity: sha512-y}',
      '  \'@scope/name@2.1.0\':',
      '    resolution: {integrity: sha512-z}',
      'snapshots:',
      '  snapshot-only@1.0.0(peer@2.0.0):',
      '    dependencies: {}',
    ].join('\n')
    expect([...lockfilePackages(lockfile)].sort()).toEqual(['@scope/name', 'left-pad'])
  })

  it('reads the repository\'s own lockfile: its third-party packages, and none of the workspace\'s', () => {
    const names = lockfilePackages(readFileSync(join(import.meta.dirname, '../../../../../pnpm-lock.yaml'), 'utf8'))
    expect(names.has('zod')).toBe(true)
    expect(names.has('@noble/curves')).toBe(true)
    // The workspace's packages, a vendored Cordis among them, are importers, not resolved packages.
    expect([...names].filter(name => name.startsWith('@delorun/') || name.startsWith('@deepseek-ai/cordis') || name.startsWith('@deepseek-ai/dsh-'))).toEqual([])
  })
})

describe('the nightly\'s notes', () => {
  const change = (number: number | undefined, subject: string, flags: Partial<MergedChange['flags']> = {}): MergedChange => ({
    commit: String(number ?? 0).padStart(40, 'c'),
    subject,
    number,
    flags: { securityCore: [], newDependencies: [], securityLabel: false, ...flags },
  })

  it('give the first nightly a single line, there being nothing to list changes since', () => {
    expect(renderNotes({ version: '1.0.0-nightly.1', commit: A, previous: undefined, changes: [] })).toBe(`Delorun 1.0.0-nightly.1, built at ${A}.\nThe first nightly: there is no earlier nightly to list changes since.\n`)
  })

  it('list each change by number and title, oldest first, each followed by its flag lines', () => {
    const notes = renderNotes({
      version: '1.0.0-nightly.2',
      commit: B,
      previous: { version: '1.0.0-nightly.1', commit: A },
      changes: [
        change(301, 'docs: a clearer page (#301)'),
        change(302, 'feat: sign-in (#302)', { securityCore: ['Sign-in and device approval'], newDependencies: ['left-pad'], securityLabel: true }),
        change(undefined, 'chore: a direct commit'),
      ],
    })
    expect(notes).toBe([
      `Delorun 1.0.0-nightly.2, built at ${B}.`,
      `Merged since 1.0.0-nightly.1 (${A.slice(0, 12)}): 3 changes, 1 flagged.`,
      '',
      '- #301 docs: a clearer page (#301)',
      '- #302 feat: sign-in (#302)',
      '  ! security core: Sign-in and device approval',
      '  ! new third-party dependencies: left-pad',
      '  ! labelled security',
      `- ${'0'.padStart(40, 'c').slice(0, 12)} chore: a direct commit`,
      '',
    ].join('\n'))
    expect(isValidNotes(Buffer.from(notes))).toBe(true)
  })

  it('name ten new dependencies and count the rest', () => {
    const names = Array.from({ length: 12 }, (_, index) => `package-${String(index).padStart(2, '0')}`)
    expect(flagLines({ securityCore: [], newDependencies: names, securityLabel: false })).toEqual([`  ! new third-party dependencies: ${names.slice(0, 10).join(', ')} and 2 more`])
  })

  it('replace a control, format or separator character in a title, so the notes stay valid', () => {
    const notes = renderNotes({ version: '1.0.0-nightly.2', commit: B, previous: { version: '1.0.0-nightly.1', commit: A }, changes: [change(7, 'fix: a\u0007bell‮and line (#7)')] })
    expect(notes).toContain('- #7 fix: a?bell?and?line (#7)\n')
    expect(isValidNotes(Buffer.from(notes))).toBe(true)
  })

  it('count the changes that do not fit, so the notes stay within their size limit', () => {
    const changes = Array.from({ length: 2000 }, (_, index) => change(index + 1, `feat: change number ${String(index + 1)} with a long title that fills the notes quickly`))
    const notes = renderNotes({ version: '1.0.0-nightly.2', commit: B, previous: { version: '1.0.0-nightly.1', commit: A }, changes })
    expect(Buffer.byteLength(notes)).toBeLessThanOrEqual(RELEASE_FILE_SIZE_LIMITS.notes)
    expect(notes).toMatch(/\n- and \d+ more; git log --first-parent a{12}\.\.b{12} lists them all\n$/u)
    expect(isValidNotes(Buffer.from(notes))).toBe(true)
  })
})

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('the build phase\'s refusals before it writes anything', () => {
  /** Fake dependencies that record every git call and fail on any command, signing or re-signing. */
  function fakes(test: TestContext, answers: { readonly runs?: (commit: string) => readonly CheckRun[] | Error, readonly view?: 'reaches-signer', readonly revList?: string } = {}): { readonly deps: JobDeps, readonly request: BuildRequest, readonly git: string[][], readonly lines: string[] } {
    const directory = scratchDirectory(test)
    const closed = closedSigner(test, directory)
    const [git, lines] = [[] as string[][], [] as string[]]
    const forbidden = (what: string) => () => {
      throw new Error(`the build phase ${what}`)
    }
    const deps: JobDeps = {
      repository: directory,
      git: async (args) => {
        git.push([...args])
        if (args[0] === 'rev-list') return { status: 0, stdout: answers.revList ?? `${B}\n${A}\n` }
        if (args[0] === 'show') return { status: 0, stdout: '' }
        return { status: 0, stdout: '' }
      },
      run: forbidden('ran a command'),
      view: () => closed.view(answers.view === 'reaches-signer' ? { sudo: () => 'rights' } : {}),
      checkRuns: async (_, commit) => {
        const answer = answers.runs?.(commit) ?? [{ id: 1, name: 'gates', status: 'completed', conclusion: 'success' }]
        if (answer instanceof Error) throw answer
        return answer
      },
      labelled: forbidden('read labels'),
      clearStages: forbidden('cleared build stages'),
      refusedRoots: forbidden('read refused roots'),
      refusedKeys: forbidden('read refused keys'),
      installedLockfile: forbidden('read the installed lockfile'),
      resign: forbidden('re-signed'),
      say: line => lines.push(line),
      now: () => 0,
    }
    const request = parseNightlyJobArgs(['build', '--channel', join(directory, 'channel'), '--work', join(directory, 'work'), '--handoff', join(directory, 'handoff'), '--signer-dir', closed.keys, '--repository', 'example/delorun', '--required-check', 'gates', '--dry-run']) as BuildRequest
    return { deps, request, git, lines }
  }

  it('stops at a failed isolation check, before git runs', async (test) => {
    const { deps, request, git, lines } = fakes(test, { view: 'reaches-signer' })
    expect(await buildPhase({ ...request, dryRun: false }, deps)).toBe(1)
    expect(git).toEqual([])
    expect(lines.join('\n')).toContain('nightly build: refused: this account reaches the signer\'s files or can become another account')
    expect(existsSync(request.work)).toBe(false)
  })

  it('says that the last commits report no check runs, without claiming why', async (test) => {
    const { deps, request, lines } = fakes(test, { runs: () => [] })
    expect(await buildPhase({ ...request, dryRun: false }, deps)).toBe(1)
    expect(lines.join('\n')).toContain('nightly build: refused: no check runs on the last 2 commits of main, so none passed gates; GitHub Actions makes check runs, and switching it on is the owner\'s')
    expect(existsSync(join(request.handoff, 'handoff.json'))).toBe(false)
  })

  it('takes only full commit ids from git, so the closure is built and stamped at a full commit', async (test) => {
    const { deps, request, lines } = fakes(test, { revList: `${B.slice(0, 12)}\n${A.slice(0, 7)}\n` })
    expect(await buildPhase(request, deps)).toBe(1)
    expect(lines.join('\n')).toContain('nightly build: refused: origin/main lists no commit')
  })

  it.runIf(existsSync('/dev/shm') && statSync('/dev/shm').dev !== statSync(tmpdir()).dev)('refuses a --handoff on another file system than --work, before the checkout', async (test) => {
    const { deps, request, git, lines } = fakes(test)
    const elsewhere = mkdtempSync('/dev/shm/delorun-nightly-job-')
    test.onTestFinished(() => rmSync(elsewhere, { recursive: true, force: true }))
    const handoff = join(elsewhere, 'handoff')
    expect(await buildPhase({ ...request, handoff, dryRun: false }, deps)).toBe(1)
    expect(lines.join('\n')).toContain(`nightly build: refused: --work ${request.work} and --handoff ${handoff} are on different file systems`)
    expect(git.map(args => args[0])).not.toContain('checkout')
    expect(existsSync(handoff)).toBe(false)
  })

  it('refuses when no commit passed the required checks, and when the check runs cannot be read', async (test) => {
    const failing = fakes(test, { runs: () => [{ id: 1, name: 'gates', status: 'completed', conclusion: 'failure' }] })
    expect(await buildPhase(failing.request, failing.deps)).toBe(1)
    expect(failing.lines.join('\n')).toContain('none of the newest 2 commits of main passed gates')
    const unread = fakes(test, { runs: () => new Error('GitHub answered 403') })
    expect(await buildPhase(unread.request, unread.deps)).toBe(1)
    expect(unread.lines.join('\n')).toContain(`GitHub's check runs for ${B} could not be read (GitHub answered 403)`)
  })

  it('picks the newest commit that passed, and a dry run prints the version, the commit and the notes, writing nothing', async (test) => {
    const { deps, request, git, lines } = fakes(test, { runs: commit => commit === B ? [{ id: 1, name: 'gates', status: 'completed', conclusion: 'failure' }] : [{ id: 1, name: 'gates', status: 'completed', conclusion: 'success' }] })
    expect(await buildPhase(request, deps)).toBe(0)
    expect(lines).toEqual([
      `nightly build: 1.0.0-nightly.1 at ${A}, the first nightly`,
      'nightly build: the notes:',
      `  Delorun 1.0.0-nightly.1, built at ${A}.`,
      '  The first nightly: there is no earlier nightly to list changes since.',
      `nightly build: a run would check out ${A}, build and stamp the closure, run the installed smoke on it with throwaway keys and a stand-in log, run shake's nightly set on its linux-x64 build, and write the hand-off to ${request.handoff}; a dry run builds, signs and logs nothing`,
    ])
    expect(git.map(args => args[0])).toEqual(['fetch', 'rev-list'])
    expect(existsSync(request.work)).toBe(false)
    expect(existsSync(request.handoff)).toBe(false)
  })

  it('shake-nightly-dry-run: names the shake step a run would take, and its skip when the closure carries no linux-x64 build', async (test) => {
    const { deps, request, lines } = fakes(test, { runs: () => [{ id: 1, name: 'gates', status: 'completed', conclusion: 'success' }] })
    expect(await buildPhase({ ...request, platforms: ['darwin-arm64'] }, deps)).toBe(0)
    expect(lines.at(-1)).toContain('the installed smoke on it with throwaway keys and a stand-in log, skip shake, which needs a linux-x64 build, and write the hand-off')
  })
})

describe.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)('publish\'s copy of the hand-off', () => {
  /** The signer's account number here; this process's account owns the hand-off, as the build account would. */
  const SIGNER = 2002
  const KEY = Buffer.from('-----BEGIN PRIVATE KEY-----\nthe nightly targets key\n-----END PRIVATE KEY-----\n')
  const VERSION = '1.0.0-nightly.1'
  const STAMP = `closure-${VERSION}.built.json`

  /** A release hand-off as the build account writes one, the signer's key directory and its work directory. */
  interface Folders {
    readonly directory: string
    readonly keys: string
    readonly handoff: string
    readonly closure: string
    readonly work: string
  }

  /**
   * Write the folders. The closure holds a large file, copied first, and an empty `targets.pem`, a name the key directory holds too.
   * @param test - the running test.
   * @returns them.
   */
  function folders(test: TestContext): Folders {
    const directory = realpathSync(scratchDirectory(test))
    const keys = join(directory, 'keys')
    mkdirSync(keys, { mode: 0o700 })
    writeFileSync(join(keys, 'targets.pem'), KEY, { mode: 0o600 })
    const handoff = join(directory, 'handoff')
    const closure = join(handoff, `closure-${VERSION}`)
    mkdirSync(closure, { recursive: true, mode: 0o755 })
    writeFileSync(join(handoff, 'handoff.json'), handoffText({ kind: 'release', version: VERSION, commit: A, previous: null, platforms: ['linux-x64'] }))
    writeFileSync(join(closure, 'a.tar.gz'), Buffer.alloc(256 * 1024, 7))
    writeFileSync(join(closure, 'targets.pem'), '')
    writeFileSync(join(handoff, STAMP), '{"stamp":true}\n')
    writeFileSync(join(handoff, 'notes.txt'), 'Delorun 1.0.0-nightly.1.\n')
    const work = join(directory, 'work')
    mkdirSync(work, { mode: 0o700 })
    return { directory, keys, handoff, closure, work }
  }

  /**
   * Open the hand-off once, copy it into the work directory and close it.
   * @param from - the folders.
   * @param afterEach - called after each copied file.
   * @returns the copies.
   */
  function copy(from: Folders, afterEach?: (name: string) => void): HandoffCopies {
    const opened = openHandoff(from.handoff, SIGNER)
    try {
      return copyHandoff(opened, from.work, SIGNER, afterEach)
    } finally {
      closeSync(opened.fd)
    }
  }

  /**
   * The files under a directory that hold the key.
   * @param directory - the directory.
   * @returns their paths.
   */
  function holdingKey(directory: string): string[] {
    return readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).filter(path => readFileSync(path).includes(KEY))
  }

  /**
   * Put a link to the key where a hand-off file was.
   * @param path - the file.
   * @param from - the folders.
   */
  function keyLink(path: string, from: Folders): void {
    rmSync(path, { recursive: true, force: true })
    symlinkSync(join(from.keys, 'targets.pem'), path)
  }

  it('copies the closure, its stamp and the notes, 0600 in a closure directory made 0700', (test) => {
    const from = folders(test)
    const copies = copy(from)
    expect(statSync(copies.closure).mode & 0o777).toBe(0o700)
    for (const path of [join(copies.closure, 'a.tar.gz'), join(copies.closure, 'targets.pem'), copies.stamp, copies.notes]) expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(copies.closure, 'a.tar.gz'))).toEqual(Buffer.alloc(256 * 1024, 7))
    expect(readFileSync(copies.stamp, 'utf8')).toBe('{"stamp":true}\n')
    expect(readFileSync(copies.notes, 'utf8')).toBe('Delorun 1.0.0-nightly.1.\n')
  })

  it('keeps reading the closure directory it opened when the build account swaps it for a link to the key directory mid-copy, so the key never leaves its folder', (test) => {
    const from = folders(test)
    const copies = copy(from, (name) => {
      if (name !== 'a.tar.gz') return
      renameSync(from.closure, `${from.closure}.aside`)
      symlinkSync(from.keys, from.closure)
    })
    expect(readFileSync(join(copies.closure, 'targets.pem'))).toEqual(Buffer.alloc(0))
    expect(holdingKey(from.work)).toEqual([])
  })

  it('keeps reading the hand-off folder it opened when the build account swaps it for a link mid-copy', (test) => {
    const from = folders(test)
    const decoy = join(from.directory, 'decoy')
    const copies = copy(from, (name) => {
      if (name !== 'a.tar.gz') return
      mkdirSync(decoy)
      symlinkSync(from.keys, join(decoy, `closure-${VERSION}`))
      symlinkSync(join(from.keys, 'targets.pem'), join(decoy, STAMP))
      symlinkSync(join(from.keys, 'targets.pem'), join(decoy, 'notes.txt'))
      renameSync(from.handoff, `${from.handoff}.aside`)
      symlinkSync(decoy, from.handoff)
    })
    expect(readFileSync(join(copies.closure, 'targets.pem'))).toEqual(Buffer.alloc(0))
    expect(readFileSync(copies.stamp, 'utf8')).toBe('{"stamp":true}\n')
    expect(readFileSync(copies.notes, 'utf8')).toBe('Delorun 1.0.0-nightly.1.\n')
    expect(holdingKey(from.work)).toEqual([])
  })

  it.for([
    { what: 'the hand-off folder is a link', change: (from: Folders) => {
      renameSync(from.handoff, `${from.handoff}.real`)
      symlinkSync(`${from.handoff}.real`, from.handoff)
    }, reason: 'handoff is a link or not a directory' },
    { what: 'handoff.json is a link', change: (from: Folders) => keyLink(join(from.handoff, 'handoff.json'), from), reason: 'handoff.json is a link; a hand-off holds regular files only' },
    { what: 'the closure directory is a link', change: (from: Folders) => {
      rmSync(from.closure, { recursive: true })
      symlinkSync(from.keys, from.closure)
    }, reason: `closure-${VERSION} is a link or not a directory` },
    { what: 'a closure file is a link', change: (from: Folders) => keyLink(join(from.closure, 'targets.pem'), from), reason: 'targets.pem is a link; a hand-off holds regular files only' },
    { what: 'a closure entry is a directory', change: (from: Folders) => mkdirSync(join(from.closure, 'nested')), reason: 'nested is not a regular file; a hand-off holds regular files only' },
    { what: 'the stamp is a link', change: (from: Folders) => keyLink(join(from.handoff, STAMP), from), reason: `${STAMP} is a link; a hand-off holds regular files only` },
    { what: 'the notes are a link', change: (from: Folders) => keyLink(join(from.handoff, 'notes.txt'), from), reason: 'notes.txt is a link; a hand-off holds regular files only' },
  ])('refuses the copy when $what, and copies no key', ({ change, reason }, test) => {
    const from = folders(test)
    change(from)
    expect(() => copy(from)).toThrow(reason)
    expect(holdingKey(from.work)).toEqual([])
  })

  it('refuses a closure file, a closure or notes over their limits, and writes nothing of an oversized closure', (test) => {
    const large = folders(test)
    truncateSync(join(large.closure, 'targets.pem'), MAX_ARCHIVE_BYTES + 1)
    expect(() => copy(large)).toThrow(`targets.pem holds ${String(MAX_ARCHIVE_BYTES + 1)} bytes, more than ${String(MAX_ARCHIVE_BYTES)}`)
    expect(readdirSync(large.work)).toEqual([])

    const heavy = folders(test)
    for (let index = 0; index < CLOSURE_TOTAL_LIMIT / MAX_ARCHIVE_BYTES; index++) {
      writeFileSync(join(heavy.closure, `part-${String(index)}`), '')
      truncateSync(join(heavy.closure, `part-${String(index)}`), MAX_ARCHIVE_BYTES)
    }
    expect(() => copy(heavy)).toThrow(`more than ${String(CLOSURE_TOTAL_LIMIT)}`)
    expect(readdirSync(heavy.work)).toEqual([])

    const many = folders(test)
    for (let index = 0; index < CLOSURE_ENTRIES_LIMIT; index++) writeFileSync(join(many.closure, `entry-${String(index)}`), '')
    expect(() => copy(many)).toThrow(`holds ${String(CLOSURE_ENTRIES_LIMIT + 2)} entries, more than ${String(CLOSURE_ENTRIES_LIMIT)}`)

    const long = folders(test)
    writeFileSync(join(long.handoff, 'notes.txt'), 'x'.repeat(RELEASE_FILE_SIZE_LIMITS.notes + 1))
    expect(() => copy(long)).toThrow(`notes.txt holds ${String(RELEASE_FILE_SIZE_LIMITS.notes + 1)} bytes, more than ${String(RELEASE_FILE_SIZE_LIMITS.notes)}`)
  })

  it('refuses a hand-off file that is the signer\'s own, as a hard link to one would be', (test) => {
    const from = folders(test)
    const directory = openSync(from.handoff, constants.O_RDONLY | constants.O_DIRECTORY)
    try {
      const shown = join(from.handoff, 'notes.txt')
      expect(() => openEntry(directory, 'notes.txt', shown, RELEASE_FILE_SIZE_LIMITS.notes, process.getuid!())).toThrow(`${shown} belongs to this account; a hand-off file is the build account's, never the signer's own`)
      const opened = openEntry(directory, 'notes.txt', shown, RELEASE_FILE_SIZE_LIMITS.notes, SIGNER)
      closeSync(opened.fd)
      expect(opened.size).toBe(Buffer.byteLength('Delorun 1.0.0-nightly.1.\n'))
    } finally {
      closeSync(directory)
    }
  })

  it('refuses a hand-off folder or closure directory that is the signer\'s own or that every account may write', (test) => {
    const from = folders(test)
    expect(() => openHandoff(from.handoff, process.getuid!())).toThrow(`${from.handoff} belongs to this account; a hand-off is the build account's, never the signer's own`)
    chmodSync(from.handoff, 0o757)
    expect(() => openHandoff(from.handoff, SIGNER)).toThrow(`${from.handoff} is writable by every account`)
    chmodSync(from.handoff, 0o755)
    chmodSync(from.closure, 0o757)
    expect(() => copy(from)).toThrow(`closure-${VERSION} is writable by every account`)
  })
})

describe.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)('publish\'s work directory', () => {
  it('is this account\'s directory, which no other account can write or enter, under directories no other account can write', (test) => {
    const directory = realpathSync(scratchDirectory(test))
    const work = join(directory, 'work')
    mkdirSync(work, { mode: 0o700 })
    const uid = process.getuid!()
    expect(workRefusal(work, uid)).toBeUndefined()
    expect(workRefusal(work, uid + 1)).toBe(`${work} belongs to account ${String(uid)}, not to this account`)
    chmodSync(work, 0o755)
    expect(workRefusal(work, uid)).toBe(`${work} has mode 755, so another account can write or enter it`)
    chmodSync(work, 0o700)
    chmodSync(directory, 0o777)
    test.onTestFinished(() => chmodSync(directory, 0o700))
    expect(workRefusal(work, uid)).toBe(`${directory}, above --work, has mode 777, so another account could replace --work`)
    chmodSync(directory, 0o700)
    const link = join(directory, 'link')
    symlinkSync(work, link)
    expect(workRefusal(link, uid)).toBe(`${link} is a link; --work and every directory above it must be directories, not links`)
  })

  it('refuses an unsafe --work before publish takes its lock or reads the hand-off', async (test) => {
    const directory = realpathSync(scratchDirectory(test))
    const keys = join(directory, 'keys')
    mkdirSync(keys, { mode: 0o700 })
    const work = join(directory, 'work')
    mkdirSync(work, { mode: 0o755 })
    const lines: string[] = []
    const forbidden = (what: string) => () => {
      throw new Error(`publish ${what}`)
    }
    const deps: JobDeps = {
      repository: directory,
      git: forbidden('ran git'),
      run: forbidden('ran a command'),
      view: () => signerView(keys),
      checkRuns: forbidden('read check runs'),
      labelled: forbidden('read labels'),
      clearStages: forbidden('cleared build stages'),
      refusedRoots: forbidden('read refused roots'),
      refusedKeys: forbidden('read refused keys'),
      installedLockfile: forbidden('read the installed lockfile'),
      resign: forbidden('re-signed'),
      say: line => lines.push(line),
      now: () => 0,
    }
    const request = parseNightlyJobArgs(['publish', '--handoff', join(directory, 'handoff'), '--channel', join(directory, 'channel'), '--root', join(keys, '1.root.json'), '--keys', keys, '--state', join(keys, 'state.json'), '--work', work, '--signer-dir', keys, ...LOG]) as PublishRequest
    expect(await publishPhase(request, deps)).toBe(1)
    expect(lines).toEqual([
      `nightly publish: refused: ${work} has mode 755, so another account can write or enter it`,
      'nightly publish: next: make --work a 0700 directory of this account, under directories that only this account or root can write',
    ])
    expect(readdirSync(work)).toEqual([])
  })
})
