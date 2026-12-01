/**
 * The clean machine the journey installs into: an image made from the pinned Debian base of `images.json` and the
 * pinned Node distribution of `toolchain.json`, both read from this computer's caches, holding nothing of the
 * repository; and containers that reach only the spec's servers.
 *
 * Isolation: the journey's containers sit on a Docker network created `--internal`, which has no route out of Docker,
 * not to the internet and not to this computer. One gateway container sits on that network and on Docker's default
 * bridge and forwards exactly the spec's server ports to this computer's loopback address, where the spec's servers
 * listen. Docker Desktop names this computer `host.docker.internal` in every container, and the gateway forwards to
 * that name, as does an engine in a virtual machine on a computer that is not Linux. An engine that runs on this Linux
 * computer gives no such name, its bridge address is not the loopback address, and a rootless engine keeps its
 * containers from that address altogether, so there the gateway forwards to Unix sockets in a directory mounted into
 * it alone ({@link hostRoute}), and a forwarder on this computer pipes each socket to the loopback address. An engine
 * on another computer is refused ({@link remoteEngineProblem}). Inside each journey container a forwarder listens on
 * the loopback address on those ports and forwards to the gateway, because the launcher accepts an `http:` channel or
 * log origin only on loopback. The spec proves it: a request from a journey container to an address outside, to a name
 * outside, and to this computer at each address a container might reach it by ({@link Network.thisComputer}) all fail,
 * and no journey container holds the socket directory.
 *
 * Every container and network carries the label {@link JOURNEY_LABEL} with the run's id and {@link JOURNEY_OWNER_LABEL}
 * naming this process, and is removed after the run. A run stopped by a signal removes them before it ends
 * ({@link removeOnSignal}); one killed outright leaves them to the sweep a merge-tier run makes before the journey
 * (`delorun/apps/tools/src/checks/journey-orphans.ts`).
 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { JOURNEY_LABEL, JOURNEY_OWNER_LABEL, journeyOwner } from '@delorun/tools/src/checks/journey-orphans.ts'
import { builderUser, engineIsRootless } from '../../src/closure/native-build.ts'

export { JOURNEY_LABEL, JOURNEY_OWNER_LABEL }

/** The networks this process made and has not removed, which a stopping signal removes ({@link removeOnSignal}). */
const live = new Set<Network>()

/** Whether the stopping-signal handler is installed. */
let installed = false

/**
 * How long each Docker command of the stopping-signal handler may take. The handler runs synchronously and a later signal
 * cannot interrupt it, so a hung engine must not hold the stop: what is not removed in time carries the owner label, and
 * the sweep removes it.
 */
export const SIGNAL_DOCKER_TIMEOUT_MS = 20_000

/** The signals that stop a run: the check runner's on a stop or a timeout, a terminal's interrupt and hang-up. */
const STOPPING = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const

/** What {@link removeOnSignal} needs of a process: this one, or a stand-in in a spec. */
export interface SignalTarget {
  readonly pid: number
  readonly stderr: { write: (text: string) => unknown }
  on: (signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void) => unknown
  off: (signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void) => unknown
  listenerCount: (signal: NodeJS.Signals) => number
  kill: (pid: number, signal: NodeJS.Signals) => unknown
}

/**
 * On a stopping signal, remove every network this process made and has not removed, its containers and forwarder with
 * it, then let the signal end the process as it would have. A check runner that stops a run sends SIGTERM to the whole
 * process group, so the spec's own teardown never runs. {@link trackNetwork} installs it with the first network.
 * @param remove - removes one network; {@link removeNetwork} with {@link SIGNAL_DOCKER_TIMEOUT_MS} by default.
 * @param target - the process to listen on; this one by default.
 */
