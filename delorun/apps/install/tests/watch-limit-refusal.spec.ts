/**
 * The words for this computer's limit of watched folders (#293): `fs.watch`'s `ENOSPC`, which is not a full disk, reads
 * as `WATCH_LIMIT` with the limit's name, its value and the two remedies, and a full disk still reads as `NO_SPACE`.
 */
import { describe, expect, it } from 'vitest'
import { describeFailure } from '@delorun/home'
import { fileSystemDescriber } from '../src/file-system-refusal.ts'
import { currentWatchLimit, isWatchLimitFailure, RAISED_WATCH_LIMIT, watchLimitDescriber, watchLimitFacts, watchLimitRefusal, watchLimitWarning, WATCH_LIMIT_SETTING } from '../src/watch-limit-refusal.ts'

const HOME = '/h'

/**
 * An error as Node raises it.
 * @param code - the errno code.
 * @param syscall - the system call, or undefined for none.
 * @param path - the path it names.
 * @returns the error.
 */
function failure(code: string, syscall: string | undefined, path = '/h/plugin'): Error {
  return Object.assign(new Error(`${code}: failed, ${syscall ?? 'nothing'} '${path}'`), { errno: -28, code, path, ...syscall === undefined ? {} : { syscall } })
}

describe('which failures are the watch limit', () => {
  it('accepts ENOSPC from a call that adds a watch, and nothing else', () => {
    expect(isWatchLimitFailure(failure('ENOSPC', 'watch'))).toBe(true)
    expect(isWatchLimitFailure(failure('ENOSPC', 'inotify_add_watch'))).toBe(true)
    // A full disk, a write with no call named, and another error of a watch are not the limit.
    for (const [code, syscall] of [['ENOSPC', 'write'], ['ENOSPC', 'open'], ['ENOSPC', undefined], ['EACCES', 'watch'], ['EMFILE', 'watch'], ['EDQUOT', 'watch']] as const) {
      expect(isWatchLimitFailure(failure(code, syscall)), `${code} ${String(syscall)}`).toBe(false)
    }
  })

  it('leaves a full disk to the file-system describer, listed before it, and takes the watch from the plain report', () => {
    const describers = [fileSystemDescriber, watchLimitDescriber]
    expect(describeFailure(failure('ENOSPC', 'write'), describers, { home: HOME }).reason).toMatch(/^NO_SPACE/u)
    expect(describeFailure(failure('ENOSPC', 'watch'), describers, { home: HOME }).reason).toMatch(/^WATCH_LIMIT/u)
    expect(describeFailure(failure('EACCES', 'watch'), describers, { home: HOME }).lead).toMatch(/^Delorun stopped: EACCES/u)
  })
})

describe('the words', () => {
  it('names the Linux setting, its value now, the folder, and a raise that needs root and survives a restart', () => {
    const refusal = watchLimitRefusal(failure('ENOSPC', 'watch'), { path: '/h/plugin', limit: 65_536, platform: 'linux' })
    expect(refusal.reason).toBe(`WATCH_LIMIT: this computer's limit of watched folders is used up (${WATCH_LIMIT_SETTING}, now 65536), so Delorun could not watch /h/plugin; other programs, such as editors and bundlers, hold most of them`)
    expect(refusal.remedies).toEqual([
      `Raise the limit, which needs root: sudo sysctl ${WATCH_LIMIT_SETTING}=${String(RAISED_WATCH_LIMIT)}. To keep it after a restart: echo ${WATCH_LIMIT_SETTING}=${String(RAISED_WATCH_LIMIT)} | sudo tee /etc/sysctl.d/90-delorun-watches.conf`,
      'Or close other programs that watch many folders, such as editors and bundlers, then run the same command again.',
    ])
  })

  it('raises a limit already at or above the usual value to twice its value, so the remedy always raises it', () => {
    const remedies = watchLimitRefusal(failure('ENOSPC', 'watch'), { path: undefined, limit: RAISED_WATCH_LIMIT, platform: 'linux' }).remedies
    expect(remedies[0]).toContain(`${WATCH_LIMIT_SETTING}=${String(RAISED_WATCH_LIMIT * 2)}`)
  })

  it('leaves out the value it cannot read, and the Linux setting and its command off Linux', () => {
    expect(watchLimitRefusal(failure('ENOSPC', 'watch'), { path: undefined, limit: undefined, platform: 'linux' }).reason).toContain(`(${WATCH_LIMIT_SETTING}), so Delorun could not watch a folder`)
    const elsewhere = watchLimitRefusal(failure('ENOSPC', 'watch'), { path: '/h/plugin', limit: undefined, platform: 'darwin' })
    expect(elsewhere.reason).not.toContain(WATCH_LIMIT_SETTING)
    expect(elsewhere.remedies).toEqual(['Close other programs that watch many folders, such as editors and bundlers, then run the same command again.'])
  })

  it('puts what Delorun does not follow between the reason and the remedies in the home process\'s warning', () => {
    const warning = watchLimitWarning(failure('ENOSPC', 'watch'), 'Delorun does not notice X until the next start.', { path: '/h/plugin', limit: 8_192, platform: 'linux' })
    expect(warning).toMatch(/^Delorun runs on without watching \/h\/plugin: WATCH_LIMIT: .*now 8192.*\. Delorun does not notice X until the next start\. Raise the limit/u)
  })

  it('reads the facts from the error, and the limit from the system only where it reads as a positive number', () => {
    expect(watchLimitFacts(failure('ENOSPC', 'watch', '/x'), 3, 'linux')).toEqual({ path: '/x', limit: 3, platform: 'linux' })
    expect(currentWatchLimit(() => '65536\n')).toBe(65_536)
    for (const text of ['', 'many', '-1', '0', '1e400']) expect(currentWatchLimit(() => text), text).toBeUndefined()
    expect(currentWatchLimit(() => { throw new Error('ENOENT') })).toBeUndefined()
  })
})
