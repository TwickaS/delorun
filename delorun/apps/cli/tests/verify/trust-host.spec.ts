/**
 * The trust bill's source in a running Host (`delorun/apps/cli/src/verify/trust-host.ts`): `read` produces the start bill
 * once and answers it after, producing it again only after a failure; `check` runs the `verify` stage each time with
 * the clock read then and logs its warnings and notices; and `watchTrust` attaches the source to the `delorunTrust`
 * service whenever the service is present.
 */
import { Context } from '@deepseek-ai/cordis'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { getPriority, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { DELORUN_START_CHECK_ENV } from '@delorun/contract-home-layout'
import { parseRuntimeVersion, RuntimeStoreError, START_CHECK_SCHEMA, startCheckHandoffText } from '@delorun/runtime-store'
import { TrustBillSchema } from '@delorun/bundle-local/trust-schema'
import { failedStartText, rollbackRefusalText } from '../../../npm-launcher/src/launcher.ts'
import { refusalFor } from '../../../npm-launcher/src/refusals.ts'
import type { TrustSource } from '@delorun/bundle-local/trust'
import { TRUST_BILL_SCHEMA, type TrustBill } from '@delorun/bundle-local/trust-bill'
import type { DelorunLogger } from '@delorun/logs'
import { parseCommandLine } from '../../../npm-launcher/src/bin.ts'
import { main } from '../../src/main.ts'
import type { BillContext } from '../../src/verify/bill.ts'
import type { ReleaseCheckOutcome } from '../../src/verify/checks.ts'
import { BACKGROUND_NICE, billOfVerifyOutput, childRunner, hostTrustOptions, launcherVerifyCommand, runChild, trustSource, watchTrust, type ChildRun, type RunChild, type TrustStages, type TrustWatchOptions } from '../../src/verify/trust-host.ts'

/**
 * A bill of one stage.
 * @param stage - the stage.
 * @returns the bill.
 */
function bill(stage: TrustBill['stage']): TrustBill {
  return {
    schema: TRUST_BILL_SCHEMA,
    stage,
    generatedAt: '2026-11-11T10:00:00Z',
    release: {
      version: '0.1.0', commit: null, manifestSha256: null, fileListSha256: null, root: null,
      launcher: { version: null, path: null }, lastFullHashAt: null, startCheck: null, signature: 'unknown', files: 'unknown',
    },
    releaseLog: { state: 'unknown', lastAttempt: null, uncheckedSince: null },
    plugins: { status: 'unknown', entries: [] },
    changes: { status: 'unknown', harnessEdits: [], approvedPlugins: [], notReviewed: 0 },
    patches: { status: 'known', rows: [], jsValues: 0 },
    skills: { roots: [] },
    mcp: { status: 'known', servers: [] },
  }
}

/** A logger that keeps its lines. */
function logger(): DelorunLogger & { readonly lines: string[] } {
  const lines: string[] = []
  return {
    lines,
    error: (message) => { lines.push(`error ${message}`) },
    warn: (message) => { lines.push(`warn ${message}`) },
    info: (message) => { lines.push(`info ${message}`) },
    debug: () => undefined,
  }
}

/**
 * The options of a Host, with a clock that advances one second per read.
 * @param log - the home log.
 * @returns the options.
 */
function options(log: DelorunLogger): TrustWatchOptions {
  let now = 1_800_000_000
  return {
    home: '/home/person/.delorun', profile: 'default', platform: 'linux-x64', running: '0.1.0', env: { DELORUN_START_CHECK: 'x' },
    node: process.execPath, logger: log, fetch: globalThis.fetch, now: () => now++, elapsed: () => 0,
  }
}

/**
 * Stages whose answers the test controls, recording each context they were given.
 * @param start - what the start stage does.
 * @returns the stages and the contexts.
 */
function stages(start: () => Promise<TrustBill> = async () => bill('start'), launcher: RunChild = () => Promise.reject(new Error('no launcher may run'))) {
  const contexts: { readonly stage: string, readonly context: BillContext }[] = []
  const outcome: ReleaseCheckOutcome = {
    results: [], root: undefined, launcher: undefined, onlineOnly: true, recorded: undefined, origins: undefined,
    warnings: ['the release log was not reached'], notices: ['a newer root is stored'],
  }
  const value: TrustStages = {
    start: (context) => { contexts.push({ stage: 'start', context }); return start() },
    verify: async (context, verifyOptions) => {
      contexts.push({ stage: 'verify', context })
      expect(verifyOptions.release).toBeUndefined()
      return { bill: bill('verify'), outcome }
    },
    launcher,
  }
  return { stages: value, contexts }
}

describe('the trust source', () => {
  it('produces the start bill once, with the Host\'s context', async () => {
    const { stages: value, contexts } = stages()
    const source = trustSource(options(logger()), value)
    expect((await source.read()).stage).toBe('start')
    expect((await source.read()).stage).toBe('start')
    expect(contexts).toEqual([{ stage: 'start', context: { home: '/home/person/.delorun', profile: 'default', platform: 'linux-x64', running: '0.1.0', env: { DELORUN_START_CHECK: 'x' }, now: 1_800_000_000 } }])
  })

  it('gives the running Host\'s start bill the plugin install check and Changes, so its badge is not unknown for want of a reader', async () => {
    const { stages: value, contexts } = stages()
    await trustSource(hostTrustOptions(options(logger())), value).read()
    expect(contexts).toHaveLength(1)
    expect(contexts[0]?.context.plugins).toBeDefined()
    expect(contexts[0]?.context.changes).toBeDefined()
  })

  it('makes a new start bill on each refresh, which hashes nothing and leaves the read bill alone', async () => {
    let made = 0
    const { stages: value, contexts } = stages(async () => ({ ...bill('start'), generatedAt: `2026-11-11T10:0${String(made++)}:00Z` }))
    const source = trustSource(options(logger()), value)
    expect((await source.read()).generatedAt).toBe('2026-11-11T10:00:00Z')
    expect((await source.refresh()).generatedAt).toBe('2026-11-11T10:01:00Z')
    expect((await source.refresh()).generatedAt).toBe('2026-11-11T10:02:00Z')
    expect((await source.read()).generatedAt).toBe('2026-11-11T10:00:00Z')
    expect(contexts.map(entry => entry.stage)).toEqual(['start', 'start', 'start'])
  })

  it('produces the start bill again after a failed one', async () => {
    let fail = true
    const { stages: value, contexts } = stages(async () => {
      if (fail) throw new Error('no record')
      return bill('start')
    })
    const source = trustSource(options(logger()), value)
    await expect(source.read()).rejects.toThrow('no record')
    fail = false
    expect((await source.read()).stage).toBe('start')
    expect(contexts).toHaveLength(2)
  })

  it('runs the verify stage in this process on each check when no launcher started it, with the clock read then, and logs its warnings and notices', async () => {
    const log = logger()
    const { stages: value, contexts } = stages()
    const source = trustSource(options(log), value)
    expect(await source.check(1000)).toMatchObject({ stage: 'verify', checkedBy: { via: 'host', reason: 'no-launcher' } })
    expect((await source.check(1000)).stage).toBe('verify')
    expect(contexts.map(entry => [entry.stage, entry.context.now])).toEqual([['verify', 1_800_000_000], ['verify', 1_800_000_001]])
    expect(log.lines.slice(0, 2)).toEqual(['warn delorun-trust: the release log was not reached', 'info delorun-trust: a newer root is stored'])
  })
})

/**
 * A launcher package directory with a `bin` entry, and the handoff record that names it.
 * @param bin - the manifest's `bin` field.
 * @returns the directory and the record.
 */
function launcherPackage(bin: unknown = { delorun: 'dist/bin.js' }): { readonly directory: string, readonly handoff: string } {
  const directory = mkdtempSync(join(tmpdir(), 'delorun-launcher-package-'))
  onTestFinished(() => { rmSync(directory, { recursive: true, force: true }) })
  mkdirSync(join(directory, 'dist'))
  writeFileSync(join(directory, 'dist', 'bin.js'), '// the launcher\n')
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'delorun', version: '0.1.0', bin }))
  const handoff = startCheckHandoffText({ schema: START_CHECK_SCHEMA, release: '0.1.0', at: 1, full: false, hashed: 1, files: 2, fullCheckAt: 1, launcher: { version: '0.1.0', path: directory } })
  return { directory, handoff }
}