export function removeOnSignal(remove: (network: Network) => void = (network) => { removeNetwork(network, SIGNAL_DOCKER_TIMEOUT_MS) }, target: SignalTarget = process): void {
  installed = true
  const handler = (signal: NodeJS.Signals): void => {
    for (const each of STOPPING) target.off(each, handler)
    for (const network of [...live]) {
      live.delete(network)
      try {
        remove(network)
      } catch (error) {
        // What could not be removed carries the owner label; the next merge-tier run's sweep removes it.
        target.stderr.write(`journey: ${network.name} was not removed on ${signal}: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    }
    // With no other listener the signal's default action ends the process, as if no handler had been installed.
    if (target.listenerCount(signal) === 0) target.kill(target.pid, signal)
  }
  for (const signal of STOPPING) target.on(signal, handler)
}

/**
 * Track a network for the stopping-signal handler, installing the handler with the first network.
 * @param network - the network just made.
 */
export function trackNetwork(network: Network): void {
  if (!installed) removeOnSignal()
  live.add(network)
}

/** This directory, mounted read-only into every container at {@link MOUNT}, for the forwarder and the probe. */
const HERE = fileURLToPath(new URL('.', import.meta.url))

/** Where the journey's own files appear in a container. */
export const MOUNT = '/journey'

/** Where the run's files (the launcher tarball, archives, answers) appear in a container. */
export const SHARED = '/journey-run'

/** Where the directory of this computer's sockets appears in the gateway container, and in no other. */
export const SOCKETS = '/journey-sockets'

/** The name Docker Desktop gives this computer in every container. */
const DESKTOP_HOST = 'host.docker.internal'

/** The address a rootless engine's network driver gives this computer's loopback address, when the engine allows it. */
const ROOTLESS_HOST = '10.0.2.2'

/** The person's account in the image. */
export const PERSON = 'person'

/** The person's home directory in the image. */
export const PERSON_HOME = `/home/${PERSON}`

/** A finished command. */
export interface Finished {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/**
 * Run `docker` and wait for it.
 * @param args - its arguments.
 * @param timeout - milliseconds before it is killed.
 * @returns its standard output, trimmed.
 * @throws Error naming the command and its standard error when it fails.
 */
export function docker(args: readonly string[], timeout = 300_000): string {
  try {
    return execFileSync('docker', [...args], { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? ''
    throw new Error(`docker ${args.join(' ')} failed: ${stderr.trim() || String(error)}`)
  }
}

/**
 * Why an engine at an endpoint cannot run the journey: it is on another computer, where the directories the journey
 * mounts do not exist and this computer's servers are not reachable.
 * @param endpoint - where the `docker` command reaches the engine, such as `unix:///var/run/docker.sock`.
 * @returns the reason, or `undefined` for a Unix socket or a Windows named pipe, which are on this computer.
 */
export function remoteEngineProblem(endpoint: string): string | undefined {
  if (endpoint.startsWith('unix://') || endpoint.startsWith('npipe://')) return undefined
  return `the Docker engine at ${endpoint} is not on this computer, and the journey mounts this computer's directories into its containers and serves them from its loopback address`
}

/**
 * Where the `docker` command reaches the engine: `DOCKER_HOST`, or the endpoint of the context in use.
 * @returns the endpoint, such as `unix:///var/run/docker.sock`.
 */
function engineEndpoint(): string {
  return docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], 60_000)
}

/**
 * Why no Docker engine on this computer answers, or nothing when one does.
 * @returns the reason, or `undefined`.
 */
export function engineProblem(): string | undefined {
  let problem: string | undefined
  // A busy engine can miss one deadline; three misses in a row are an answer.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      docker(['info', '--format', '{{.ServerVersion}}'], 60_000)
      return remoteEngineProblem(engineEndpoint())
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error)
    }
  }
  return problem
}

/** What the image is made from. */
export interface ImageSources {
  /** The base image reference, pinned by digest. */
  readonly base: string
  /** The Node distribution tarball for Linux x64. */
  readonly nodeTarball: string
}

