/**
 * A journey stopped by a signal removes its networks before it ends: the check runner stops a run with SIGTERM to its
 * whole process group, and the spec's own teardown then never runs (#296). No Docker: the remover is a stand-in.
 */
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { removeOnSignal, trackNetwork, type Network } from './machine.ts'

const MACHINE = fileURLToPath(new URL('./machine.ts', import.meta.url))
// The repository root, whose `tsx` loads the TypeScript; under `node --import` the signal reaches the script's own process.
const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url))
const FIXTURE = fileURLToPath(new URL('./fixtures/stopped-run/', import.meta.url))

/**
 * Wait until a condition holds.
 * @param holds - the condition.
 * @param what - what is awaited, for the error.
 */
async function until(holds: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (holds()) return
    await new Promise(done => setTimeout(done, 100))
  }
  throw new Error(`timed out waiting for ${what}`)
}

/**
 * A network as the journey makes one, without Docker.
 * @param name - its name.
 * @returns the network.
 */
function network(name: string): Network {
  return { id: name, name, gateway: `${name}-gateway`, image: 'image:tag', ports: [4001], shared: '/shared', thisComputer: [], owner: 'run.delo.journey.owner=1:2' }
}

/** A process stand-in that records the signals it sends itself. */
class FakeProcess extends EventEmitter {
  readonly pid = 4242
  readonly sent: string[] = []
  readonly written: string[] = []
  readonly stderr = { write: (text: string): boolean => this.written.push(text) > 0 }
  kill(pid: number, signal: string): boolean {
    this.sent.push(`${String(pid)} ${signal}`)
    return true
  }
}

describe('a journey stopped by a signal', () => {
  it('removes every network it made and has not removed, then ends by the signal; a failed removal is reported and the rest still go', () => {
    const target = new FakeProcess()
    const removed: string[] = []
    removeOnSignal((each) => {
      if (each.name === 'b') throw new Error('engine gone')
      removed.push(each.name)
    }, target)
    for (const name of ['a', 'b', 'c']) trackNetwork(network(name))
    expect(target.listenerCount('SIGTERM')).toBe(1)
    target.emit('SIGTERM', 'SIGTERM')
    expect(removed).toEqual(['a', 'c'])
    expect(target.written.join('')).toContain('b was not removed on SIGTERM: engine gone')
    // The handler is gone from every stopping signal, so the signal it sends itself takes its default action.
    expect(['SIGTERM', 'SIGINT', 'SIGHUP'].map(signal => target.listenerCount(signal))).toEqual([0, 0, 0])
    expect(target.sent).toEqual(['4242 SIGTERM'])
  })

  it('leaves the end to another listener of the signal, and removes nothing twice', () => {
    const target = new FakeProcess()
    const removed: string[] = []
    target.on('SIGINT', () => undefined)
    removeOnSignal((each) => { removed.push(each.name) }, target)
    trackNetwork(network('d'))
    target.emit('SIGINT', 'SIGINT')
    target.emit('SIGINT', 'SIGINT')
    expect(removed).toEqual(['d'])
    expect(target.sent).toEqual([])
  })

  it('ends a real process stopped with SIGTERM only after its networks are removed', async (test) => {
    const directory = mkdtempSync(join(tmpdir(), 'journey-teardown-'))
    test.onTestFinished(() => { rmSync(directory, { recursive: true, force: true }) })
    const out = join(directory, 'removed')
    const script = [
      `import { appendFileSync } from 'node:fs'`,
      `import { removeOnSignal, trackNetwork } from ${JSON.stringify(MACHINE)}`,
      `removeOnSignal(network => { appendFileSync(${JSON.stringify(out)}, network.name + '\\n') })`,
      `for (const name of ['delorun-journey-1', 'delorun-journey-2']) trackNetwork({ id: name, name, gateway: '', image: '', ports: [], shared: '', thisComputer: [], owner: '' })`,
      `setInterval(() => undefined, 1000)`,
      `process.stdout.write('ready\\n')`,
    ].join('\n')
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise<void>((ready, failed) => {
      child.stdout.on('data', (chunk: Buffer) => { if (chunk.toString().includes('ready')) ready() })
      child.once('exit', code => { failed(new Error(`the child ended before it was ready: ${String(code)}`)) })
    })
    const ended = new Promise<NodeJS.Signals | null>((done) => { child.once('exit', (_code, signal) => { done(signal) }) })
    child.kill('SIGTERM')
    expect(await ended).toBe('SIGTERM')
    expect(readFileSync(out, 'utf8')).toBe('delorun-journey-1\ndelorun-journey-2\n')
  }, 60_000)

  it('removes its networks in a vitest fork worker whose process group the check runner stops with SIGTERM', async (test) => {
    const directory = mkdtempSync(join(tmpdir(), 'journey-teardown-'))
    test.onTestFinished(() => { rmSync(directory, { recursive: true, force: true }) })
    const out = join(directory, 'removed')
    const ready = join(directory, 'ready')
    const config = join(directory, 'vitest.config.mjs')
    writeFileSync(config, `export default { root: ${JSON.stringify(FIXTURE)}, test: { include: ['stopped.fixture.ts'], pool: 'forks' } }\n`)
    // As runPlan starts a check: the leader of its own process group, which a stop signals as a whole.
    const child = spawn(join(ROOT, 'node_modules/.bin/vitest'), ['run', '--config', config], {
      cwd: ROOT, detached: true, stdio: 'ignore', env: { ...process.env, JOURNEY_FIXTURE_OUT: out, JOURNEY_FIXTURE_READY: ready },
    })
    const ended = new Promise<void>((done) => { child.once('exit', () => { done() }) })
    await until(() => existsSync(ready), 'the fixture to start')
    const worker = Number(readFileSync(ready, 'utf8'))
    process.kill(-(child.pid ?? 0), 'SIGTERM')
    await ended
    await until(() => { try { process.kill(worker, 0); return false } catch { return true } }, 'the fork worker to end')
    expect(readFileSync(out, 'utf8')).toBe('delorun-journey-1\ndelorun-journey-2\n')
  }, 60_000)
})
