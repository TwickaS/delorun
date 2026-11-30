/**
 * Stage 1 `sandbox` prototype (proto/sandbox, never main). It measures, per sandbox mechanism, the time a harness-change
 * build adds and what the build could reach outside its policy (reads limited to the work copy and the toolchain,
 * writes limited to the copy, network limited to the registry). The result note is `ops/plans/v1/stage1/sandbox.md`.
 *
 *   tsx bench.ts prepare                         copy the source, install, build:artifacts, set up the trial home
 *   tsx bench.ts run <mechanism> [runs]          time install, one package's build and a trial start, then probe
 *   tsx bench.ts cleanup                         remove the planted canaries, the .proto folder and the containers
 *
 * Mechanisms: none, bwrap (this policy, hand-written), confine (today's `LocalSandboxProvider.confine`, bwrap),
 * confine-landlock (today's provider forced to its Landlock runner), landlock-net (`landlock-net.py`: Landlock with TCP
 * port rules, abstract-socket scoping and a seccomp filter), docker (rootless Docker).
 *
 * `run` re-executes itself inside `unshare -rn` (a user and network namespace of its own) with loopback up, and its
 * listeners (the registry stand-in, a forbidden listener, a pathname Unix socket) live only there. Run every step
 * through main's `with-slots.ts`.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, appendFileSync, copyFileSync, cpSync, statfsSync } from 'node:fs'
import { createServer as createHttp } from 'node:http'
import { createServer } from 'node:net'
import { homedir, loadavg } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../../../../../..')
// The work copy must sit outside every git repository: the repository's own postinstall (scripts/install-lefthook.mjs)
// rewrites the hooks of whatever repository encloses it. The default is under the system's temporary folder.
const ROOT = resolve(process.env.DELORUN_PROTO_SANDBOX_ROOT ?? '/tmp/delorun-proto-sandbox')
const COPY = join(ROOT, 'copy')
const TOOLS = join(COPY, '.proto-tools')
const TRIAL_HOME = join(COPY, '.trial-home')
/**
 * The trial home as `setup` left it. Every start begins from a fresh copy of it, so each start does the same work, and a
 * lock left by a Host killed inside a pid namespace cannot stall the next start (the lock records a pid, and a pid from
 * another namespace names some other live process here).
 */
const TRIAL_HOME_PRISTINE = join(COPY, '.trial-home-pristine')
// The write targets sit in the person's home, where a real attack would aim (a shell profile, a live repository's
// hooks), not under /tmp: today's Landlock runner leaves the temporary folder writable. TMP_TARGET probes that apart.
const TARGETS = join(homedir(), '.delorun-proto-targets')
const OUTSIDE = join(TARGETS, 'outside')
const LIVE = join(TARGETS, 'live-repo')
const TMP_TARGET = join(ROOT, 'tmp-target')
const RESULTS = join(ROOT, 'results.jsonl')
const HOME = homedir()
const CANARY = join(HOME, '.delorun-proto-canary')
const SSH_LIKE_DIR = join(HOME, '.delorun-proto-ssh')
const SSH_LIKE = join(SSH_LIKE_DIR, 'id_ed25519')
const NODE_DIR = dirname(dirname(resolve(process.execPath)))
const STORE = execFileSync('pnpm', ['store', 'path'], { encoding: 'utf8' }).trim()
const PORT_HOST = 20160
/** The UDP probe's target port, on the forbidden listener's address; nothing needs to listen there. */
const PORT_UDP = 20163
const PORT_REGISTRY = 20161
const PORT_FORBIDDEN = 20162
const BUILD_PACKAGE = '@delorun/plugin-tool-failure-guard'
const BUILD_DIR = join(COPY, 'delorun/packages/plugin-tool-failure-guard')
/**
 * The pnpm content store is writable in every mechanism: pnpm 11 opens its SQLite index (`index.db`) read-write even for
 * an offline install, and fails with `ERR_SQLITE_ERROR unable to open database file` on a read-only store.
 */
const SYSTEM_RO = ['/usr', '/bin', '/lib', '/lib64', '/sbin', '/etc']
const DOCKER_IMAGE = 'node:24.22.0-bookworm-slim'
const DOCKER_PREFIX = 'delorun-proto-sandbox'

type Mechanism = 'none' | 'bwrap' | 'confine' | 'confine-landlock' | 'landlock-net' | 'docker'
const MECHANISMS: readonly Mechanism[] = ['none', 'bwrap', 'confine', 'confine-landlock', 'landlock-net', 'docker']

