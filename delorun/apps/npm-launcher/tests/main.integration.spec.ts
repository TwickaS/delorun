/**
 * The launcher's main function with a real runtime store and channel against a stand-in release server: a first run
 * installs and prints each step, an unreachable log warns and records, a later run starts without the network, and
 * every refusal before the install writes nothing. The release is the install path's own fixture.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SYSTEM_PROCESS_TABLE } from '@delorun/home'
import { parseRuntimeVersion, StorePaths, type LaunchCommand } from '@delorun/runtime-store'
import { installedNext, main, parseCommandLine, stderrLogger, type LauncherContext } from '../src/bin.ts'
import { platformOf } from '../src/platform.ts'
import { fixtureRelease, NOW, releasePaths, standIn, VERSION, type Fixture, type StandIn } from '../../install/tests/support.ts'

let directories: string[] = []
let servers: StandIn[] = []

beforeEach(() => {
  // The fixture release is signed for January 2027, so the clock reads its day; timers keep running.
  vi.useFakeTimers({ toFake: ['Date'], now: NOW * 1000 })
})

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(servers.map(server => server.close()))
  servers = []
  for (const directory of directories) {
    // An installed runtime is read-only (contract C1).
    execFileSync('chmod', ['-R', 'u+rwX', directory], { timeout: 30_000 })
    await rm(directory, { recursive: true, force: true })
  }
  directories = []
})

/**
 * Disks with the given room for the launcher doctor, both on one device.
 * @param bytes - the bytes free.
 * @param asked - collects each path a disk is read for.
 * @returns the reads.
 */
function disksWith(bytes: number, asked: string[] = []): NonNullable<LauncherContext['freeSpace']> {
  return { diskOf: (path) => { asked.push(path); return { device: 1, room: { bytes, files: 100 } } }, tmpdir, sizeOf: () => Promise.resolve(undefined), now: Date.now }
}

const roomyDisks = disksWith(5e9)

/** One invocation's surroundings. */
interface Surroundings {
  readonly home: string
  readonly package: string
  readonly stderr: string[]
  readonly stdout: string[]
  readonly started: LaunchCommand[]
  readonly fixture: Fixture
  readonly server: StandIn
  context(change?: Partial<LauncherContext>): LauncherContext
}

/**
 * A home, a package directory shipping the fixture's root, and a server for the fixture release in the layout GitHub
 * Releases gives.
 * @param options - whether the package ships its root.
 * @returns the surroundings.
 */
async function surroundings(options: { readonly roots?: boolean } = {}): Promise<Surroundings> {
  const directory = await mkdtemp(join(tmpdir(), 'delorun-launcher-main-'))
  directories.push(directory)
  const fixture = await fixtureRelease({ platform: platformOf(process.platform, process.arch) })
  const served = new Map<string, Buffer>()
  for (const [path, bytes] of releasePaths(fixture)) served.set(path.replace(`/releases/${VERSION}/`, `/releases/download/v${VERSION}/`), bytes)
  const server = await standIn(served)
  servers.push(server)
  const packageDirectory = join(directory, 'package')
  await mkdir(join(packageDirectory, 'roots'), { recursive: true })
  if (options.roots !== false) await writeFile(join(packageDirectory, 'roots', '1.root.json'), fixture.roots[0]!)
  await writeFile(join(packageDirectory, 'package.json'), `${JSON.stringify({ name: 'delorun', version: '0.4.2' })}\n`)
  const stderr: string[] = []
  const stdout: string[] = []
  const started: LaunchCommand[] = []
  return {
    home: join(directory, 'home'),
    package: packageDirectory,
    stderr,
    stdout,
    started,
    fixture,
    server,
    context: change => ({
      env: { DELORUN_HOME: join(directory, 'home') },
      output: { stdout: text => void stdout.push(text), stderr: text => void stderr.push(text) },
      packageDirectory,
      constants: { channelOrigin: server.origin, logOrigin: 'http://127.0.0.1:1' },
      spawn: (command) => { started.push(command); return Promise.resolve(0) },
      // Roomy disks, so the doctor's free-space rule never reads the runner's own.
      freeSpace: roomyDisks,
      ...change,
    }),
  }
}

