/**
 * The nightly job's command line, its notes and the refusals its build phase makes before it writes anything, against
 * fake git, fake check runs and an empty scratch channel. The phases' signing, logging and hand-off run on test keys and
 * a stand-in log in `nightly-job.integration.spec.ts`.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import { isValidNotes, RELEASE_FILE_SIZE_LIMITS, TIMESTAMP_RESIGN_INTERVAL_SECONDS } from '@delorun/contract-release-manifest'
import { buildPhase, EXIT_INSTALL, flagLines, lockfilePackages, main, parseNightlyJobArgs, pullRequestNumber, renderNotes, RESIGN_DUE_SECONDS, unpassedChecks, type BuildRequest, type CheckRun, type JobDeps, type MergedChange } from '../../scripts/nightly.ts'
import { closedSigner } from './job-views.ts'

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
    expect(parseNightlyJobArgs(BUILD)).toMatchObject({ phase: 'build', repository: 'example/delorun', requiredChecks: ['gates'], platforms: ['linux-x64'], dryRun: false })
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

  it('takes the latest run of each required check, and wants every one completed with success', () => {
    expect(unpassedChecks([run(1, 'gates', 'completed', 'success')], ['gates'])).toEqual([])
    expect(unpassedChecks([run(1, 'gates', 'completed', 'success'), run(2, 'gates', 'completed', 'failure')], ['gates'])).toEqual(['gates'])
    expect(unpassedChecks([run(2, 'gates', 'completed', 'success'), run(1, 'gates', 'completed', 'failure')], ['gates'])).toEqual([])
    expect(unpassedChecks([run(1, 'gates', 'in_progress', null)], ['gates'])).toEqual(['gates'])
    expect(unpassedChecks([run(1, 'gates', 'completed', 'success')], ['gates', 'docker'])).toEqual(['docker'])
    expect(unpassedChecks([], ['gates'])).toEqual(['gates'])
  })

  it('reads the pull request a squash merge or a merge commit names', () => {
    expect(pullRequestNumber('feat(release): the nightly job (#165)')).toBe(165)
    expect(pullRequestNumber('Merge pull request #12 from someone/branch')).toBe(12)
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
  function fakes(test: TestContext, answers: { readonly runs?: (commit: string) => readonly CheckRun[] | Error, readonly view?: 'reaches-signer' } = {}): { readonly deps: JobDeps, readonly request: BuildRequest, readonly git: string[][], readonly lines: string[] } {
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
        if (args[0] === 'rev-list') return { status: 0, stdout: `${B}\n${A}\n` }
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

  it('names GitHub Actions when no commit reports a check run', async (test) => {
    const { deps, request, lines } = fakes(test, { runs: () => [] })
    expect(await buildPhase({ ...request, dryRun: false }, deps)).toBe(1)
    expect(lines.join('\n')).toContain('GitHub reports no check run for the newest 2 commits of main, so none passed gates; check runs need GitHub Actions on')
    expect(existsSync(join(request.handoff, 'handoff.json'))).toBe(false)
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
      `nightly build: a run would check out ${A}, build and stamp the closure, run the installed smoke on it with throwaway keys and a stand-in log, and write the hand-off to ${request.handoff}; a dry run builds, signs and logs nothing`,
    ])
    expect(git.map(args => args[0])).toEqual(['fetch', 'rev-list'])
    expect(existsSync(request.work)).toBe(false)
    expect(existsSync(request.handoff)).toBe(false)
  })
})