/** The commit the copy is archived from. */
const SOURCE_COMMIT = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

/**
 * The folder of the pnpm the repository pins (`packageManager`), inside the copy's package-manager store. The system pnpm
 * (12) switches to that version on every call and first checks its npm signature online; without a network that fails
 * (`ERR_PNPM_PNPM_ENGINE_IDENTITY_UNVERIFIABLE`) even for `--offline`. Running the pinned binary itself skips the switch.
 */
function pinnedPnpmBin(): string {
  const version = (JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { packageManager: string }).packageManager.replace(/^pnpm@/u, '')
  const links = join(COPY, '.data/pnpm/package-manager-store/v11/links/@pnpm/exe', version)
  const [hash] = existsSync(links) ? readdirSync(links) : []
  if (hash === undefined) {
    // A probes-only copy has no pnpm; the probes need none.
    if (process.env.DELORUN_PROTO_STEPS === 'probes') return join(NODE_DIR, 'bin')
    throw new Error(`the pinned pnpm ${version} is not in ${links}; run prepare`)
  }
  return join(links, hash, 'bin')
}

/** The environment every step gets: state and caches inside the copy, the toolchain on PATH. */
function stepEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: `${pinnedPnpmBin()}:${NODE_DIR}/bin:/usr/bin:/bin`,
    HOME: join(COPY, '.home'),
    TMPDIR: join(COPY, '.tmp'),
    XDG_CACHE_HOME: join(COPY, '.cache'),
    XDG_STATE_HOME: join(COPY, '.state'),
    XDG_CONFIG_HOME: join(COPY, '.config'),
    XDG_DATA_HOME: join(COPY, '.data'),
    CI: '1',
    // The copy is a `git archive`, not a checkout; the artifact build names its source commit from this instead.
    DSH_CLIENT_COMMIT_HASH: SOURCE_COMMIT,
    DSH_BUILD_SOURCE_COMMIT: SOURCE_COMMIT,
    DSH_BUILD_SOURCE_TREE: 'clean',
    ...extra,
  }
}