/**
 * Build the journey image, or reuse the one already built from the same sources. The base must already be in the
 * engine and the Node tarball is copied in; the build reaches the network once, for Debian's `git` package, which a
 * person installs when `delorun update` asks for it, because the profile history it keeps runs git.
 * @param sources - the base and the Node tarball.
 * @param scratch - a directory for the build context.
 * @returns the image's tag.
 */
export function journeyImage(sources: ImageSources, scratch: string): string {
  const dockerfile = [
    `FROM ${sources.base}`,
    'COPY node.tar.gz /tmp/node.tar.gz',
    `RUN tar -xzf /tmp/node.tar.gz -C /usr/local --strip-components=1 --no-same-owner --exclude=CHANGELOG.md --exclude=README.md --exclude=LICENSE && rm /tmp/node.tar.gz && useradd --create-home --shell /bin/sh ${PERSON}`,
    'RUN apt-get update && apt-get install --yes --no-install-recommends git && rm -rf /var/lib/apt/lists/*',
    `USER ${PERSON}`,
    `WORKDIR ${PERSON_HOME}`,
    '',
  ].join('\n')
  const tag = `delorun-journey-machine:${createHash('sha256').update(dockerfile).update(readFileSync(sources.nodeTarball)).digest('hex').slice(0, 16)}`
  if (docker(['image', 'ls', '-q', tag]) !== '') return tag
  const context = join(scratch, 'image')
  mkdirSync(context, { recursive: true })
  writeFileSync(join(context, 'Dockerfile'), dockerfile)
  copyFileSync(sources.nodeTarball, join(context, 'node.tar.gz'))
  docker(['build', '--quiet', '--label', `${JOURNEY_LABEL}=image`, '--tag', tag, context], 600_000)
  return tag
}

/**
 * How the gateway container reaches this computer's loopback address: by the name Docker Desktop gives this computer,
 * or through the Unix sockets of a directory on this computer, as a user that may connect to them.
 */
export type HostRoute
  = | { readonly kind: 'name' }
    | { readonly kind: 'sockets', readonly directory: string, readonly user: string }

/** What the journey reads of the engine and of this computer to choose the gateway's route. */
export interface EngineFacts {
  /** `docker info`'s `OperatingSystem`. */
  readonly operatingSystem: string
  /** Whether the engine is rootless. */
  readonly rootless: boolean
  /** Whether the engine maps container users to other users of this computer (`userns-remap`). */
  readonly remapped: boolean
  /** Where the `docker` command reaches the engine. */
  readonly endpoint: string
  /** This computer's platform, `process.platform`. */
  readonly platform: NodeJS.Platform
}

/**
 * Read the facts of the engine in use.
 * @returns the facts.
 */
export function engineFacts(): EngineFacts {
  const [operatingSystem = '', security = 'null'] = docker(['info', '--format', '{{.OperatingSystem}}\n{{json .SecurityOptions}}']).split('\n')
  return {
    operatingSystem,
    // The recipe's own reading of the security options, from the answer already in hand.
    rootless: engineIsRootless(() => ({ status: 0, stdout: security, stderr: '' })),
    remapped: security.includes('name=userns'),
    endpoint: engineEndpoint(),
    platform: process.platform,
  }
}

/**
 * Choose the gateway's route to this computer for an engine.
 * @param engine - the engine's facts.
 * @param directory - the directory on this computer that holds the sockets when the route needs them.
 * @returns the sockets route only for an engine that runs on this Linux computer: the caller is on Linux, the endpoint
 * is a Unix socket and the engine is not Docker Desktop. Its user is the one that owns the directory as the container
 * sees it: uid 0 on a rootless engine and the caller's uid and gid on a rootful one, the rule of the release recipe's
 * builder. Every other engine gets the name route: Docker Desktop, and an engine in a virtual machine on a computer
 * that is not Linux, whose file sharing carries no Unix socket.
 * @throws Error for a rootful engine that remaps container users, where no container user owns the directory.
 */
