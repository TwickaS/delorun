/**
 * What the launcher prints for each refusal, in `@delorun/home`'s refusal format: what Delorun did, why with the code, and
 * what the person can do, for every install failure, every runtime-store failure, a refused home and a refused
 * release-log check, with the store's remedies as commands for the profile; every refusal redacted, and a failure the
 * launcher did not catch reported the same way.
 */
import { EventEmitter } from 'node:events'
import { statfsSync, type StatsFs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HomeLayoutError, homeLayoutDescriber } from '@delorun/home'
import { fileSystemDescriber, InstallError, installDescriber, installRemedies, watchLimitDescriber, type InstallErrorCode } from '@delorun/install'
import { ReleaseLogRefusalError } from '@delorun/release-verify/errors'
import { LogUnreachableError } from '@delorun/release-verify/online'
import { RELEASE_VERIFY_DESCRIBERS } from '@delorun/release-verify/refusal'
import { RuntimeStoreError, runtimeStoreDescriber, type RuntimeRemedy } from '@delorun/runtime-store'
import { installLauncherLastResort, LAUNCHER_DESCRIBERS, LAUNCHER_EXIT, LAUNCHER_NO_LOG_POINTER, noteLauncherHome, refusalFor } from '../src/refusals.ts'

// The full-disk refusal reads the room left on a disk; its specs answer for the disk instead of reading this machine's.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, statfsSync: vi.fn(actual.statfsSync) }
})

const CONTEXT = { home: '/home/.delorun', profile: 'work' }

describe('an install refusal', () => {
  const leads: ReadonlyArray<readonly [InstallErrorCode, string]> = [
    ['DOWNLOAD_REFUSED', 'Delorun refused to download the source.'],
    ['DOWNLOAD_FAILED', 'The download of the source did not finish.'],
    ['NO_SPACE', 'Delorun stopped because there is no room left to write to the source. Nothing was installed.'],
    ['NOT_WRITABLE', 'Delorun stopped because it cannot write to the source. Nothing was installed.'],
    ['INSTALL_VERIFY_FAILED', 'Delorun refused release the source, which did not verify. Nothing was installed.'],
    ['ARCHIVE_REFUSED', 'Delorun refused the runtime archive the source. Nothing was installed.'],
    ['RELEASE_LOG_FAILED', 'Delorun refused the source because its release-log check failed.'],
    ['RELEASE_NOT_OFFERED', 'Delorun did not install that release.'],
    ['PLATFORM_NOT_RELEASED', 'Release the source has no runtime for this computer. Nothing was installed.'],
    ['RELEASE_METADATA_INVALID', 'Delorun could not read the release metadata at the source. Nothing was installed.'],
    ['TRUST_STATE_INVALID', 'Delorun could not read what it stored about verified releases. Nothing was installed.'],
    ['NO_TRUSTED_ROOT', 'This launcher cannot verify any release.'],
  ]

  for (const [code, lead] of leads) {
    it(`leads with what Delorun did for ${code}, then why, then the remedies`, () => {
      const refusal = refusalFor(new InstallError(code, 'the source', 'what is wrong'), CONTEXT)
      expect(refusal.text).toBe(`${lead}\nWhy: ${code}: what is wrong\nWhat you can do:\n${installRemedies(code).map(remedy => `  ${remedy}\n`).join('')}`)
      expect(refusal.remedies).toEqual(installRemedies(code))
      expect(refusal.exit).toBe(LAUNCHER_EXIT.failed)
    })
  }

  it('never offers a release-log failure as something to retry, and offers a lost connection as one', () => {
    expect(installRemedies('RELEASE_LOG_FAILED')[0]).toContain('report this if it repeats')
    expect(installRemedies('DOWNLOAD_FAILED')).toEqual(['Check this computer\'s connection, then run the same command again.'])
  })
})