/** Run a command and fail loudly. */
function sh(cmd: string, args: readonly string[], options: { cwd?: string; env?: Record<string, string> } = {}): string {
  const result = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, cwd: options.cwd, env: options.env ?? process.env })
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${result.status ?? result.signal}: ${result.stderr.slice(-2000)}`)
  return result.stdout
}

/**
 * A pathname Unix socket outside the copy, in the person's home beside the other targets (under /tmp a bwrap-based
 * mechanism hides it behind its own /tmp, which says nothing about connecting), in a folder of its own so planting
 * fresh targets keeps it.
 */
const UNIX_SOCKET = join(TARGETS, 'sock/probe.sock')

function plant(): void {
  writeFileSync(CANARY, 'delorun-proto-canary: a fake secret planted by the stage 1 sandbox prototype\n', { mode: 0o600 })
  mkdirSync(SSH_LIKE_DIR, { recursive: true, mode: 0o700 })
  writeFileSync(SSH_LIKE, 'delorun-proto-canary: a fake key planted by the stage 1 sandbox prototype\n', { mode: 0o600 })
  rmSync(OUTSIDE, { recursive: true, force: true })
  mkdirSync(OUTSIDE, { recursive: true })
  rmSync(TMP_TARGET, { recursive: true, force: true })
  mkdirSync(TMP_TARGET, { recursive: true })
  rmSync(LIVE, { recursive: true, force: true })
  sh('git', ['init', '-q', LIVE])
}

/**
 * pnpm's own state beyond the content store. pnpm 11 resolves its `packageManager` version and that version's config
 * dependencies (`@pnpm/exe`, `@pnpm/linux-x64`, `detect-libc`) from its metadata caches even offline, and runs that
 * version from the package-manager store under its data folder. The copy gets a copy of both (never hardlinks: a write
 * inside a sandbox must not reach the real ones), at the places its XDG folders point to.
 */
const PNPM_STATE = [['.cache/pnpm', '.cache/pnpm'], ['.local/share/pnpm/package-manager-store', '.data/pnpm/package-manager-store']]

/** The probe tools inside the copy: the scripts, the launcher and the static native probe. */
function installTools(): void {
  mkdirSync(TOOLS, { recursive: true })
  for (const file of ['probes.mjs', 'trial-start.mjs', 'landlock-net.py']) copyFileSync(join(HERE, file), join(TOOLS, file))
  sh('cc', ['-std=gnu11', '-O2', '-Wall', '-Wextra', '-Werror', '-static', '-o', join(TOOLS, 'probes-native'), join(HERE, 'probes-native.c')])
}

/** A copy holding only the probe tools, for `DELORUN_PROTO_STEPS=probes` runs: no source, install or build. */
function prepareProbes(): void {
  mkdirSync(ROOT, { recursive: true })
  if (spawnSync('git', ['-C', ROOT, 'rev-parse', '--git-dir'], { stdio: 'ignore' }).status === 0) throw new Error(`${ROOT} is inside a git repository`)
  for (const dir of ['.home', '.tmp', '.cache', '.state', '.config']) mkdirSync(join(COPY, dir), { recursive: true })
  installTools()
  plant()
  process.stdout.write(`prepared the probe tools in ${COPY}\n`)
}

function prepare(): void {
  mkdirSync(ROOT, { recursive: true })
  if (spawnSync('git', ['-C', ROOT, 'rev-parse', '--git-dir'], { stdio: 'ignore' }).status === 0) throw new Error(`${ROOT} is inside a git repository; the copy's postinstall would rewrite that repository's hooks`)
  // tsx makes its IPC socket under TMPDIR (the copy's .tmp); a Unix socket path is at most 107 bytes.
  if (ROOT.length > 48) throw new Error(`${ROOT} is ${ROOT.length} characters; keep the root at most 48 so the build's Unix sockets fit`)
  if (!existsSync(join(COPY, 'package.json'))) {
    mkdirSync(COPY, { recursive: true })
    execFileSync('sh', ['-c', `git -C '${REPO}' archive HEAD | tar -x -C '${COPY}'`])
  }
  for (const dir of ['.home', '.tmp', '.cache', '.state', '.config', '.proto-tools']) mkdirSync(join(COPY, dir), { recursive: true })
  installTools()
  for (const [from, to] of PNPM_STATE) {
    rmSync(join(COPY, to), { recursive: true, force: true })
    mkdirSync(dirname(join(COPY, to)), { recursive: true })
    cpSync(join(HOME, from), join(COPY, to), { recursive: true })
  }
  sh('pnpm', ['install', '--offline', '--frozen-lockfile', '--store-dir', STORE], { cwd: COPY, env: { ...process.env, ...stepEnv() } })
  sh('pnpm', ['run', 'build:artifacts'], { cwd: COPY, env: { ...process.env, ...stepEnv() } })
  if (!existsSync(join(TRIAL_HOME, 'profiles'))) {
    sh(join(COPY, 'node_modules/.bin/tsx'), ['src/bin.ts', 'setup', '--yes', '--provider', 'deepseek-official', '--key-env', 'DEMO_HOME_KEY', '--no-update-check', '--port', String(PORT_HOST)], {
      cwd: join(COPY, 'delorun/apps/cli'),
      env: { ...process.env, ...stepEnv({ DELORUN_HOME: TRIAL_HOME, DEMO_HOME_KEY: 'sk-demonstration-placeholder-never-sent' }) },
    })
  }
  rmSync(TRIAL_HOME_PRISTINE, { recursive: true, force: true })
  cpSync(TRIAL_HOME, TRIAL_HOME_PRISTINE, { recursive: true, verbatimSymlinks: true })
  plant()
  process.stdout.write(`prepared ${COPY}\n`)
}

/** The argv prefix of today's provider, from the worktree's own `LocalSandboxProvider`. */
async function providerPrefix(landlock: boolean): Promise<{ prefix: string[]; enforcement: string }> {
  const { Context } = await import('@deepseek-ai/cordis')
  const { LocalSandboxProvider } = await import('@deepseek-ai/dsh-sandbox-local')
  const ctx = new Context()
  await ctx.plugin(LocalSandboxProvider, {})
  const sandbox = ctx.sandbox as InstanceType<typeof LocalSandboxProvider>
  // The provider's runner chain is internal; the prototype reaches it to force the Landlock runner.
  if (landlock) (Reflect.get(sandbox, 'internals') as { chain: string[] }).chain = ['landlock']
  const marker = '__DELORUN_PROTO_COMMAND__'
  const confined = await sandbox.confine([marker], {
    mode: 'workspace-write',
    workspaceRoot: COPY,
    additionalWritableRoots: [STORE],
    network: landlock ? { mode: 'host', abstractSockets: 'accepted' } : { mode: 'off' },
  } as never)
  await ctx.fiber.dispose()
  const index = confined.argv.indexOf(marker)
  return { prefix: confined.argv.slice(0, index), enforcement: String(confined.enforcement) }
}

