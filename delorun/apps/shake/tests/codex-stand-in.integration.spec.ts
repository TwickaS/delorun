import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, describe, expect, it } from 'vitest'
import { CODEX_PACKAGE, CODEX_STAND_IN, STAND_IN_CODEX_VERSION, standInManifest } from '../src/fixtures/codex-pack.ts'

type Frame = Record<string, unknown>

/** The stand-in as a process, with the frames it wrote and a way to wait for one. */
function startStandIn(env: NodeJS.ProcessEnv): { readonly child: ChildProcessWithoutNullStreams, send(frame: Frame): void, next(match: (frame: Frame) => boolean): Promise<Frame> } {
  const child = spawn(process.execPath, [CODEX_STAND_IN, 'app-server', '--stdio'], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const seen: Frame[] = []
  const waiters: { match: (frame: Frame) => boolean, done: (frame: Frame) => void }[] = []
  createInterface({ input: child.stdout }).on('line', (line) => {
    const frame = JSON.parse(line) as Frame
    seen.push(frame)
    for (const waiter of [...waiters]) {
      if (!waiter.match(frame)) continue
      waiters.splice(waiters.indexOf(waiter), 1)
      waiter.done(frame)
    }
  })
  return {
    child,
    send: frame => { child.stdin.write(`${JSON.stringify(frame)}\n`) },
    next: match => {
      const found = seen.find(match)
      if (found !== undefined) return Promise.resolve(found)
      return new Promise(done => { waiters.push({ match, done }) })
    },
  }
}

let running: ChildProcessWithoutNullStreams | undefined

afterEach(() => {
  running?.kill()
  running = undefined
})

describe('the Codex stand-in', () => {
  it('opens a thread, asks to run a command, and reports the decision and its environment\'s names', async () => {
    const standIn = startStandIn({ PATH: process.env.PATH ?? '', SHAKE_STAND_IN_PROBE: 'value' })
    running = standIn.child
    const request = async (id: number, method: string, params: Frame): Promise<Frame> => {
      standIn.send({ id, method, params })
      return standIn.next(frame => frame.id === id && frame.method === undefined)
    }
    expect(await request(1, 'initialize', { clientInfo: { name: 'delorun', title: 'Delorun', version: '0.1.0' } })).toMatchObject({ result: { userAgent: expect.any(String) as string } })
    expect(await request(2, 'account/read', { refreshToken: false })).toMatchObject({ result: { account: { type: 'chatgpt' }, requiresOpenaiAuth: true } })
    expect(await request(3, 'model/list', {})).toMatchObject({ result: { data: [{ id: 'gpt-stand-in', isDefault: true }] } })
    const opened = await request(4, 'thread/start', { cwd: '/work/task', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'read-only', ephemeral: false })
    expect(opened).toMatchObject({ result: { thread: { id: 'thread-stand-in' }, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: { type: 'readOnly' } } })
    expect(await request(5, 'turn/start', { threadId: 'thread-stand-in', input: [{ type: 'text', text: 'go', text_elements: [] }] })).toMatchObject({ result: { turn: { id: 'turn-1', status: 'inProgress' } } })

    const approval = await standIn.next(frame => frame.method === 'item/commandExecution/requestApproval')
    expect(approval.params).toMatchObject({ threadId: 'thread-stand-in', turnId: 'turn-1', cwd: '/work/task' })
    standIn.send({ id: approval.id, result: { decision: 'accept' } })

    const message = await standIn.next(frame => frame.method === 'item/completed' && (frame.params as { item: { type: string } }).item.type === 'agentMessage')
    const text = (message.params as { item: { text: string } }).item.text
    expect(text).toMatch(/^codex stand-in report: decision=accept environment=\S*\bSHAKE_STAND_IN_PROBE\b/u)
    expect(text).not.toContain('value')
    expect(await standIn.next(frame => frame.method === 'turn/completed')).toMatchObject({ params: { turn: { id: 'turn-1', status: 'completed' } } })
    expect(await request(6, 'thread/unknown', {})).toMatchObject({ error: { code: -32601 } })
  })

  it('fails to start in a folder that holds its marker: its words on standard error, a fixed exit code, no answer', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'codex-stand-in-'))
    try {
      writeFileSync(join(folder, '.codex-stand-in-fails-to-start'), '')
      const standIn = startStandIn({ PATH: process.env.PATH ?? '' })
      running = standIn.child
      let stderr = ''
      standIn.child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
      const exited = new Promise(done => standIn.child.once('exit', done))
      standIn.send({ id: 1, method: 'initialize', params: {} })
      await standIn.next(frame => frame.id === 1)
      standIn.send({ id: 2, method: 'thread/start', params: { cwd: folder } })
      expect(await exited).toBe(3)
      expect(stderr).toBe('codex stand-in: refusing to start here\n')
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('runs only as the app-server', async () => {
    const child = spawn(process.execPath, [CODEX_STAND_IN, 'exec'], { stdio: ['pipe', 'pipe', 'pipe'] })
    running = child
    expect(await new Promise(done => child.once('exit', done))).toBe(2)
  })
})

describe('the Codex pack with the stand-in', () => {
  it('bundles Codex\'s package at the tested version and takes the pack\'s other dependencies as peers', () => {
    const manifest = standInManifest({
      name: '@deepseek-ai/dsh-subagent-codex',
      dependencies: { '@deepseek-ai/dsh-brand': '0.2.2-rc.3', [CODEX_PACKAGE]: '0.153.4' },
      peerDependencies: { '@deepseek-ai/cordis': '4.1.0', '@deepseek-ai/dsh-llm': 'workspace:*' },
    })
    expect(manifest).toEqual({
      name: '@deepseek-ai/dsh-subagent-codex',
      dependencies: { [CODEX_PACKAGE]: STAND_IN_CODEX_VERSION },
      peerDependencies: { '@deepseek-ai/cordis': '4.1.0', '@deepseek-ai/dsh-llm': '*', '@deepseek-ai/dsh-brand': '0.2.2-rc.3' },
      bundleDependencies: [CODEX_PACKAGE],
    })
  })
})