describe('a runtime store refusal', () => {
  const leads: ReadonlyArray<readonly [RuntimeStoreError['code'], string]> = [
    ['RUNTIME_CHANGED', 'Delorun did not start the installed runtime.'],
    ['RUNTIME_INCOMPATIBLE', 'Delorun did not start the installed runtime.'],
    ['ROOT_NOT_ANCHORED', 'Delorun did not start the installed runtime.'],
    ['NO_ACTIVE_RUNTIME', 'Delorun found no installed runtime to start.'],
    ['STORE_BUSY', 'Another Delorun command is changing the installed runtimes.'],
    ['POINTER_REPLACE_FAILED', 'Delorun did not change which runtime is active.'],
    ['POINTER_CHANGED', 'Delorun did not change which runtime is active.'],
    ['NOT_INSTALLED', 'Delorun did not change which runtime is active.'],
    ['NO_PREVIOUS', 'Delorun did not change which runtime is active.'],
    ['INSTALL_VERIFY_FAILED', 'Delorun refused the release it downloaded.'],
  ]

  for (const [code, lead] of leads) {
    it(`leads with what Delorun did for ${code}, then why`, () => {
      const refusal = refusalFor(new RuntimeStoreError(code, '/home/.delorun/runtimes', 'what is wrong'), CONTEXT)
      expect(refusal.text).toBe(`${lead}\nWhy: ${code}: what is wrong\n`)
      expect(refusal.remedies).toEqual([])
    })
  }

  it('offers each remedy the store names as a command for the profile', () => {
    const remedies: readonly RuntimeRemedy[] = ['reinstall', 'rollback', 'update', 'launcher-update']
    const refusal = refusalFor(new RuntimeStoreError('RUNTIME_CHANGED', '/home/.delorun/runtimes', 'what is wrong', remedies), CONTEXT)
    expect(refusal.text.split('\n').slice(2, -1)).toEqual([
      'What you can do:',
      '  Repair the installation: npx delorun@latest repair (see Troubleshooting, #repair, in the guide).',
      '  Go back to the version before the last update: delorun recover rollback --profile work',
      '  Update the runtime: delorun update --profile work',
      '  Update the launcher to a version that reads this runtime.',
    ])
  })
})

describe('a refused home or release-log check', () => {
  it('names the path, the code and the fix of a refused home', () => {
    const refusal = refusalFor(new HomeLayoutError('HOME_MODE', '/home/.delorun', '/home/.delorun has mode 0755', 'chmod 700 /home/.delorun'), CONTEXT)
    expect(refusal.text).toBe('Delorun stopped before using /home/.delorun.\nWhy: HOME_MODE: /home/.delorun has mode 0755\nWhat you can do:\n  Fix it with: chmod 700 /home/.delorun\n')
  })

  it('names the check that refused and what the log did', () => {
    expect(refusalFor(new ReleaseLogRefusalError('consistency-proof-invalid', 'the log forked'), CONTEXT).text).toContain('Why: consistency-proof-invalid: the log forked\n')
    expect(refusalFor(new LogUnreachableError('the connection was reset'), CONTEXT).text).toBe('Delorun could not reach the release log.\nWhy: the connection was reset\nWhat you can do:\n  Check this computer\'s connection, then run the same command again.\n')
  })
})