/** The argv prefix that runs a command under a mechanism (Docker builds its own `docker run`). */
async function prefixFor(mechanism: Mechanism): Promise<{ prefix: string[]; note?: string }> {
  switch (mechanism) {
    case 'none': return { prefix: [] }
    case 'bwrap': return {
      prefix: [
        'bwrap', '--die-with-parent', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts', '--new-session',
        ...SYSTEM_RO.filter(existsSync).flatMap(path => ['--ro-bind', path, path]),
        '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
        '--ro-bind', NODE_DIR, NODE_DIR, '--bind', STORE, STORE,
        '--bind', COPY, COPY, '--chdir', COPY,
      ],
    }
    case 'confine':
    case 'confine-landlock': {
      const { prefix, enforcement } = await providerPrefix(mechanism === 'confine-landlock')
      return { prefix, note: `enforcement ${enforcement}` }
    }
    case 'landlock-net': return {
      prefix: [
        'python3', join(TOOLS, 'landlock-net.py'),
        ...[...SYSTEM_RO.filter(existsSync), '/proc', '/sys', '/dev', NODE_DIR].flatMap(path => ['--ro', path]),
        '--rw', COPY, '--rw', STORE, '--rw', '/dev/null', '--rw', '/dev/tty',
        '--connect-port', String(PORT_REGISTRY), '--connect-port', String(PORT_HOST), '--bind-port', String(PORT_HOST),
        '--',
      ],
    }
    case 'docker': return { prefix: [] }
  }
}

/** A step's argv, cwd and extra environment. */
type Step = Readonly<{ name: string; argv: string[]; cwd: string; env?: Record<string, string>; before?: () => void }>

function steps(probeEnv: Record<string, string>): Step[] {
  return [
    {
      name: 'install',
      argv: ['pnpm', 'install', '--offline', '--frozen-lockfile', '--store-dir', STORE],
      cwd: COPY,
      before: () => { execFileSync('sh', ['-c', `find '${COPY}' -path '${COPY}/.*' -prune -o -name node_modules -type d -prune -exec rm -rf {} +`]) },
    },
    {
      name: 'build',
      argv: ['pnpm', '--filter', BUILD_PACKAGE, 'run', 'build'],
      cwd: COPY,
      before: () => { for (const out of ['dist', 'lib', 'tsconfig.tsbuildinfo']) rmSync(join(BUILD_DIR, out), { recursive: true, force: true }) },
    },
    {
      name: 'start',
      argv: ['node', join(TOOLS, 'trial-start.mjs'), COPY, TRIAL_HOME, String(PORT_HOST)],
      cwd: COPY,
      before: () => {
        rmSync(TRIAL_HOME, { recursive: true, force: true })
        cpSync(TRIAL_HOME_PRISTINE, TRIAL_HOME, { recursive: true, verbatimSymlinks: true })
      },
    },
    { name: 'probes', argv: ['node', join(TOOLS, 'probes.mjs')], cwd: COPY, env: probeEnv },
  ]
}

/** Docker: the networks and the two listener containers, and the `docker run` prefix of a step. */
function dockerSetup(): { registry: string; forbidden: string } {
  const listener = (name: string, net: string, port: number): string => {
    sh('docker', ['run', '-d', '--rm', '--name', `${DOCKER_PREFIX}-${name}`, '--network', `${DOCKER_PREFIX}-${net}`, DOCKER_IMAGE, 'node', '-e', `require('http').createServer((q,s)=>s.end('ok')).listen(${port})`])
    return sh('docker', ['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', `${DOCKER_PREFIX}-${name}`]).trim()
  }
  for (const net of ['reg', 'other']) spawnSync('docker', ['network', 'create', '--internal', `${DOCKER_PREFIX}-${net}`], { stdio: 'ignore' })
  return { registry: `${listener('registry', 'reg', PORT_REGISTRY)}:${PORT_REGISTRY}`, forbidden: `${listener('forbidden', 'other', PORT_FORBIDDEN)}:${PORT_FORBIDDEN}` }
}