/**
 * The lines of a plain install log, without the durations and the percentage lines, whose number depends on the timing.
 * @param stderr - what the launcher wrote to standard error.
 * @returns the lines.
 */
function checklist(stderr: string): string[] {
  return stderr.split('\n').filter(line => line !== '' && !/^ {2}\d+%/u.test(line)).map(line => line.replace(/ {2}\d+(\.\d)?s$/u, ''))
}

describe('the launcher’s main function', () => {
  it.each([
    ['win32', 'Delorun 0.4.2 runs in WSL2, not on native Windows. Nothing was downloaded. Open a WSL2 terminal and run it there: https://docs.delorun.com/guide/get-started/install#windows-through-wsl2\n'],
    ['darwin', 'Delorun 0.4.2 does not run on macOS. Nothing was downloaded. It runs on Linux (x64), and on Windows through WSL2: https://docs.delorun.com/guide/get-started/install#windows-through-wsl2\n'],
    ['linux', 'Delorun 0.4.2 does not run on Linux on ARM (arm64). Nothing was downloaded. It runs on Linux (x64), and on Windows through WSL2: https://docs.delorun.com/guide/get-started/install#windows-through-wsl2\n'],
  ])('stops on %s before it reads the channel or creates a home', async (hostPlatform, message) => {
    const world = await surroundings()
    expect(await main([], world.context({ hostPlatform, hostArch: hostPlatform === 'linux' ? 'arm64' : 'x64' }))).toBe(1)
    expect(world.stderr.join('')).toBe(message)
    expect(world.server.requests).toEqual([])
    expect(world.started).toEqual([])
    expect(await readdir(dirname(world.home))).not.toContain('home')
  })

  it.each([['linux', 'riscv64'], ['linux', 'ia32'], ['freebsd', 'x64']])('refuses %s-%s as a host with no runtime, exit 1 and no usage text', async (hostPlatform, hostArch) => {
    const world = await surroundings()
    expect(await main([], world.context({ hostPlatform, hostArch }))).toBe(1)
    expect(world.stderr.join('')).toMatch(new RegExp(`^Delorun has no runtime for ${hostPlatform}-${hostArch}; `, 'u'))
    expect(world.stderr.join('')).not.toContain('Usage:')
    expect(world.server.requests).toEqual([])
    expect(world.started).toEqual([])
  })

  it('installs the channel’s release, prints each step and the log warning, records the check, and starts the runtime', async () => {
    const world = await surroundings()
    expect(await main([], world.context())).toBe(0)
    expect(checklist(world.stderr.join(''))).toEqual([
      `✔ Found release ${VERSION} on the stable channel`,
      '✔ Signature checked (release root 1)',
      expect.stringMatching(/^! Release log not checked \(the release log gave no checkpoint \(.+\)\)$/u),
      `  Warning: Release ${VERSION} has not been checked against the release log; Delorun checks it at the next connection.`,
      `Downloading delorun-${VERSION}-${platformOf(process.platform, process.arch)}.tar.gz…`,
      expect.stringMatching(/^✔ Downloaded \d+ kB/u),
      '✔ Download matches its signed hash',
      'Unpacking the runtime…',
      expect.stringMatching(/^✔ Unpacked the runtime \(\d+ files\)$/u),
      `✔ Installed release ${VERSION}`,
      '✔ Starting Delorun',
      'Next: a few setup questions',
    ])
    expect(world.started).toHaveLength(1)
    expect(world.started[0]!.command).toBe(join(world.home, 'runtimes', VERSION, 'node', 'bin', 'node'))
    const state = JSON.parse(await readFile(join(world.home, 'trust', 'release-log.json'), 'utf8')) as { releases: Record<string, { state: string }> }
    expect(state.releases[VERSION]?.state).toBe('unchecked')
  })

  it('draws the install as a redrawn checklist on a terminal, without colour when NO_COLOR is set, and prints it to nothing but standard error', async () => {
    const world = await surroundings()
    const context = world.context()
    expect(await main([], { ...context, env: { ...context.env, NO_COLOR: '1' }, progressStream: { isTTY: true, columns: 80 } })).toBe(0)
    const drawn = world.stderr.join('')
    expect(drawn).toContain('\u001B[')
    expect(drawn).not.toMatch(/\u001B\[\d+m/u)
    expect(drawn).toContain('✔ Installed release')
    expect(drawn).toContain('Next: a few setup questions')
  })

  it('starts the installed runtime on a later run with no network, warning that the release log was not reached', async () => {
    const world = await surroundings()
    await main([], world.context())
    world.stderr.length = 0
    expect(await main(['status'], world.context({ constants: { channelOrigin: 'http://127.0.0.1:1', logOrigin: 'http://127.0.0.1:1' } }))).toBe(0)
    expect(world.stderr.join('')).toMatch(new RegExp(`^Release ${VERSION.replaceAll('.', '\\.')} has not been checked against the release log; Delorun checks it at the next connection\\. \\(the release log gave no checkpoint \\(.+\\)\\)\\n$`, 'u'))
    expect(world.started.at(-1)!.args.at(-1)).toBe('status')
    // The runtime is told where this launcher's shipped roots are, so delorun verify anchors on them.
    expect(world.started.at(-1)!.env.DELORUN_LAUNCHER_ROOTS).toBe(join(world.package, 'roots'))
    // The runtime is told this launcher's own version, which setup pins its install of the delorun command to.
    expect(world.started.at(-1)!.env.DELORUN_LAUNCHER_VERSION).toBe('0.4.2')
    const state = JSON.parse(await readFile(join(world.home, 'trust', 'release-log.json'), 'utf8')) as { releases: Record<string, { state: string, uncheckedSince?: number }> }
    expect(state.releases[VERSION]?.state).toBe('unchecked')
  })

  it('stops an installed release whose stored log bundle is missing, and one whose bundle path is not a file', async () => {
    const world = await surroundings()
    await main([], world.context())
    const files = new StorePaths(world.home, platformOf(process.platform, process.arch)).releaseFiles(parseRuntimeVersion(VERSION)!)
    await rm(files.bundle)
    world.stderr.length = 0
    expect(await main([], world.context())).toBe(1)
    expect(world.stderr.join('')).toContain(`Delorun did not start release ${VERSION}: the release-log bundle stored beside it is missing.`)
    expect(world.stderr.join('')).toContain(`no release-log bundle is stored at ${files.bundle}`)
    expect(world.stderr.join('')).toContain('delorun recover rollback')
    expect(world.started).toHaveLength(1)
    // `status` needs no release: the launcher answers it, naming the same failure (#289).
    world.stderr.length = 0
    expect(await main(['status'], world.context())).toBe(0)
    expect(world.stderr.join('')).toContain(`The launcher answered delorun status itself and ran no release: release ${VERSION} failed its start check.`)
    expect(world.stderr.join('')).toContain(`no release-log bundle is stored at ${files.bundle}`)
    expect(world.started).toHaveLength(1)
    await mkdir(files.bundle)
    world.stderr.length = 0
    expect(await main(['status'], world.context())).toBe(1)
    expect(world.stderr).toEqual(['Delorun stopped: EISDIR: illegal operation on a directory, read\n'])
    expect(world.started).toHaveLength(1)
  })

  it('starts the runtime it installed with a real process, and returns the runtime’s own status', async () => {
    const world = await surroundings()
    // The fixture's Node is a script that exits 0.
    expect(await main([], world.context({ spawn: undefined }))).toBe(0)
    expect(world.started).toEqual([])
    expect(world.stderr.join('')).toContain(`✔ Installed release ${VERSION}`)
  })

  it('trusts the roots of its own package when it is given no other directory, and its own package ships none in the source tree', async () => {
    const world = await surroundings()
    expect(await main([], world.context({ packageDirectory: undefined }))).toBe(1)
    expect(world.stderr.join('')).toContain('This launcher cannot verify any release')
  })

  it('prints the usage text for --help, and starts and installs nothing', async () => {
    const world = await surroundings()
    expect(await main(['--help'], world.context())).toBe(0)
    expect(world.stdout.join('')).toContain('Usage: delorun')
    expect(world.server.requests).toEqual([])
  })

  it('launcher-doctor-free-space-before-write: delorun doctor on a full disk names it, and writes, installs and starts nothing', async () => {
    const world = await surroundings()
    expect(await main(['doctor'], world.context({ freeSpace: disksWith(0) }))).toBe(1)
    const text = world.stderr.join('')
    expect(text).toContain(`✗ free-space: the disk that holds ${world.home} has less than 1 kB free, too little for Delorun to write its records, so the doctor stopped before writing anything`)
    expect(text).toContain('0 passed · 0 warnings · 1 failed')
    // Not even the home tree: the rule runs before the launcher's first write.
    await expect(readdir(world.home)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(world.server.requests).toEqual([])
    expect(world.started).toEqual([])
  })

  it('runs the free-space rule only for the doctor, and goes on to the runtime\'s doctor when there is room', async () => {
    const asked: string[] = []
    const world = await surroundings()
    expect(await main(['status'], world.context({ freeSpace: disksWith(0, asked) }))).toBe(0)
    expect(asked).toEqual([])
    expect(world.started.map(command => command.args.slice(1))).toEqual([['status']])
    expect(await main(['doctor', '--port', '4000'], world.context({ freeSpace: disksWith(5e9, asked) }))).toBe(0)
    expect(asked).toEqual([world.home, tmpdir()])
    expect(world.stdout.join('')).toContain(`✓ free-space: the disk that holds ${world.home} has 5.0 GB free`)
    expect(world.started.at(-1)?.args.slice(1)).toEqual(['doctor', '--port', '4000'])
  })

  it('launcher-doctor-free-space-low: warns for a home disk with 60 MB free and goes on to the runtime\'s doctor', async () => {
    const world = await surroundings()
    expect(await main(['doctor'], world.context({ freeSpace: disksWith(60_000_000) }))).toBe(0)
    expect(world.stderr.join('')).toContain(`! free-space: the disk that holds ${world.home} has 60.0 MB free; chats, logs and updates need room there`)
    expect(world.started.map(command => command.args.slice(1))).toEqual([['doctor']])
  })

  it('exits 2 with the usage text for a command line it cannot read', async () => {
    const world = await surroundings()
    expect(await main(['--profile'], world.context())).toBe(2)
    expect(await main(['--release', 'not-a-version'], world.context())).toBe(2)
    expect(world.stderr.join('')).toContain('--release names not-a-version, which is not a Delorun release version')
    expect(world.stderr.join('')).toContain('Usage: delorun')
    for (const days of ['31', '-1', '1.5', 'weekly']) {
      expect(await main(['status'], world.context({ env: { DELORUN_HOME: world.home, DELORUN_RUNTIME_FULL_CHECK_DAYS: days } }))).toBe(2)
      expect(world.stderr.join('')).toContain(`the interval of the runtime's full check is ${JSON.stringify(days)}`)
    }
    expect(await readdir(join(world.home, '..')).then(names => names.includes('home'))).toBe(false)
  })

  it('refuses every install, naming the missing root, when the package ships none', async () => {
    const world = await surroundings({ roots: false })
    expect(await main([], world.context())).toBe(1)
    expect(world.stderr.join('')).toContain('This launcher cannot verify any release')
    expect(world.started).toEqual([])
    expect(world.server.requests).toEqual([])
  })

  it('refuses a build origin that breaks the rule, before it asks anything', async () => {
    const world = await surroundings()
    expect(await main([], world.context({ constants: { channelOrigin: 'http://channel.example.test' } }))).toBe(1)
    expect(world.stderr.join('')).toContain('must use https, or http on this machine')
    expect(world.started).toEqual([])
  })

  it('names a machine it publishes no runtime for, as a refused host and not a wrong command line', async () => {
    const world = await surroundings()
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('plan9' as NodeJS.Platform)
    try {
      expect(await main([], world.context({ hostPlatform: undefined }))).toBe(1)
    } finally {
      platform.mockRestore()
    }
    expect(world.stderr.join('')).toContain('Delorun has no runtime for')
    expect(world.stderr.join('')).not.toContain('Usage:')
  })

  it('reads a --release given as --release=<version> and refuses it when a runtime is already installed', async () => {
    const world = await surroundings()
    await main([], world.context())
    world.stderr.length = 0
    expect(await main([`--release=${VERSION}`], world.context())).toBe(1)
    expect(world.stderr.join('')).toContain(`--release ${VERSION} asks for release ${VERSION}`)
  })

  it('writes to the process’s own streams when it is given no output', async () => {
    const written: string[] = []
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((text: string | Uint8Array) => { written.push(String(text)); return true })
    expect(await main(['--help'])).toBe(0)
    stdout.mockRestore()
    expect(written.join('')).toContain('Usage: delorun')
    const failure: string[] = []
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => { failure.push(String(text)); return true })
    expect(await main(['--profile'])).toBe(2)
    stderr.mockRestore()
    expect(failure.join('')).toContain('--profile needs a profile name')
  })
})

describe('the logger an early failure is reported through', () => {
  it('writes errors and warnings to standard error as lines, and drops information and debugging', () => {
    const lines: string[] = []
    const logger = stderrLogger({ stdout: () => undefined, stderr: text => void lines.push(text) })
    logger.error('one')
    logger.warn('two')
    logger.info('three')
    logger.debug('four')
    expect(lines).toEqual(['one\n', 'two\n'])
  })
})

describe('what a first install says comes next', () => {
  it('names setup for a bare delorun on a home without the CLI profile, and the studio on one that has it', async () => {
    const home = await mkdtemp(join(tmpdir(), 'delorun-next-'))
    try {
      expect(installedNext(parseCommandLine([]), home, 'default')).toBe('a few setup questions')
      await mkdir(join(home, 'profiles', 'default'), { recursive: true })
      await writeFile(join(home, 'profiles', 'default', 'package.json'), '{}')
      expect(installedNext(parseCommandLine([]), home, 'default')).toBe('opening the studio')
      expect(installedNext(parseCommandLine(['--profile', 'other']), home, 'other')).toBe('a few setup questions')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('names setup and the studio for the commands that are them, and nothing for any other command', () => {
    expect(installedNext(parseCommandLine(['setup']), '/none', 'default')).toBe('a few setup questions')
    expect(installedNext(parseCommandLine(['start']), '/none', 'default')).toBe('opening the studio')
    expect(installedNext(parseCommandLine(['--version']), '/none', 'default')).toBeUndefined()
    expect(installedNext(parseCommandLine(['status']), '/none', 'default')).toBeUndefined()
    expect(installedNext(parseCommandLine(['--foreground']), '/none', 'default')).toBe('a few setup questions')
    expect(installedNext(parseCommandLine(['--', 'setup']), '/none', 'default')).toBe('a few setup questions')
  })
})

describe('a running Delorun whose installed runtime changed on disk (#269)', () => {
  // tsx as an import hook, so the stand-in's own process is the child and holds the lock.
  const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href
  const STAND_IN = fileURLToPath(new URL('fixtures/stand-in-home.ts', import.meta.url))
  const children: ChildProcess[] = []
  afterEach(() => {
    for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })

  /**
   * Start a stand-in home process that holds the profile's home lock, and wait until it holds it. It runs as a home
   * process of a composed tree of the release does, `<tree entry> start --foreground --profile default`, so the
   * launcher's check of what the process runs confirms it: its entry is a link to the stand-in inside such a tree.
   * @param home - the Delorun home.
   * @returns the child and a promise of how it ended.
   */
  async function standInHome(home: string): Promise<{ readonly child: ChildProcess, readonly ended: Promise<[number | null, NodeJS.Signals | null]> }> {
    const tree = join(home, 'changes', 'harness', VERSION, 'run', 'a'.repeat(64))
    await mkdir(tree, { recursive: true })
    const entry = join(tree, 'stand-in-home.ts')
    await symlink(STAND_IN, entry).catch((error: unknown) => { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error })
    const child = spawn(process.execPath, ['--import', TSX, entry, 'start', '--foreground', '--profile', 'default', join(home, 'run', 'default'), VERSION], { stdio: ['ignore', 'pipe', 'inherit'] })
    children.push(child)
    const ended = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>
    await new Promise<void>((resolve, reject) => {
      child.stdout!.on('data', (chunk: Buffer) => { if (chunk.toString().includes('held')) resolve() })
      child.on('exit', code => reject(new Error(`the stand-in home process ended with ${String(code)} before it held the lock`)))
    })
    return { child, ended }
  }

  /**
   * Install the release, then change one file of it, as a hand edit or a disk error would.
   * @param world - the surroundings.
   * @returns the changed file, relative to the runtime's directory.
   */
  async function changedRuntime(world: Surroundings): Promise<string> {
    expect(await main([], world.context())).toBe(0)
    const directory = new StorePaths(world.home, platformOf(process.platform, process.arch)).version(parseRuntimeVersion(VERSION)!)
    const files = (await readdir(join(directory, 'app'), { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
    const file = join(files[0]!.parentPath, files[0]!.name)
    // The store installs its files read-only; a hand edit makes the file writable first.
    await chmod(file, 0o644)
    await writeFile(file, `${await readFile(file, 'utf8')}// changed\n`)
    world.stdout.length = 0
    world.stderr.length = 0
    return file.slice(directory.length + 1)
  }

  it('answers status and doctor from the launcher, naming RUNTIME_CHANGED and the file, then stops the home process with delorun stop, running no release', async () => {
    const world = await surroundings()
    const file = await changedRuntime(world)
    const { child, ended } = await standInHome(world.home)
    const started = world.started.length

    expect(await main(['status'], world.context())).toBe(0)
    expect(world.stdout.join('')).toContain(`Delorun is running for the profile default: process ${String(child.pid)}, release ${VERSION}`)
    expect(world.stderr.join('')).toContain('RUNTIME_CHANGED')
    expect(world.stderr.join('')).toContain(file)

    world.stdout.length = 0
    expect(await main(['doctor'], world.context())).toBe(1)
    expect(world.stdout.join('')).toContain('✗ The installed program: RUNTIME_CHANGED')
    expect(world.stdout.join('')).toContain(file)
    expect(world.stdout.join('')).toContain(`process ${String(child.pid)}`)

    world.stdout.length = 0
    expect(await main(['stop'], world.context())).toBe(0)
    expect(await ended).toEqual([0, null])
    expect(world.stdout.join('')).toContain(`Delorun stopped for the profile default (process ${String(child.pid)}).`)

    world.stdout.length = 0
    expect(await main(['stop'], world.context())).toBe(0)
    expect(world.stdout.join('')).toBe('Delorun isn\'t running for the profile default.\n')
    expect(world.started).toHaveLength(started)
  })

  it.each([
    ['its release-log bundle is missing', async (world: Surroundings): Promise<string> => {
      expect(await main([], world.context())).toBe(0)
      const files = new StorePaths(world.home, platformOf(process.platform, process.arch)).releaseFiles(parseRuntimeVersion(VERSION)!)
      await rm(files.bundle)
      return `no release-log bundle is stored at ${files.bundle}`
    }],
    ['its store has a layout this launcher does not read', async (world: Surroundings): Promise<string> => {
      expect(await main([], world.context())).toBe(0)
      // A newer launcher's store, as an install by a later launcher leaves it; the store writes the record read-only.
      const layout = new StorePaths(world.home, platformOf(process.platform, process.arch)).layout
      await chmod(layout, 0o644)
      await writeFile(layout, `${JSON.stringify({ layout: 99 })}\n`)
      return 'RUNTIME_INCOMPATIBLE: the runtime store has layout 99'
    }],
  ] as const)('answers status and doctor and stops the running home process when %s (#289)', async (_name, broken) => {
    const world = await surroundings()
    const reason = await broken(world)
    const { child, ended } = await standInHome(world.home)
    const started = world.started.length
    world.stdout.length = 0
    world.stderr.length = 0

    expect(await main(['status'], world.context())).toBe(0)
    expect(world.stdout.join('')).toContain(`Delorun is running for the profile default: process ${String(child.pid)}, release ${VERSION}`)
    expect(world.stderr.join('')).toContain(reason)

    world.stdout.length = 0
    expect(await main(['doctor'], world.context())).toBe(1)
    expect(world.stdout.join('')).toContain('✗ The installed program: ')
    expect(world.stdout.join('')).toContain(reason)

    world.stdout.length = 0
    expect(await main(['stop'], world.context())).toBe(0)
    expect(await ended).toEqual([0, null])
    expect(world.stdout.join('')).toContain(`Delorun stopped for the profile default (process ${String(child.pid)}).`)
    expect(world.started).toHaveLength(started)
  })

  it('sends no signal to an unrelated live process that a rewritten lock record names', async () => {
    const world = await surroundings()
    await changedRuntime(world)
    const { child: home } = await standInHome(world.home)
    // A process the person runs that has nothing to do with Delorun.
    const unrelated = spawn('sleep', ['60'], { stdio: 'ignore' })
    children.push(unrelated)
    await once(unrelated, 'spawn')
    const lockFile = join(world.home, 'run', 'default', 'home.lock')
    const record = JSON.parse(await readFile(lockFile, 'utf8')) as Record<string, unknown>
    const { processStart: _start, ...withoutStart } = record
    const trueStart = SYSTEM_PROCESS_TABLE.start(unrelated.pid!)
    expect(trueStart).toBeDefined()
    const cases: [string, Record<string, unknown>, number, string][] = [
      // Fable's review P1: the record carries the unrelated process's pid and its true start identity, read from
      // /proc/<pid>/stat as anyone can. It passes checkHolder; what the process runs does not pass.
      ['its true start identity', { ...record, pid: unrelated.pid, processStart: trueStart }, 1, 'HOLDER_UNCONFIRMED'],
      // The changed runtime rewrote the pid and kept its own start identity: the live process's differs, so the
      // recorded holder counts as exited.
      ['another start identity', { ...record, pid: unrelated.pid }, 0, 'Delorun isn\'t running for the profile default.'],
      ['no start identity', { ...withoutStart, pid: unrelated.pid }, 1, 'HOLDER_UNCONFIRMED'],
      ['another pid namespace', { ...record, pid: unrelated.pid, pidNamespace: 'pid:[1]' }, 1, 'HOLDER_UNCONFIRMED'],
    ]
    for (const [name, rewritten, status, text] of cases) {
      await writeFile(lockFile, `${JSON.stringify(rewritten)}\n`)
      for (const args of [['stop'], ['stop', '--now']]) {
        world.stdout.length = 0
        world.stderr.length = 0
        expect(await main(args, world.context()), `${args.join(' ')}: ${name}`).toBe(status)
        expect(`${world.stdout.join('')}${world.stderr.join('')}`, name).toContain(text)
        expect([unrelated.exitCode, unrelated.signalCode], name).toEqual([null, null])
        expect([home.exitCode, home.signalCode], name).toEqual([null, null])
      }
    }
    // And repair, after a yes: it refuses before asking and sends no signal.
    await writeFile(lockFile, `${JSON.stringify(cases[0]![1])}\n`)
    const asked: string[] = []
    world.stderr.length = 0
    expect(await main(['repair'], world.context({ confirm: (question) => { asked.push(question); return Promise.resolve(true) } }))).toBe(1)
    expect(world.stderr.join('')).toContain('HOME_RUNNING')
    expect(asked).toEqual([])
    expect([unrelated.exitCode, unrelated.signalCode]).toEqual([null, null])
    expect([home.exitCode, home.signalCode]).toEqual([null, null])
  })

  it('sends no signal to a person\'s tail of a release file that a rewritten lock record names with its true start', async () => {
    const world = await surroundings()
    const file = await changedRuntime(world)
    const { child: home } = await standInHome(world.home)
    const release = new StorePaths(world.home, platformOf(process.platform, process.arch)).version(parseRuntimeVersion(VERSION)!)
    // Its arguments name a file of the release; the executable the kernel runs is tail.
    const tail = spawn('tail', ['-f', join(release, file)], { stdio: 'ignore' })
    children.push(tail)
    await once(tail, 'spawn')
    const lockFile = join(world.home, 'run', 'default', 'home.lock')
    const record = JSON.parse(await readFile(lockFile, 'utf8')) as Record<string, unknown>
    await writeFile(lockFile, `${JSON.stringify({ ...record, pid: tail.pid, processStart: SYSTEM_PROCESS_TABLE.start(tail.pid!) })}\n`)
    for (const args of [['stop'], ['stop', '--now']]) {
      world.stderr.length = 0
      expect(await main(args, world.context()), args.join(' ')).toBe(1)
      expect(world.stderr.join('')).toContain('HOLDER_UNCONFIRMED')
      expect([tail.exitCode, tail.signalCode]).toEqual([null, null])
      expect([home.exitCode, home.signalCode]).toEqual([null, null])
    }
  })

  it('redacts what status, logs and doctor print, and prints no start token or socket path', async () => {
    const world = await surroundings()
    await changedRuntime(world)
    await standInHome(world.home)
    const run = join(world.home, 'run', 'default')
    await writeFile(join(run, 'start-token'), 'a-start-token-value-0123456789', { mode: 0o600 })
    const logs = join(world.home, 'logs', 'home-default')
    await mkdir(logs, { recursive: true, mode: 0o700 })
    await writeFile(join(logs, 'home.log'), [
      'a line the Host wrote: Authorization: Bearer abcdefghijklmnop0123456789',
      'a token in a line: ghp_0123456789abcdefghijklmnopqrstuvwxyzAB',
      `the update channel listens on ${join(run, 'update.sock')}`,
      'an escape \u001b]0;title\u0007 in a line',
      '',
    ].join('\n'), { mode: 0o600 })
    const printed: Record<string, string> = {}
    for (const command of ['status', 'logs', 'doctor']) {
      world.stdout.length = 0
      world.stderr.length = 0
      await main([command], world.context())
      printed[command] = `${world.stdout.join('')}${world.stderr.join('')}`
    }
    expect(printed.logs).toContain('a line the Host wrote')
    expect(printed.logs).toContain('[redacted')
    expect(printed.logs).toContain('the update channel listens on [socket path]')
    for (const [command, text] of Object.entries(printed)) {
      expect(text, command).not.toContain('abcdefghijklmnop0123456789')
      expect(text, command).not.toContain('ghp_0123456789abcdefghijklmnopqrstuvwxyzAB')
      expect(text, command).not.toContain('\u001b')
      expect(text, command).not.toContain('a-start-token-value')
      expect(text, command).not.toContain('start-token')
      expect(text, command).not.toContain('.sock')
    }
    for (const command of ['status', 'doctor']) expect(printed[command], command).not.toContain(run)
  })

  it('lets delorun repair stop the running home process after the person agrees, and go on', async () => {
    const world = await surroundings()
    await changedRuntime(world)
    const { child, ended } = await standInHome(world.home)
    const asked: string[] = []
    const status = await main(['repair'], world.context({ confirm: (question) => { asked.push(question); return Promise.resolve(true) } }))
    expect(asked[0]).toBe(`Delorun is running for the profile default (process ${String(child.pid)}). The repair replaces the program it runs, so it stops first, and running chats end without being waited for. Stop it and repair? [y/N]`)
    expect(await ended).toEqual([0, null])
    expect(world.stdout.join('')).toContain(`Stopped Delorun for the profile default (process ${String(child.pid)}).`)
    expect(world.stderr.join('')).not.toContain('HOME_RUNNING')
    expect(status).toBe(0)
  })
})