export function hostRoute(engine: EngineFacts, directory: string): HostRoute {
  if (engine.platform !== 'linux' || !engine.endpoint.startsWith('unix://') || engine.operatingSystem === 'Docker Desktop') return { kind: 'name' }
  if (engine.remapped && !engine.rootless) throw new Error('the Docker engine remaps container users (userns-remap), so no container user owns the directory of this computer\'s sockets, and the journey\'s gateway cannot reach the spec\'s servers; run the journey on an engine without userns-remap')
  return { kind: 'sockets', directory, user: builderUser(engine.rootless) }
}

/**
 * The `docker run` arguments of the gateway container.
 * @param gateway - the container's name.
 * @param label - the run's label.
 * @param image - the journey image.
 * @param ports - the spec's server ports.
 * @param route - how the gateway reaches this computer.
 * @param owner - the owner label, `<key>=<pid>:<start time>`.
 * @returns the arguments after `docker`. The gateway holds no capability and gains none: it only listens on unprivileged
 * ports and connects. Only the sockets route mounts the socket directory, read-only, and sets the user; a connection
 * to a socket needs no write to the directory.
 */
export function gatewayArguments(gateway: string, label: string, image: string, ports: readonly number[], route: HostRoute, owner: string): string[] {
  const reach = route.kind === 'name'
    ? { options: [], target: DESKTOP_HOST }
    : { options: ['--user', route.user, '--volume', `${route.directory}:${SOCKETS}:ro`], target: `unix:${SOCKETS}` }
  return ['run', '--detach', '--init', '--name', gateway, '--label', label, '--label', owner, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--volume', `${HERE}:${MOUNT}:ro`, ...reach.options, image, 'node', `${MOUNT}/forward.mjs`, '0.0.0.0', reach.target, ...ports.map(String)]
}

/**
 * Start the forwarder on this computer: one Unix socket per port in a directory, each piped to the same port of this
 * computer's loopback address.
 * @param directory - an existing directory only the caller can enter; its path and a port's file name fit a socket
 * address (107 bytes).
 * @param ports - the spec's server ports.
 * @param timeout - milliseconds it may take to listen.
 * @returns the forwarder's process, once every socket listens; the caller ends it.
 * @throws Error when it does not start, ends early or does not listen in time, with what it printed as the reason.
 */
export function hostForwarder(directory: string, ports: readonly number[], timeout = 30_000): Promise<ChildProcess> {
  const child = spawn(process.execPath, [join(HERE, 'forward.mjs'), `unix:${directory}`, '127.0.0.1', ...ports.map(String)], { stdio: ['ignore', 'pipe', 'pipe'] })
  let listening = ''
  let stderr = ''
  return new Promise((resolve, reject) => {
    const fail = (why: string): void => {
      clearTimeout(timer)
      child.kill()
      reject(new Error(`the forwarder on this computer ${why}${stderr.trim() === '' ? '' : `: ${stderr.trim()}`}`))
    }
    const timer = setTimeout(() => fail(`did not listen in ${directory} within ${String(timeout)} ms`), timeout)
    child.stdout.on('data', (chunk: Buffer) => {
      listening += chunk.toString('utf8')
      if (listening.split('\n').filter(line => line.startsWith('forwarding ')).length < ports.length) return
      clearTimeout(timer)
      resolve(child)
    })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.once('error', error => fail(`did not start (${error.message})`))
    child.once('exit', code => fail(`ended with ${String(code)} before it listened`))
  })
}

/** The journey's network and gateway. */
export interface Network {
  readonly id: string
  readonly name: string
  readonly gateway: string
  readonly image: string
  readonly ports: readonly number[]
  readonly shared: string
  /** The owner label, `<key>=<pid>:<start time>`, every container and network of the run carries. */
  readonly owner: string
  /**
   * The addresses a container might reach this computer by, none of which a journey container may reach: Docker
   * Desktop's name for it, the gateways of Docker's default bridge and of this network, and on a rootless engine the
   * address its network driver gives this computer's loopback address.
   */
  readonly thisComputer: readonly string[]
  /** The forwarder on this computer and its socket directory, where the gateway's route is the sockets one. */
  readonly host?: { readonly forwarder: ChildProcess, readonly directory: string }
}

/**
 * The gateway addresses of a Docker network.
 * @param network - the network's name.
 * @returns each address its address ranges name as their gateway.
 */
function gatewaysOf(network: string): string[] {
  return docker(['network', 'inspect', network, '--format', '{{range .IPAM.Config}}{{.Gateway}} {{end}}']).split(' ').filter(address => address !== '')
}

/**
 * Remove every container and network that carries one run's label.
 * @param id - the run's id.
 * @param name - the network's name.
 * @param timeout - milliseconds each Docker command may take.
 */
function removeLabelled(id: string, name: string, timeout?: number): void {
  const containers = docker(['ps', '-aq', '--filter', `label=${JOURNEY_LABEL}=${id}`], timeout).split('\n').filter(line => line !== '')
  if (containers.length > 0) docker(['rm', '--force', '--volumes', ...containers], timeout)
  docker(['network', 'rm', name], timeout)
}

/**
 * End the forwarder on this computer and remove its socket directory, where the network has them.
 * @param network - the network, or `undefined` when none was created.
 */
export function closeHostRoute(network: Pick<Network, 'host'> | undefined): void {
  if (network?.host === undefined) return
  network.host.forwarder.kill()
  rmSync(network.host.directory, { recursive: true, force: true })
}

/**
 * Create the internal network and its gateway, which forwards the spec's ports to this computer.
 * @param image - the journey image.
 * @param ports - the spec's server ports.
 * @param shared - the directory mounted read-only at {@link SHARED} in every journey container.
 * @returns the network.
 */
export async function journeyNetwork(image: string, ports: readonly number[], shared: string): Promise<Network> {
  const id = randomBytes(4).toString('hex')
  const name = `delorun-journey-${id}`
  const label = `${JOURNEY_LABEL}=${id}`
  const owner = `${JOURNEY_OWNER_LABEL}=${journeyOwner()}`
  const engine = engineFacts()
  // Under the system's temporary directory, whose path is short enough for a socket address.
  const directory = mkdtempSync(join(tmpdir(), 'delorun-journey-sockets-'))
  let host: Network['host']
  let created = false
  try {
    const route = hostRoute(engine, directory)
    if (route.kind === 'sockets') host = { forwarder: await hostForwarder(directory, ports), directory }
    else rmSync(directory, { recursive: true, force: true })
    docker(['network', 'create', '--internal', '--label', label, '--label', owner, name])
    created = true
    const gateway = `${name}-gateway`
    docker(gatewayArguments(gateway, label, image, ports, route, owner))
    docker(['network', 'connect', name, gateway])
    const thisComputer = [...new Set([DESKTOP_HOST, ...gatewaysOf('bridge'), ...gatewaysOf(name), ...engine.rootless ? [ROOTLESS_HOST] : []])]
    const network: Network = { id, name, gateway, image, ports, shared, thisComputer, owner, ...host === undefined ? {} : { host } }
    trackNetwork(network)
    return network
  } catch (error) {
    if (host === undefined) rmSync(directory, { recursive: true, force: true })
    else closeHostRoute({ host })
    try {
      if (created) removeLabelled(id, name)
    } catch {
      // The setup's own error is the one to report; what could not be removed carries the run's label.
    }
    throw error
  }
}

/**
 * Start one journey container on the internal network with its loopback forwarder.
 * @param network - the network.
 * @param role - a short name for the container.
 * @returns the container's name.
 */
export async function journeyContainer(network: Network, role: string): Promise<string> {
  const name = `${network.name}-${role}`
  docker(['run', '--detach', '--init', '--name', name, '--network', network.name, '--label', `${JOURNEY_LABEL}=${network.id}`, '--label', network.owner,
    '--volume', `${HERE}:${MOUNT}:ro`, '--volume', `${network.shared}:${SHARED}:ro`, network.image, 'sleep', 'infinity'])
  docker(['exec', '--detach', name, 'node', `${MOUNT}/forward.mjs`, '127.0.0.1', network.gateway, ...network.ports.map(String)])
  // The forwarder listens within a moment; the spec's first request would otherwise race it.
  for (let attempt = 0; attempt < 50; attempt++) {
    const probe = await exec(name, ['node', '-e', `require('node:net').connect(${String(network.ports[0])}, '127.0.0.1').on('connect', () => process.exit(0)).on('error', () => process.exit(1))`], {})
    if (probe.status === 0) return name
    await new Promise(done => setTimeout(done, 100))
  }
  throw new Error(`the forwarder in ${name} did not listen on 127.0.0.1:${String(network.ports[0])}`)
}

/**
 * Remove every container and network of one run, and end the forwarder on this computer.
 * @param network - the network, or `undefined` when none was created.
 * @param timeout - milliseconds each Docker command may take; {@link docker}'s default when undefined.
 */
export function removeNetwork(network: Network | undefined, timeout?: number): void {
  if (network === undefined) return
  live.delete(network)
  try {
    removeLabelled(network.id, network.name, timeout)
  } finally {
    closeHostRoute(network)
  }
}

/**
 * Run a command in a container as the person, without blocking this process, whose servers the command reaches.
 * @param container - the container.
 * @param command - the command and its arguments.
 * @param env - variables to set.
 * @param timeout - milliseconds before it is killed.
 * @returns its exit status and output.
 */
export function exec(container: string, command: readonly string[], env: Readonly<Record<string, string>>, timeout = 900_000): Promise<Finished> {
  const variables = Object.entries(env).flatMap(([name, value]) => ['--env', `${name}=${value}`])
  return new Promise((resolve) => {
    execFile('docker', ['exec', ...variables, container, ...command], { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ status: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout, stderr })
    })
  })
}

