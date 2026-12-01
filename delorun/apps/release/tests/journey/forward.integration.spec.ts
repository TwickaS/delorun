/**
 * The journey's route from its gateway container to this computer, without a Docker engine: which route an engine
 * gets, what the gateway container is started with, and the forwarder (`forward.mjs`) piping both ways between a
 * directory of Unix sockets and a loopback port, as this computer and the gateway run it.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { statSync } from 'node:fs'
import { connect, createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, type TestContext } from 'vitest'
import { scratch } from '../support.ts'
import { closeHostRoute, gatewayArguments, hostForwarder, hostRoute, MOUNT, remoteEngineProblem, type EngineFacts } from './machine.ts'
import { freeLoopbackPort } from './servers.ts'

const FORWARD = fileURLToPath(new URL('forward.mjs', import.meta.url))
const CALLER = `${String(process.getuid?.())}:${String(process.getgid?.())}`

/** A rootful engine on this Linux computer, the facts a case changes one of. */
const LOCAL: EngineFacts = { operatingSystem: 'Ubuntu 24.04.3 LTS', rootless: false, remapped: false, endpoint: 'unix:///var/run/docker.sock', platform: 'linux' }

/**
 * A server that answers every connection with one line and closes it, until the test ends.
 * @param test - the running test.
 * @param where - the loopback port or the Unix socket path to listen on.
 * @param answer - the line.
 * @returns once it listens.
 */
async function answering(test: TestContext, where: number | string, answer: string): Promise<void> {
  const server: Server = createServer(socket => socket.end(`${answer}\n`))
  test.onTestFinished(() => new Promise<void>(done => server.close(() => done())))
  await new Promise<void>((done, fail) => {
    server.once('error', fail)
    if (typeof where === 'number') server.listen(where, '127.0.0.1', done)
    else server.listen(where, done)
  })
}

/**
 * Connect and read until the other side closes.
 * @param where - the loopback port or the Unix socket path to connect to.
 * @returns what was received.
 */
function received(where: number | string): Promise<string> {
  return new Promise((done, fail) => {
    let text = ''
    const socket = typeof where === 'number' ? connect(where, '127.0.0.1') : connect(where)
    socket.on('data', (chunk: Buffer) => { text += chunk.toString('utf8') })
    socket.once('error', fail)
    socket.once('close', () => done(text))
  })
}

/**
 * Whether a process has ended.
 * @param child - the process.
 * @returns once it has.
 */
function ended(child: ChildProcess): Promise<void> {
  return new Promise(done => (child.exitCode !== null || child.signalCode !== null ? done() : child.once('exit', () => done())))
}

describe('the journey gateway\'s route to this computer', () => {
  it('uses sockets for an engine on this Linux computer, as the user that owns their directory in the container', () => {
    expect(hostRoute(LOCAL, '/run/sockets')).toEqual({ kind: 'sockets', directory: '/run/sockets', user: CALLER })
    expect(hostRoute({ ...LOCAL, rootless: true }, '/run/sockets')).toEqual({ kind: 'sockets', directory: '/run/sockets', user: '0:0' })
    expect(hostRoute({ ...LOCAL, rootless: true, endpoint: 'unix:///run/user/1000/docker.sock' }, '/run/sockets')).toEqual({ kind: 'sockets', directory: '/run/sockets', user: '0:0' })
  })

  it('uses the name on Docker Desktop, and on an engine in a virtual machine on a computer that is not Linux', () => {
    expect(hostRoute({ ...LOCAL, operatingSystem: 'Docker Desktop' }, '/run/sockets')).toEqual({ kind: 'name' })
    expect(hostRoute({ ...LOCAL, operatingSystem: 'Docker Desktop', endpoint: 'unix:///home/person/.docker/desktop/docker.sock' }, '/run/sockets')).toEqual({ kind: 'name' })
    expect(hostRoute({ ...LOCAL, operatingSystem: 'OrbStack', platform: 'darwin' }, '/run/sockets')).toEqual({ kind: 'name' })
    expect(hostRoute({ ...LOCAL, platform: 'darwin', endpoint: 'unix:///Users/person/.colima/default/docker.sock' }, '/run/sockets')).toEqual({ kind: 'name' })
    expect(hostRoute({ ...LOCAL, operatingSystem: 'Docker Desktop', platform: 'win32', endpoint: 'npipe:////./pipe/docker_engine' }, '/run/sockets')).toEqual({ kind: 'name' })
  })

  it('refuses an engine on another computer, and takes a Unix socket or a named pipe to be on this one', () => {
    expect(remoteEngineProblem('unix:///var/run/docker.sock')).toBeUndefined()
    expect(remoteEngineProblem('npipe:////./pipe/docker_engine')).toBeUndefined()
    for (const endpoint of ['tcp://192.0.2.1:2376', 'ssh://builder.example', '']) {
      expect(remoteEngineProblem(endpoint)).toBe(`the Docker engine at ${endpoint} is not on this computer, and the journey mounts this computer's directories into its containers and serves them from its loopback address`)
    }
    // Sockets on this computer would be mounted from the other one, so the route never picks them for such an engine.
    expect(hostRoute({ ...LOCAL, endpoint: 'ssh://builder.example' }, '/run/sockets')).toEqual({ kind: 'name' })
  })

  it('refuses a rootful engine that remaps container users, where no container user owns the socket directory', () => {
    expect(() => hostRoute({ ...LOCAL, remapped: true }, '/run/sockets')).toThrow(/^the Docker engine remaps container users \(userns-remap\)/u)
    expect(hostRoute({ ...LOCAL, remapped: true, operatingSystem: 'Docker Desktop' }, '/run/sockets')).toEqual({ kind: 'name' })
  })

  it('starts the gateway with no capability on either route', () => {
    for (const route of [{ kind: 'name' } as const, { kind: 'sockets', directory: '/run/sockets', user: '0:0' } as const]) {
      const args = gatewayArguments('gateway', 'label=1', 'image:tag', [4001], route, 'owner=1:2')
      expect(args.slice(9, 13)).toEqual(['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'])
      expect(args.indexOf('--cap-drop')).toBeLessThan(args.indexOf('image:tag'))
    }
  })

  it('starts the gateway towards the name without a user or a socket directory', () => {
    const args = gatewayArguments('gateway', 'label=1', 'image:tag', [4001, 4002], { kind: 'name' }, 'owner=1:2')
    expect(args.slice(0, 9)).toEqual(['run', '--detach', '--init', '--name', 'gateway', '--label', 'label=1', '--label', 'owner=1:2'])
    expect(args.slice(-7)).toEqual(['image:tag', 'node', `${MOUNT}/forward.mjs`, '0.0.0.0', 'host.docker.internal', '4001', '4002'])
    expect(args).not.toContain('--user')
    expect(args.filter(arg => arg === '--volume')).toHaveLength(1)
  })

  it('starts the gateway towards the sockets with their directory mounted read-only and the user that may connect', () => {
    const args = gatewayArguments('gateway', 'label=1', 'image:tag', [4001, 4002], { kind: 'sockets', directory: '/run/sockets', user: '0:0' }, 'owner=1:2')
    expect(args.slice(args.indexOf('--user'), args.indexOf('image:tag'))).toEqual(['--user', '0:0', '--volume', '/run/sockets:/journey-sockets:ro'])
    expect(args.slice(args.indexOf('image:tag'))).toEqual(['image:tag', 'node', `${MOUNT}/forward.mjs`, '0.0.0.0', 'unix:/journey-sockets', '4001', '4002'])
    expect(args).not.toContain('host.docker.internal')
  })
})