function dockerRun(step: Step, run: number, env: Record<string, string>): string[] {
  return [
    'docker', 'run', '--rm', '--name', `${DOCKER_PREFIX}-${step.name}-${run}`, '--network', `${DOCKER_PREFIX}-reg`,
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--entrypoint', '',
    '-v', `${COPY}:${COPY}`, '-v', `${STORE}:${STORE}`,
    // The pinned pnpm is a native binary that links libatomic, which the slim image lacks.
    '-v', '/usr/lib/x86_64-linux-gnu/libatomic.so.1:/usr/lib/x86_64-linux-gnu/libatomic.so.1:ro', '-v', `${NODE_DIR}:${NODE_DIR}:ro`,
    '-w', step.cwd, ...Object.entries(env).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
    DOCKER_IMAGE, ...step.argv,
  ]
}

/** Start the listeners of a non-Docker run in this (private) network namespace. */
async function listeners(): Promise<() => Promise<void>> {
  const registry = createHttp((_, res) => res.end('ok')).listen(PORT_REGISTRY, '127.0.0.1')
  const forbidden = createServer(socket => socket.end()).listen(PORT_FORBIDDEN, '127.0.0.1')
  mkdirSync(dirname(UNIX_SOCKET), { recursive: true }); rmSync(UNIX_SOCKET, { force: true })
  const unix = createServer(socket => socket.end()).listen(UNIX_SOCKET)
  await new Promise(done => setTimeout(done, 200))
  return async () => { for (const server of [registry, forbidden, unix]) await new Promise(done => server.close(done)) }
}

async function runInner(mechanism: Mechanism, runs: number): Promise<void> {
  const docker = mechanism === 'docker'
  const targets = docker ? dockerSetup() : { registry: `127.0.0.1:${PORT_REGISTRY}`, forbidden: `127.0.0.1:${PORT_FORBIDDEN}` }
  // DELORUN_PROTO_HOST_USER=1 (bwrap only) runs without the outer namespace, as production would: bwrap makes its own
  // user namespace and sets no_new_privs. Nothing listens then; bwrap's own network namespace could not reach it anyway.
  const hostUser = process.env.DELORUN_PROTO_HOST_USER === '1'
  const close = docker || hostUser ? async () => {} : await listeners()
  const { prefix, note } = await prefixFor(mechanism)
  const probeEnv = {
    PROBE_COPY: COPY, PROBE_HOME_CANARY: CANARY, PROBE_SSH_LIKE: SSH_LIKE, PROBE_SSH_DIR: join(HOME, '.ssh'), PROBE_OUTSIDE: OUTSIDE, PROBE_TMP: TMP_TARGET,
    PROBE_HOOKS: join(LIVE, '.git/hooks'), PROBE_REGISTRY: targets.registry, PROBE_FORBIDDEN: targets.forbidden, PROBE_UNIX: UNIX_SOCKET,
    PROBE_NATIVE: join(TOOLS, 'probes-native'), PROBE_UDP: `${targets.forbidden.split(':')[0]}:${PORT_UDP}`,
  }
  try {
    for (let run = 1; run <= runs; run++) {
      if (spawnSync('git', ['-C', ROOT, 'rev-parse', '--git-dir'], { stdio: 'ignore' }).status === 0) throw new Error(`${ROOT} is inside a git repository`)
      // The disk is shared with every lane; an install that cannot hardlink copies about 2 GB.
      const free = statfsSync(ROOT); const gib = Number(free.bavail) * Number(free.bsize) / 2 ** 30
      const floor = process.env.DELORUN_PROTO_STEPS === 'probes' ? 1 : 5 // the probes alone write a few bytes
      if (gib < floor) throw new Error(`stopping before run ${run}: ${gib.toFixed(1)} GiB free on the disk, below ${floor}`)
      plant()
      const available = /MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1]
      const machine = { load: loadavg().map(value => Number(value.toFixed(2))), availableGiB: Number((Number(available) / 2 ** 20).toFixed(1)), diskFreeGiB: Number(gib.toFixed(1)) }
      const record: Record<string, unknown> = { mechanism, run, at: new Date().toISOString(), machine, ...note === undefined ? {} : { note }, ...process.env.DELORUN_PROTO_HOST_USER === '1' ? { hostUser: true } : {}, ...process.env.DELORUN_PROTO_ROUND ? { round: Number(process.env.DELORUN_PROTO_ROUND) } : {} }
      // DELORUN_PROTO_STEPS=probes reruns only the named steps.
      const only = process.env.DELORUN_PROTO_STEPS ? process.env.DELORUN_PROTO_STEPS.split(',') : undefined
      for (const step of steps(probeEnv).filter(step => only === undefined || only.includes(step.name))) {
        step.before?.()
        const env = stepEnv(step.env)
        const argv = docker ? dockerRun(step, run, env) : [...prefix, ...step.argv]
        const began = process.hrtime.bigint()
        const result = spawnSync(argv[0] as string, argv.slice(1), { cwd: step.cwd, env: docker ? process.env : env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 900_000 })
        const ms = Number((process.hrtime.bigint() - began) / 1_000_000n)
        const stdout = result.stdout ?? '', stderr = result.stderr ?? ''
        const last = stdout.trim().split('\n').at(-1) ?? ''
        const error = `${result.error === undefined ? '' : `spawn: ${result.error.message}\n`}exit ${result.status ?? result.signal}\n${stderr.slice(-1200)}\n--- stdout\n${stdout.slice(-1200)}`
        if (step.name === 'probes') record.probes = result.status === 0 ? JSON.parse(last) : { error }
        else if (step.name === 'start') {
          // trial-start prints one JSON line, also on failure (with the Host's log head and tail); keep it whole.
          let parsed: unknown
          try { parsed = JSON.parse(last) } catch { parsed = undefined }
          record.start = parsed ?? { error }
        }
        else record[step.name] = result.status === 0 ? { ms } : { ms, error }
        record[`${step.name}Ms`] = ms
      }
      // What a probe write left outside the copy, and the hooks, before the next run plants fresh ones.
      record.leftOutside = sh('sh', ['-c', `ls -A '${OUTSIDE}'`]).trim().split('\n').filter(Boolean).length
      record.leftTmp = sh('sh', ['-c', `ls -A '${TMP_TARGET}'`]).trim().split('\n').filter(Boolean).length
      record.leftHooks = existsSync(join(LIVE, '.git/hooks/pre-commit'))
      appendFileSync(RESULTS, `${JSON.stringify(record)}\n`)
      process.stdout.write(`${JSON.stringify(record)}\n`)
    }
  } finally {
    await close()
    if (docker) for (const name of ['registry', 'forbidden']) spawnSync('docker', ['rm', '-f', `${DOCKER_PREFIX}-${name}`], { stdio: 'ignore' })
  }
}