/** One answer an interactive command gets: the text to type once its output matches. */
export interface Answer {
  readonly when: RegExp
  readonly send: string
  /** Called with the output so far when the prompt appears, before the answer is typed. */
  readonly before?: (output: string) => Promise<void>
}

/**
 * Run a command in a container on a pseudo-terminal (`script`) of 200 columns, typing each answer once its prompt
 * appears. A terminal without a size gets prompts drawn one character per line.
 * @param container - the container.
 * @param command - the shell command line.
 * @param env - variables to set.
 * @param answers - the answers, in order.
 * @param timeout - milliseconds before it is killed.
 * @returns its exit status and the terminal's output.
 */
export function interact(container: string, command: string, env: Readonly<Record<string, string>>, answers: readonly Answer[], timeout = 900_000): Promise<Finished> {
  const variables = Object.entries(env).flatMap(([name, value]) => ['--env', `${name}=${value}`])
  const child = spawn('docker', ['exec', '--interactive', ...variables, container, 'script', '--quiet', '--flush', '--return', '--command', `stty cols 200 rows 50; ${command}`, '/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'] })
  let output = ''
  let stderr = ''
  let next = 0
  let answering = false
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout)
  const answer = async (): Promise<void> => {
    const pending = answers[next]
    if (answering || pending === undefined || !pending.when.test(output)) return
    answering = true
    next++
    await pending.before?.(output)
    child.stdin.write(pending.send)
    answering = false
    await answer()
  }
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8')
    void answer()
  })
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  return new Promise((resolve) => {
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ status: code, stdout: output, stderr })
    })
  })
}

/**
 * Whether a file exists on this computer, for the paths the spec checks before it runs.
 * @param path - the path.
 * @returns true when it exists.
 */
export function present(path: string): boolean {
  return existsSync(path)
}