describe('Check now through the launcher', () => {
  it('resolves the launcher the start-check record names and runs delorun verify --json under this runtime\'s Node', async () => {
    const { directory, handoff } = launcherPackage()
    const command = await launcherVerifyCommand({
      home: '/home/person/.delorun', profile: 'work', node: '/runtime/node', running: '0.1.0',
      env: { [DELORUN_START_CHECK_ENV]: handoff, DELORUN_LAUNCHER_ROOTS: '/old', PATH: '/bin', UNSET: undefined, NODE_OPTIONS: '--require x', OPENSSL_CONF: '/x', ld_preload: '/x.so', DYLD_INSERT_LIBRARIES: '/x' },
    })
    expect(command).toEqual({
      command: '/runtime/node',
      args: [join(directory, 'dist', 'bin.js'), '--profile', 'work', '--', 'verify', '--release', '0.1.0', '--json'],
      env: { PATH: '/bin', DELORUN_HOME: '/home/person/.delorun', DELORUN_PROFILE: 'work' },
    })
  })

  it('c15-check-now-runs-through-launcher: hands the runtime, through the launcher, a command line on which delorun verify runs', async () => {
    const { handoff } = launcherPackage()
    const command = await launcherVerifyCommand({ home: '/h', profile: 'work', node: '/n', running: '0.1.0', env: { [DELORUN_START_CHECK_ENV]: handoff } })
    if (typeof command === 'string') throw new Error(`no launcher command: ${command}`)
    // The launcher keeps `--profile <name>` ahead of the command word and drops its own `--`.
    const { runtimeArgs } = parseCommandLine(command.args.slice(1))
    expect(runtimeArgs).toEqual(['--profile', 'work', 'verify', '--release', '0.1.0', '--json'])
    const home = mkdtempSync(join(tmpdir(), 'delorun-verify-line-'))
    onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
    let stdout = ''
    let stderr = ''
    // `--offline` keeps the spec off the network; the order that matters, the profile before the command word, is the launcher's.
    await main([...runtimeArgs, '--offline'], { env: { DELORUN_HOME: join(home, '.delorun') }, stdout: text => void (stdout += text), stderr: text => void (stderr += text) })
    expect(stderr).not.toContain('Unexpected argument')
    // The bill Check now reads, as `trustSource.check` reads it, and of the running release.
    expect(billOfVerifyOutput(stdout)).toMatchObject({ stage: 'verify', release: { version: '0.1.0' } })
    // The check ran for the profile the launcher named, and the default profile was never prepared.
    expect(JSON.parse(stdout)).toMatchObject({ changes: { profile: 'work' } })
    expect(existsSync(join(home, '.delorun', 'run', 'work'))).toBe(true)
    expect(existsSync(join(home, '.delorun', 'run', 'default'))).toBe(false)
  })

  it.each<[string, () => Readonly<Record<string, string | undefined>>, string]>([
    ['no start-check record', () => ({}), 'no-launcher'],
    ['a record that does not read', () => ({ [DELORUN_START_CHECK_ENV]: 'not json' }), 'no-launcher'],
    ['a launcher directory without a manifest, as a source launch', () => {
      const { directory, handoff } = launcherPackage()
      rmSync(join(directory, 'package.json'))
      return { [DELORUN_START_CHECK_ENV]: handoff }
    }, 'launcher-unresolvable'],
    ['a bin outside the launcher\'s directory', () => ({ [DELORUN_START_CHECK_ENV]: launcherPackage({ delorun: '../outside.js' }).handoff }), 'launcher-unresolvable'],
    ['a bin that names no file', () => ({ [DELORUN_START_CHECK_ENV]: launcherPackage({ delorun: 'dist/missing.js' }).handoff }), 'launcher-unresolvable'],
    ['a manifest without a bin', () => ({ [DELORUN_START_CHECK_ENV]: launcherPackage(null).handoff }), 'launcher-unresolvable'],
    ['a record of another release, as an update\'s predecessor was given', () => ({ [DELORUN_START_CHECK_ENV]: launcherPackage().handoff.replace('"release":"0.1.0"', '"release":"0.0.9"') }), 'no-launcher'],
    ['a bin that leaves the launcher\'s directory for a file that exists', () => {
      const { directory, handoff } = launcherPackage({ delorun: '../outside.js' })
      writeFileSync(join(directory, '..', 'outside.js'), '// outside\n')
      onTestFinished(() => { rmSync(join(directory, '..', 'outside.js'), { force: true }) })
      return { [DELORUN_START_CHECK_ENV]: handoff }
    }, 'launcher-unresolvable'],
    ['a manifest that is a symbolic link', () => {
      const { directory, handoff } = launcherPackage()
      const real = join(directory, 'real.json')
      writeFileSync(real, JSON.stringify({ bin: { delorun: 'dist/bin.js' } }))
      rmSync(join(directory, 'package.json'))
      symlinkSync(real, join(directory, 'package.json'))
      return { [DELORUN_START_CHECK_ENV]: handoff }
    }, 'launcher-unresolvable'],
    ['a bin that is a symbolic link', () => {
      const { directory, handoff } = launcherPackage({ delorun: 'dist/link.js' })
      symlinkSync(join(directory, 'dist', 'bin.js'), join(directory, 'dist', 'link.js'))
      return { [DELORUN_START_CHECK_ENV]: handoff }
    }, 'launcher-unresolvable'],
  ])('falls back to this process with %s', async (_case, env, reason) => {
    expect(await launcherVerifyCommand({ home: '/h', profile: 'default', node: '/n', running: '0.1.0', env: env() })).toBe(reason)
  })

  it('answers the bill delorun verify printed, naming the launcher and the time it took', async () => {
    const { handoff } = launcherPackage()
    const printed = { ...bill('verify'), release: { ...bill('verify').release, signature: 'pass', files: 'pass' } }
    const runs: number[] = []
    const { stages: value } = stages(undefined, async (_command, timeoutMs) => {
      runs.push(timeoutMs)
      return { status: 0, stdout: `${JSON.stringify({ schemaVersion: 1, bill: printed })}\n`, stderr: 'notice: something\n', timedOut: false }
    })
    let clock = 0
    const log = logger()
    const source = trustSource({ ...options(log), env: { [DELORUN_START_CHECK_ENV]: handoff }, elapsed: () => (clock += 12_340) }, value)
    expect(await source.check(5_000)).toEqual({ ...printed, checkedBy: { via: 'launcher', seconds: 12.3 }, checkNow: { via: 'launcher' } })
    expect(runs).toEqual([5_000])
    expect(log.lines).toContain('info delorun-trust: delorun verify: notice: something')
  })

  it('hands the background check\'s low priority and stop signal to the launcher run', async () => {
    const { handoff } = launcherPackage()
    const given: unknown[] = []
    const { stages: value } = stages(undefined, async (_command, _timeoutMs, runOptions) => {
      given.push(runOptions)
      return { status: 0, stdout: `${JSON.stringify({ bill: bill('verify') })}\n`, stderr: '', timedOut: false }
    })
    const source = trustSource({ ...options(logger()), env: { [DELORUN_START_CHECK_ENV]: handoff } }, value)
    const signal = new AbortController().signal
    await source.check(5_000, { lowPriority: true, signal })
    await source.check(5_000)
    expect(given).toEqual([{ lowPriority: true, signal }, {}])
  })

  it('refuses a background check no launcher can run, rather than hashing inside the Host', async () => {
    const { stages: value, contexts } = stages()
    const source = trustSource({ ...options(logger()), env: {} }, value)
    await expect(source.check(5_000, { lowPriority: true, signal: new AbortController().signal })).rejects.toThrow('no launcher can run the background full check (no-launcher)')
    expect(contexts.filter(entry => entry.stage === 'verify')).toEqual([])
  })

  /** A start bill whose start check passed the signature, the files and the release log, which a run without a report must not carry over. */
  const passedAtStart = async (): Promise<TrustBill> => ({
    ...bill('start'),
    release: { ...bill('start').release, signature: 'pass', files: 'pass' },
    releaseLog: { state: 'verified', lastAttempt: '2026-11-11T09:59:00Z', uncheckedSince: null },
  })
  const runtimeVersion = (text: string) => {
    const parsed = parseRuntimeVersion(text)
    if (parsed === undefined) throw new Error(`${text} is not a release version`)
    return parsed
  }

  it('c15-check-now-runs-through-launcher: a launcher that refuses to run delorun verify because the runtime\'s files changed makes a bill whose files failed, with its refusal', async () => {
    const { handoff } = launcherPackage()
    // The text the launcher prints for its start check's refusal, so this case moves with the launcher's own format.
    const changed = refusalFor(new RuntimeStoreError('RUNTIME_CHANGED', '/home/person/.delorun/runtimes/0.1.0', 'node/bin/node (sha256) differs from the signed manifest', ['reinstall']), { home: '/home/person/.delorun', profile: 'default' })
    const { stages: value } = stages(passedAtStart, async () => ({ status: changed.exit, stdout: '', stderr: changed.text, timedOut: false }))
    const checked = await trustSource({ ...options(logger()), env: { [DELORUN_START_CHECK_ENV]: handoff } }, value).check(5_000)
    expect(checked).toMatchObject({ stage: 'verify', checkedBy: { via: 'launcher' }, release: { files: 'fail', signature: 'unknown' }, releaseLog: { state: 'unknown', lastAttempt: null } })
    expect(checked.release.detail).toMatch(/^the launcher refused to run delorun verify: .*RUNTIME_CHANGED: node\/bin\/node \(sha256\) differs/u)
  })

  it('c15-check-now-runs-through-launcher: the launcher\'s refusal of a changed release that offers the rollback also makes a bill whose files failed', async () => {
    const { handoff } = launcherPackage()
    const error = new RuntimeStoreError('RUNTIME_CHANGED', '/home/person/.delorun/runtimes/0.1.0', 'node/bin/node (sha256) differs from the signed manifest', ['rollback'])
    const text = rollbackRefusalText({ args: ['--profile', 'default', 'verify', '--release', '0.1.0', '--json'], profile: 'default' }, error, runtimeVersion('0.1.0'), runtimeVersion('0.0.9'))
    const { stages: value } = stages(passedAtStart, async () => ({ status: 1, stdout: '', stderr: text, timedOut: false }))
    const checked = await trustSource({ ...options(logger()), env: { [DELORUN_START_CHECK_ENV]: handoff } }, value).check(5_000)
    expect(checked).toMatchObject({ checkedBy: { via: 'launcher' }, release: { files: 'fail', signature: 'unknown' }, releaseLog: { state: 'unknown' } })
  })

  it.each([
    { form: 'a refusal of the log', check: { state: 'failed', stop: true, refusal: 'entry-signature-invalid', detail: 'the entry\'s signature over the manifest does not verify' } as const, then: 'delorun: Unexpected argument \'verify\'.\n', status: 2 },
    { form: 'a missing bundle', check: { state: 'failed', stop: true, refusal: 'bundle-malformed', detail: 'no bundle', missingBundle: '/home/person/.delorun/runtimes/0.1.0/delorun-0.1.0.manifest.log.json' } as const, then: '', status: 1 },
  ])('c15-check-now-runs-through-launcher: a launcher whose release-log check failed ($form) makes a bill whose release log failed, checked by the launcher', async ({ check, then, status }) => {
    const { handoff } = launcherPackage()
    // What the launcher prints before it still starts `delorun verify`, which then printed no report.
    const printed = failedStartText(runtimeVersion('0.1.0'), check, 'default')
    const { stages: value } = stages(passedAtStart, async () => ({ status, stdout: '', stderr: `${printed}${then}`, timedOut: false }))
    const checked = await trustSource({ ...options(logger()), env: { [DELORUN_START_CHECK_ENV]: handoff } }, value).check(5_000)
    expect(checked).toMatchObject({ checkedBy: { via: 'launcher' }, releaseLog: { state: 'failed' }, release: { signature: 'unknown', files: 'unknown' } })
    expect(checked.releaseLog.detail).toMatch(new RegExp(`^the launcher's release-log check failed: .*${check.refusal}`, 'u'))
    expect(TrustBillSchema.safeParse(checked).success).toBe(true)
  })

  const busy = refusalFor(new RuntimeStoreError('STORE_BUSY', '/home/person/.delorun/runtimes/.lock', 'process 42 has held it for longer than 30 s'), { home: '/home/person/.delorun', profile: 'default' })
  it.each([
    { run: 'another refusal of the launcher', status: busy.exit, stdout: '', stderr: busy.text, says: `the launcher exited with status 1: ${busy.text.trim().replace(/\s*\n\s*/gu, ' ')}` },
    { run: 'a command line the launcher refused', status: 2, stdout: '', stderr: 'delorun: --profile needs a profile name\n', says: 'the launcher exited with status 2: delorun: --profile needs a profile name' },
    { run: 'a runtime that stopped before it reported', status: 1, stdout: '', stderr: '', says: 'the launcher exited with status 1 and printed no report' },
    { run: 'a run that printed something other than a report', status: 0, stdout: 'not a report\n', stderr: '', says: 'the launcher exited with status 0 and printed no report' },
    { run: 'a launcher a signal stopped', status: null, stdout: '', stderr: '', says: 'a signal stopped the launcher and printed no report' },
  ])('c15-check-now-runs-through-launcher: $run says the check did not run, checks neither the signature nor the files, and is no full check', async ({ status, stdout, stderr, says }) => {
    const { handoff } = launcherPackage()
    const { stages: value } = stages(passedAtStart, async () => ({ status, stdout, stderr, timedOut: false }))
    const checked = await trustSource({ ...options(logger()), env: { [DELORUN_START_CHECK_ENV]: handoff } }, value).check(5_000)
    expect(checked).toMatchObject({
      stage: 'verify',
      release: { signature: 'unknown', files: 'unknown', detail: `delorun verify did not run: ${says}` },
      releaseLog: { state: 'unknown', lastAttempt: null, detail: `not checked: delorun verify did not run: ${says}` },
      checkNow: { via: 'launcher' },
    })
    expect(checked.checkedBy).toBeUndefined()
    expect(TrustBillSchema.safeParse(checked).success).toBe(true)
  })

  it('refuses a bill of another release than the running one', async () => {
    const { handoff } = launcherPackage()
    const other = { ...bill('verify'), release: { ...bill('verify').release, version: '0.0.9' } }
    const { stages: value } = stages(undefined, async () => ({ status: 0, stdout: `${JSON.stringify({ bill: other })}\n`, stderr: '', timedOut: false }))
    await expect(trustSource({ ...options(logger()), env: { [DELORUN_START_CHECK_ENV]: handoff } }, value).check(5_000)).rejects.toThrow('reported release 0.0.9, not the running 0.1.0')
  })

  it('fails a check that outlasts its deadline', async () => {
    const { handoff } = launcherPackage()
    const { stages: value } = stages(undefined, async (): Promise<ChildRun> => ({ status: null, stdout: '', stderr: '', timedOut: true }))
    await expect(trustSource({ ...options(logger()), env: { [DELORUN_START_CHECK_ENV]: handoff } }, value).check(30_000)).rejects.toThrow('did not finish within 30 s')
  })

  it('reads only a report that validates', () => {
    expect(billOfVerifyOutput(`noise\n${JSON.stringify({ bill: bill('verify') })}\n`)).toEqual(bill('verify'))
    expect(billOfVerifyOutput(JSON.stringify({ bill: { ...bill('verify'), schema: 'other' } }))).toBeUndefined()
    expect(billOfVerifyOutput('{not json')).toBeUndefined()
    expect(billOfVerifyOutput('')).toBeUndefined()
  })

  it('runs a child to its end, and stops one that outlasts its time', async () => {
    const ended = await runChild({ command: process.execPath, args: ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 3'], env: {} }, 10_000)
    expect(ended).toEqual({ status: 3, stdout: 'out', stderr: 'err', timedOut: false })
    const stopped = await runChild({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60_000)'], env: {} }, 200)
    expect(stopped.timedOut).toBe(true)
  })
})

/**
 * Whether a process is alive.
 * @param pid - its id.
 * @returns false once it has ended.
 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    // ESRCH: it has ended.
    return false
  }
}

/** A child that starts a grandchild holding its standard output and error, prints the grandchild's id, and waits. */
const WITH_GRANDCHILD = (then: string): string => `const g = require('node:child_process').spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'inherit' }); process.stdout.write(String(g.pid) + '\\n'); ${then}`

describe.skipIf(process.platform === 'win32')('a child\'s process tree', () => {
  const runner = childRunner({ killMs: 300, closeMs: 300 })

  it('stops the whole group of a child that outlasts its time, a grandchild holding its output included, and escalates to SIGKILL', async () => {
    const started = performance.now()
    const run = await runner({ command: process.execPath, args: ['-e', WITH_GRANDCHILD('process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)')], env: {} }, 500)
    expect(run.timedOut).toBe(true)
    expect(performance.now() - started).toBeLessThan(5_000)
    const grandchild = Number(run.stdout.trim().split('\n')[0])
    expect(grandchild).toBeGreaterThan(0)
    await vi.waitFor(() => { expect(alive(grandchild)).toBe(false) })
  })

  it('stops the whole group when the background check is stopped, and rejects with the reason', async () => {
    const controller = new AbortController()
    const run = runner({ command: process.execPath, args: ['-e', WITH_GRANDCHILD('setInterval(() => {}, 1000)')], env: {} }, 30_000, { signal: controller.signal })
    await new Promise(resolve => setTimeout(resolve, 300))
    controller.abort(new Error('a turn started'))
    await expect(run).rejects.toThrow('a turn started')
  })

  it('kills a group member that ignored SIGTERM as soon as the stopped child exits', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'delorun-trust-group-'))
    onTestFinished(() => { rmSync(directory, { recursive: true, force: true }) })
    const file = join(directory, 'grandchild.pid')
    // The child exits on SIGTERM; its grandchild ignores SIGTERM and holds no output, so only the group kill ends it.
    const child = `const g = require('node:child_process').spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' }); require('node:fs').writeFileSync(${JSON.stringify(file)}, String(g.pid)); setInterval(() => {}, 1000)`
    const controller = new AbortController()
    const run = childRunner({ killMs: 60_000, closeMs: 60_000 })({ command: process.execPath, args: ['-e', child], env: {} }, 30_000, { signal: controller.signal })
    let grandchild = 0
    await vi.waitFor(() => {
      grandchild = Number(readFileSync(file, 'utf8'))
      expect(grandchild).toBeGreaterThan(0)
    })
    controller.abort(new Error('a turn started'))
    await expect(run).rejects.toThrow('a turn started')
    await vi.waitFor(() => { expect(alive(grandchild)).toBe(false) }, { timeout: 3_000 })
  })

  it('starts nothing for a check stopped before it began', async () => {
    const controller = new AbortController()
    controller.abort(new Error('a turn started'))
    await expect(runner({ command: '/no/such/command', args: [], env: {} }, 1_000, { signal: controller.signal })).rejects.toThrow('a turn started')
  })

  it.runIf(process.platform === 'linux')('runs the background check at nice 10, and Check now at the Host\'s own priority', async () => {
    // The priority is lowered just after the child starts, so the child reads its own a moment later.
    const read = 'setTimeout(() => { process.stdout.write(String(require("node:os").getPriority())) }, 200)'
    const low = await runner({ command: process.execPath, args: ['-e', read], env: {} }, 10_000, { lowPriority: true })
    // A process may raise its nice value but not lower it, so under a Host already nicer than 10 the child keeps the Host's.
    expect(Number(low.stdout)).toBe(Math.max(BACKGROUND_NICE, getPriority()))
    const normal = await runner({ command: process.execPath, args: ['-e', read], env: {} }, 10_000)
    expect(Number(normal.stdout)).toBe(getPriority())
  })

  it('settles when the child exits though a grandchild still holds its output, and ends the grandchild', async () => {
    const run = await runner({ command: process.execPath, args: ['-e', WITH_GRANDCHILD('setTimeout(() => process.exit(0), 100)')], env: {} }, 30_000)
    expect({ status: run.status, timedOut: run.timedOut }).toEqual({ status: 0, timedOut: false })
    const grandchild = Number(run.stdout.trim().split('\n')[0])
    await vi.waitFor(() => { expect(alive(grandchild)).toBe(false) })
  })
})

describe('watchTrust', () => {
  it('attaches the source to the delorunTrust service once it is present', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const attached: TrustSource[] = []
    const { stages: value } = stages()
    watchTrust(ctx, options(logger()), value)
    expect(attached).toEqual([])
    ctx.provide('delorunTrust', { attach: (source: TrustSource) => { attached.push(source); return () => {} } } as never)
    await vi.waitFor(() => { expect(attached).toHaveLength(1) })
    expect((await attached[0]?.read())?.stage).toBe('start')
  })
})