describe('the journey\'s forwarder', () => {
  it('pipes each socket of a directory to the same port of this computer\'s loopback address', async (test) => {
    const directory = scratch(test, 'delorun-journey-sockets-')
    const [first, second] = [await freeLoopbackPort(), await freeLoopbackPort()]
    await answering(test, first, 'first server')
    await answering(test, second, 'second server')
    const forwarder = await hostForwarder(directory, [first, second])
    test.onTestFinished(() => { forwarder.kill() })
    expect(statSync(join(directory, `${String(first)}.sock`)).isSocket()).toBe(true)
    expect(await received(join(directory, `${String(first)}.sock`))).toBe('first server\n')
    expect(await received(join(directory, `${String(second)}.sock`))).toBe('second server\n')
  })

  it('pipes a port to the socket of that port in a directory, as the gateway container runs it', async (test) => {
    const directory = scratch(test, 'delorun-journey-sockets-')
    const port = await freeLoopbackPort()
    await answering(test, join(directory, `${String(port)}.sock`), 'behind the socket')
    const gateway = spawn(process.execPath, [FORWARD, '127.0.0.1', `unix:${directory}`, String(port)], { stdio: ['ignore', 'pipe', 'inherit'] })
    test.onTestFinished(() => { gateway.kill() })
    await new Promise<void>(done => gateway.stdout.once('data', () => done()))
    expect(await received(port)).toBe('behind the socket\n')
  })

  it('closes a connection whose target refuses, and keeps listening', async (test) => {
    const directory = scratch(test, 'delorun-journey-sockets-')
    const port = await freeLoopbackPort()
    const forwarder = await hostForwarder(directory, [port])
    test.onTestFinished(() => { forwarder.kill() })
    expect(await received(join(directory, `${String(port)}.sock`))).toBe('')
    await answering(test, port, 'now listening')
    expect(await received(join(directory, `${String(port)}.sock`))).toBe('now listening\n')
  })

  it('fails with the forwarder\'s own message when a socket cannot be made', async (test) => {
    const missing = join(scratch(test, 'delorun-journey-sockets-'), 'missing')
    // Node reports a socket path in a missing directory as ENOENT or, through libuv's mapping, as EACCES.
    await expect(hostForwarder(missing, [await freeLoopbackPort()])).rejects.toThrow(/^the forwarder on this computer ended with 1 before it listened: [\s\S]*listen E(NOENT|ACCES)/u)
  })

  it('ends the forwarder and removes its directory when the route is closed', async (test) => {
    const directory = scratch(test, 'delorun-journey-sockets-')
    const forwarder = await hostForwarder(directory, [await freeLoopbackPort()])
    closeHostRoute({ host: { forwarder, directory } })
    await ended(forwarder)
    expect(forwarder.signalCode).toBe('SIGTERM')
    expect(() => statSync(directory)).toThrow(/ENOENT/u)
    closeHostRoute(undefined)
    closeHostRoute({})
  })

  it('refuses a command line without a port', () => {
    const run = spawnSync(process.execPath, [FORWARD, '127.0.0.1', 'unix:/nonexistent'], { encoding: 'utf8', timeout: 30_000 })
    expect(run.status).toBe(2)
    expect(run.stderr).toContain('usage: node forward.mjs')
  })
})