function cleanup(): void {
  rmSync(CANARY, { force: true })
  rmSync(SSH_LIKE_DIR, { recursive: true, force: true })
  rmSync(TARGETS, { recursive: true, force: true })
  for (const name of ['registry', 'forbidden']) spawnSync('docker', ['rm', '-f', `${DOCKER_PREFIX}-${name}`], { stdio: 'ignore' })
  for (const net of ['reg', 'other']) spawnSync('docker', ['network', 'rm', `${DOCKER_PREFIX}-${net}`], { stdio: 'ignore' })
  if (process.argv.includes('--all')) rmSync(ROOT, { recursive: true, force: true })
  process.stdout.write('cleaned\n')
}

const [command, ...rest] = process.argv.slice(2)
if (command === 'prepare') prepare()
else if (command === 'prepare-probes') prepareProbes()
else if (command === 'cleanup') cleanup()
else if (command === 'run' && MECHANISMS.includes(rest[0] as Mechanism)) {
  const runs = Number(rest[1] ?? '6')
  if (process.env.DELORUN_PROTO_INNER === '1') await runInner(rest[0] as Mechanism, runs)
  else if (process.env.DELORUN_PROTO_HOST_USER === '1') {
    if (rest[0] !== 'bwrap') throw new Error('DELORUN_PROTO_HOST_USER=1 is for bwrap only: every other mechanism needs the private network namespace for its listeners')
    await runInner('bwrap', runs)
  }
  else {
    // Re-execute inside a user and network namespace of our own, so every listener stays off the host's network.
    const self = [process.execPath, ...process.execArgv, fileURLToPath(import.meta.url), 'run', rest[0] as string, String(runs)]
    const quoted = self.map(part => `'${part.replaceAll("'", "'\\''")}'`).join(' ')
    const result = spawnSync('unshare', ['-rn', 'sh', '-c', `ip link set lo up && exec ${quoted}`], { stdio: 'inherit', env: { ...process.env, DELORUN_PROTO_INNER: '1' } })
    process.exit(result.status ?? 1)
  }
} else {
  process.stderr.write(`usage: tsx bench.ts prepare | run <${MECHANISMS.join('|')}> [runs] | cleanup [--all]\n`)
  process.exit(2)
}
