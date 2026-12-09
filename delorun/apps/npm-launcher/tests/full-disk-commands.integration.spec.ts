/**
 * `delorun stop`, `status`, `logs` and `doctor` on an installed home whose disk is really full (#270), with a home
 * process running: the launcher runs in its own process with the home on a full disk (`fixtures/full-disk.ts`), where
 * every write into the home fails with ENOSPC. The start check cannot write its record there, so the launcher answers
 * the four itself and stops the home process, while a command that would start the release is refused. Skipped where
 * this machine allows no user namespace.
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fixtureRelease, NOW, releasePaths, standIn, VERSION } from '../../install/tests/support.ts'
import { main } from '../src/bin.ts'
import { platformOf } from '../src/platform.ts'
import { FULL_DISK_NAMESPACES, onFullDisk, quoted } from './fixtures/full-disk.ts'

const TSX_BIN = fileURLToPath(new URL('../../../../node_modules/.bin/tsx', import.meta.url))
const TSX_LOADER = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href
const DRIVER = fileURLToPath(new URL('fixtures/launcher-main.ts', import.meta.url))
const STAND_IN = fileURLToPath(new URL('fixtures/stand-in-home.ts', import.meta.url))

let root = ''
afterEach(async () => {
  vi.useRealTimers()
  if (root !== '') {
    // An installed runtime is read-only (contract C1).
    execFileSync('chmod', ['-R', 'u+rwX', root], { timeout: 30_000 })
    await rm(root, { recursive: true, force: true })
  }
  root = ''
})

/**
 * Install the fixture release into a new home, as `npx delorun` does, through a stand-in channel.
 * @param directory - the folder that receives the home and the launcher's package.
 * @returns the home and the package directory, whose roots anchor the release.
 */
async function installedHome(directory: string): Promise<{ readonly home: string, readonly packageDirectory: string }> {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW * 1000 })
  const fixture = await fixtureRelease({ platform: platformOf(process.platform, process.arch) })
  const served = new Map<string, Buffer>()
  for (const [path, bytes] of releasePaths(fixture)) served.set(path.replace(`/releases/${VERSION}/`, `/releases/download/v${VERSION}/`), bytes)
  const server = await standIn(served)
  const packageDirectory = join(directory, 'package')
  await mkdir(join(packageDirectory, 'roots'), { recursive: true })
  await writeFile(join(packageDirectory, 'roots', '1.root.json'), fixture.roots[0]!)
  await writeFile(join(packageDirectory, 'package.json'), `${JSON.stringify({ name: 'delorun', version: '0.4.2' })}\n`)
  const home = join(directory, 'home')
  const printed: string[] = []
  try {
    const status = await main([], {
      env: { DELORUN_HOME: home },
      output: { stdout: text => void printed.push(text), stderr: text => void printed.push(text) },
      packageDirectory,
      constants: { channelOrigin: server.origin, logOrigin: 'http://127.0.0.1:1' },
      spawn: () => Promise.resolve(0),
    })
    expect(status, printed.join('')).toBe(0)
  } finally {
    await server.close()
    vi.useRealTimers()
  }
  return { home, packageDirectory }
}

describe.skipIf(!FULL_DISK_NAMESPACES)('stop, status, logs and doctor on a full disk', () => {
  it('launcher-commands-full-disk-namespace: answers them, stops the home process, and still refuses a start (#270)', async () => {
    root = await mkdtemp(join(tmpdir(), 'delorun-commands-full-'))
    const { home, packageDirectory } = await installedHome(root)
    const space = join(root, 'space')
    await mkdir(space)
    // A home process of this home's release: its entry file lies in the home, as a composed tree's does.
    const tree = join(home, 'changes', 'harness', VERSION, 'run', 'a'.repeat(64))
    await mkdir(tree, { recursive: true })
    await symlink(STAND_IN, join(tree, 'stand-in-home.ts'))
    const out = (name: string): string => join(root, `${name}.out`)
    const launcher = (args: string): string => `${quoted(TSX_BIN)} ${quoted(DRIVER)} ${quoted(home)} ${quoted(packageDirectory)} ${args}`
    const commands = ['status', 'logs', 'doctor', 'start', 'update', 'stop']
    const run = onFullDisk({
      home,
      space,
      // The home process takes its lock while the disk still has room, then runs on as the disk fills.
      beforeFull: [
        `${quoted(process.execPath)} --import ${quoted(TSX_LOADER)} ${quoted(join(tree, 'stand-in-home.ts'))} start --foreground --profile default ${quoted(join(home, 'run', 'default'))} ${VERSION} > ${quoted(out('stand-in'))} 2>&1 &`,
        'holder=$!',
        `echo "$holder" > ${quoted(out('holder'))}`,
        `i=0; until grep -q held ${quoted(out('stand-in'))}; do i=$((i + 1)); [ "$i" -gt 300 ] && break; sleep 0.1; done`,
      ].join('\n'),
      commands: [
        ...commands.map(command => `${launcher(command)} > ${quoted(out(command))} 2>&1; echo "${command} exit $?"`),
        // A home process the stop did not end is killed after 30 seconds, so a failing run leaves none behind; it then
        // exits 137, not 0.
        '( sleep 30; kill -KILL "$holder" 2>/dev/null ) & guard=$!',
        'wait "$holder"; echo "home process exit $?"',
        'kill "$guard" 2>/dev/null',
      ].join('\n'),
      env: { PATH: process.env.PATH ?? '', HOME: root, TMPDIR: tmpdir(), NO_COLOR: '1' },
    })
    const output = `${run.stdout}${run.stderr}`
    expect(output).toContain('probe refused')
    const printed = Object.fromEntries(await Promise.all(commands.map(async command => [command, await readFile(out(command), 'utf8')] as const)))
    const holder = (await readFile(out('holder'), 'utf8')).trim()
    const answered = (command: string): string => `The launcher answered delorun ${command} itself and ran no release: release ${VERSION} was not started, because its start check could not write its record to the home.`
    const full = `Why: NO_SPACE: the disk that holds ${home} is full`

    expect(output, printed.status).toContain('status exit 0')
    expect(printed.status).toContain(`Delorun is running for the profile default: process ${holder}, release ${VERSION}`)
    expect(printed.status).toContain(answered('status'))
    expect(printed.status).toContain(full)

    expect(output, printed.logs).toContain('logs exit 0')
    expect(printed.logs).toContain(`home-default: ${join(home, 'logs', 'home-default', 'home.log')}`)
    expect(printed.logs).toContain(answered('logs'))

    // The doctor names the full disk before it would write anything.
    expect(output, printed.doctor).toContain('doctor exit 1')
    expect(printed.doctor).toContain(`✗ free-space: the disk that holds ${home} has less than 1 kB free`)

    // A command that would start the release is refused, and runs nothing: the fixture's node would exit 0.
    for (const command of ['start', 'update']) {
      expect(output, printed[command]).toContain(`${command} exit 1`)
      expect(printed[command]).toContain(`Delorun stopped because there is no room left to write to ${home}.`)
      expect(printed[command]).not.toContain('The launcher answered')
    }

    expect(output, printed.stop).toContain('stop exit 0')
    expect(printed.stop).toContain(`Delorun stopped for the profile default (process ${holder}).`)
    expect(printed.stop).toContain(answered('stop'))
    expect(output).toContain('home process exit 0')
  }, 180_000)
})