describe('a full disk', () => {
  // The launcher's first write on a full disk is its release-log record, a write to an open file: Node names no path.
  const home = join(tmpdir(), 'delorun-launcher-full-disk', '.delorun')
  const write = Object.assign(new Error('ENOSPC: no space left on device, write'), { errno: -28, code: 'ENOSPC', syscall: 'write' })
  const full: StatsFs = { type: 0, bsize: 4096, blocks: 1_000_000, bfree: 0, bavail: 0, files: 100_000, ffree: 1000 }

  afterEach(() => {
    vi.mocked(statfsSync).mockRestore()
  })

  it('names the home\'s disk, the room left on it and what to do, for a write that names no path (#270)', () => {
    vi.mocked(statfsSync).mockReturnValue(full)
    const refusal = refusalFor(write, { home, profile: 'work' })
    expect(refusal.text).toBe([
      `Delorun stopped because there is no room left to write to ${home}.`,
      `Why: NO_SPACE: the disk that holds ${home} is full: less than 1 kB was free when a file there could not be written (ENOSPC: no space left on device, write)`,
      'What you can do:',
      ...installRemedies('NO_SPACE').map(remedy => `  ${remedy}`),
      '',
    ].join('\n'))
    expect(refusal).toMatchObject({ exit: LAUNCHER_EXIT.failed, remedies: installRemedies('NO_SPACE') })
  })

  it('names the home the launcher resolved in a failure it did not catch', () => {
    vi.mocked(statfsSync).mockReturnValue(full)
    const emitter = new EventEmitter()
    const output: string[] = []
    const uninstall = installLauncherLastResort({ process: emitter, stderr: text => { output.push(text) }, exit: () => {} })
    try {
      noteLauncherHome(home)
      emitter.emit('uncaughtException', write)
    } finally {
      uninstall()
    }
    expect(output.join('').split('\n').slice(0, 2)).toEqual([
      `Delorun stopped because there is no room left to write to ${home}.`,
      `Why: NO_SPACE: the disk that holds ${home} is full: less than 1 kB was free when a file there could not be written (ENOSPC: no space left on device, write)`,
    ])
  })
})

describe('the launcher\'s describers', () => {
  it('are the packages\' own, the ones delorun composes too', () => {
    expect(LAUNCHER_DESCRIBERS).toEqual([homeLayoutDescriber, installDescriber, runtimeStoreDescriber, ...RELEASE_VERIFY_DESCRIBERS, fileSystemDescriber, watchLimitDescriber])
  })
})

describe('any other failure', () => {
  it('is reported with its own message, no stack and no remedy', () => {
    expect(refusalFor(new Error('the disk is full'), CONTEXT)).toEqual({ text: 'Delorun stopped: the disk is full\n', exit: LAUNCHER_EXIT.failed, remedies: [] })
    expect(refusalFor('plain text', CONTEXT).text).toBe('Delorun stopped: plain text\n')
  })
})

/** A provider key in the form `@delorun/logs`'s redactor specs use. */
const PROVIDER_KEY = ['sk', '0123456789abcdef0123456789abcdef'].join('-')

describe('a refusal carrying a secret', () => {
  it('prints it redacted, through a described error and through the message no describer knows', () => {
    expect(refusalFor(new Error(`the proxy sent ${PROVIDER_KEY}`), CONTEXT).text).toBe('Delorun stopped: the proxy sent [redacted:provider-key]\n')
    const described = refusalFor(new InstallError('DOWNLOAD_FAILED', 'the source', `the host answered ${PROVIDER_KEY}`), CONTEXT).text
    expect(described).toContain('Why: DOWNLOAD_FAILED: the host answered [redacted:provider-key]\n')
    expect(described).not.toContain(PROVIDER_KEY)
  })
})

describe('the launcher\'s last-resort handler', () => {
  it('prints a failure the launcher did not catch as a redacted refusal without a stack, and exits 1, once per process', () => {
    const emitter = new EventEmitter()
    const output: string[] = []
    const exit = vi.fn()
    const uninstall = installLauncherLastResort({ process: emitter, stderr: text => { output.push(text) }, exit })
    expect(() => installLauncherLastResort({ process: emitter, stderr: () => {}, exit: () => {} })).toThrow('already installed')
    emitter.emit('unhandledRejection', new TypeError(`fetch ${PROVIDER_KEY} failed`))
    expect(output.join('')).toBe(`Delorun stopped: fetch [redacted:provider-key] failed\nWhat you can do:\n  ${LAUNCHER_NO_LOG_POINTER}\n`)
    expect(exit).toHaveBeenCalledWith(1)
    uninstall()
    expect(emitter.listenerCount('unhandledRejection')).toBe(0)
  })
})
