/**
 * Prototype (proto/resume, stage 1 package `resume`): restart Delorun in the middle of a chat's turn and see whether the
 * turn continues on the new Host. Each repetition copies an installed home, starts it with `delorun start` against the
 * loopback model stub (the turn suite's), opens a chat through the studio's Web API and sends one message whose turn
 * runs two `bash` calls and then answers. At the scenario's moment it asks the studio for a restart
 * (`POST /delorun/changes/restart`), with `resumeChats` or, for `wait`, as today. It then signs in to the new Host and
 * reads what happened from the stub (every model request, in order) and from the chat's stored log.
 *
 * Each `bash` call appends a line to `effects.log` in the chat's folder before it does anything else, so a call that
 * ran twice shows as a second line for the same step.
 *
 * @module @delorun/benchmarks/suites/resume
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { copyHome, delorunRequest, killLeftovers, PROFILE, stopHome, type InstalledHome } from '../../fixtures/home.ts'
import { installedChannel, templateHome } from '../../fixtures/releases.ts'
import { run } from '../../harness/processes.ts'
import { Samples, type ScenarioResult, type SuiteResult } from '../../harness/result.ts'
import type { BenchRoot } from '../../harness/roots.ts'
import type { Suite, SuiteContext } from '../../harness/suite.ts'
import { signInLink, startForLink } from '../start/index.ts'
import { startModelStub, type ModelStub, type ScriptedReply } from '../turn/model-stub.ts'
import { openStudio, sessionIdOf, within } from '../turn/studio-client.ts'

/** The chat's folder, under the root's home. */
const PROJECT = 'project'

/** The suite's items. */
export const RESUME_ITEMS: Readonly<Record<string, string>> = {
  'pause': 'From asking for the restart to the turn\'s next model request: the pause the turn takes (`resumeChats` only)',
  'drain': 'From the restart beginning to wait to the old Host suspending the chat at a safe point (home log)',
  'successor-resume': 'From the suspension to the new Host continuing the chat (home log)',
  'takeover': 'From asking for the restart to the old Host logging that the successor took over: the span new turns are refused',
  'turn-end': 'From asking for the restart to the turn\'s last model reply ending, on whichever Host ran it',
}

/** One home-log line's time, by a part of its message. */
function logTime(root: BenchRoot, part: string): number | undefined {
  const path = join(root.delorunHome, 'logs', `home-${PROFILE}`, 'home.log')
  if (!existsSync(path)) return undefined
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.includes(part)) continue
    const parsed = JSON.parse(line) as { ts?: string }
    if (parsed.ts !== undefined) return Date.parse(parsed.ts)
  }
  return undefined
}

interface Scenario {
  readonly id: string
  readonly description: string
  /** The turn's replies. */
  readonly replies: readonly ScriptedReply[]
  /** Which turn request arms the restart (1-based), and whether to wait for its reply to end first. */
  readonly after: { readonly request: number, readonly ended: boolean, readonly ms: number }
  /** Whether the restart pauses and resumes chats; `wait` restarts as today. */
  readonly resumeChats: boolean
}

/** One `bash` call that appends its step to `effects.log`, then sleeps. */
function bash(id: string, step: number, sleepS: number, extra: Partial<ScriptedReply> = {}): ScriptedReply {
  const command = `echo step-${String(step)} >> effects.log${sleepS > 0 ? `; sleep ${String(sleepS)}` : ''}`
  return { kind: 'tool', id, name: 'bash', input: JSON.stringify({ command, description: `record step ${String(step)}` }), ...extra } as ScriptedReply
}

const ANSWER: ScriptedReply = { kind: 'text', chunks: ['Both ', 'steps ', 'are ', 'done.'] }

/** The suite's scenarios. */
export const RESUME_SCENARIOS: readonly Scenario[] = [
  {
    id: 'model',
    description: 'waiting on the model: the second reply starts 3 s after its request; the restart is asked 0.5 s in',
    replies: [bash('toolu_m1', 1, 0), bash('toolu_m2', 2, 0, { delayMs: 3000 }), ANSWER],
    after: { request: 2, ended: false, ms: 500 },
    resumeChats: true,
  },
  {
    id: 'stream',
    description: 'mid-stream: the second reply streams 30 text deltas 100 ms apart before its call; the restart is asked 0.5 s in',
    replies: [bash('toolu_s1', 1, 0), bash('toolu_s2', 2, 0, { preamble: Array.from({ length: 30 }, (_, index) => `w${String(index)} `), gapMs: 100 } as Partial<ScriptedReply>), ANSWER],
    after: { request: 2, ended: false, ms: 500 },
    resumeChats: true,
  },
  {
    id: 'tool',
    description: 'mid-tool: the first call runs 3 s after its side effect; the restart is asked 0.5 s after the call was sent',
    replies: [bash('toolu_t1', 1, 3), bash('toolu_t2', 2, 0), ANSWER],
    after: { request: 1, ended: true, ms: 500 },
    resumeChats: true,
  },
  {
    id: 'wait',
    description: 'today\'s restart at the same moment as `tool`: it waits for the turn to end',
    replies: [bash('toolu_w1', 1, 3), bash('toolu_w2', 2, 0), ANSWER],
    after: { request: 1, ended: true, ms: 500 },
    resumeChats: false,
  },
]

/** Poll until a condition holds. */
async function until(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${String(timeoutMs / 1000)} seconds`)
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
}

/** Ask the running Host for a sign-in link, retrying while it restarts. */
async function linkAfterRestart(home: InstalledHome, timeoutMs: number): Promise<{ readonly link: string, readonly at: number }> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const opened = await run(delorunRequest(home, ['open', '--print'], 60_000))
    const link = signInLink(opened.lines.filter(line => line.stream === 'stdout').map(line => line.text))
    if (opened.code === 0 && link !== undefined) return { link, at: Date.now() }
    if (Date.now() > deadline) throw new Error(`no sign-in link after the restart:\n${opened.lines.map(line => line.text).join('\n')}`)
    await new Promise((resolve) => { setTimeout(resolve, 200) })
  }
}

/** Read every stored event of one chat from the home's session store (raw or Zstandard JSONL). */
function storedEvents(root: BenchRoot, sessionId: string): Array<{ type: string, data: Record<string, unknown> }> {
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      const stat = statSync(path)
      if (stat.isDirectory()) walk(path)
      else if (path.includes(sessionId) && /\.jsonl(\.zstd?)?$/u.test(name)) found.push(path)
    }
  }
  walk(root.delorunHome)
  const events: Array<{ type: string, data: Record<string, unknown> }> = []
  for (const path of found) {
    const bytes = readFileSync(path)
    const text = path.endsWith('.jsonl') ? bytes.toString('utf8') : zstdDecompressSync(bytes).toString('utf8')
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      const parsed = JSON.parse(line) as { type?: string, data?: Record<string, unknown> }
      if (typeof parsed.type === 'string') events.push({ type: parsed.type, data: parsed.data ?? {} })
    }
  }
  return events
}

/** One repetition: the turn, the restart in its middle, and what the new Host did. */
async function repetition(context: SuiteContext, home: InstalledHome, stub: ModelStub, scenario: Scenario): Promise<Record<string, number>> {
  const { link } = await startForLink(home, { DEEPSEEK_BASE_URL: stub.baseURL })
  const client = await openStudio(link)
  const turnRequests = (): typeof stub.exchanges => stub.exchanges.filter(exchange => exchange.turn)
  let sessionId: string
  let askedAt: number
  try {
    sessionId = sessionIdOf(await client.call('session/create', { cwd: join(home.root.home, PROJECT) }))
    await client.follow(sessionId)
    stub.script(scenario.replies)
    await client.prompt(sessionId, 'Record two steps, then say you are done.')
    await until(() => {
      const armed = turnRequests()[scenario.after.request - 1]
      return armed !== undefined && (!scenario.after.ended || armed.endedAt !== undefined)
    }, 60_000, `turn request ${String(scenario.after.request)}`)
    await new Promise((resolve) => { setTimeout(resolve, scenario.after.ms) })
    askedAt = Date.now()
    const answer = await client.post('/delorun/changes/restart', scenario.resumeChats ? { resumeChats: true } : {})
    if (answer.status !== 200) throw new Error(`the restart was refused: HTTP ${String(answer.status)} ${JSON.stringify(answer.body)}`)
  } finally {
    client.close()
  }
  const before = turnRequests().filter(exchange => exchange.arrivedAt <= askedAt).length
  await until(() => logTime(home.root, 'restart: the successor took over') !== undefined, 120_000, 'the successor\'s takeover')
  const opened = await linkAfterRestart(home, 120_000)
  const after = await openStudio(opened.link)
  try {
    await after.follow(sessionId)
    await until(() => turnRequests().length >= scenario.replies.length && turnRequests().at(-1)?.endedAt !== undefined, 120_000, 'the turn\'s last reply')
    // Let the turn's end reach the store.
    await new Promise((resolve) => { setTimeout(resolve, 1000) })
  } finally {
    after.close()
  }
  await stopHome(home)
  const events = storedEvents(home.root, sessionId)
  const effectsPath = join(home.root.home, PROJECT, 'effects.log')
  const effects = existsSync(effectsPath) ? readFileSync(effectsPath, 'utf8').split('\n').filter(line => line !== '') : []
  const requests = turnRequests()
  const firstAfter = requests[before]
  const since = (at: number | undefined): number | undefined => at === undefined ? undefined : at - askedAt
  const began = logTime(home.root, 'restart: waiting for running chats')
  const suspendedAt = logTime(home.root, 'restart: suspended running chats')
  const continuedAt = logTime(home.root, 'turn suspender: continued chat')
  const detail = {
    scenario: scenario.id,
    turnRequests: requests.length,
    unscripted: stub.unscripted,
    requestsBeforeRestart: before,
    effects,
    turnStarts: events.filter(event => event.type === 'turn/start').length,
    turnEnds: events.filter(event => event.type === 'turn/end').map(event => (event.data.reason as { kind?: string } | undefined)?.kind),
    stepStarts: events.filter(event => event.type === 'step/start').length,
    toolErrors: events.filter(event => event.type === 'tool/result' && event.data.error !== undefined).map(event => (event.data.error as { code?: string }).code),
    suspendedAt: suspendedAt === undefined ? undefined : 'old Host',
    continuedAt: continuedAt === undefined ? undefined : 'new Host',
    pauseMs: since(firstAfter?.arrivedAt),
    drainMs: began === undefined || suspendedAt === undefined ? undefined : suspendedAt - began,
    successorResumeMs: suspendedAt === undefined || continuedAt === undefined ? undefined : continuedAt - suspendedAt,
    takeoverMs: since(logTime(home.root, 'restart: the successor took over')),
    turnEndMs: since(requests.at(-1)?.endedAt),
    signInAfterMs: since(opened.at),
  }
  context.log(`resume/${scenario.id}: ${JSON.stringify(detail)}`)
  const repeated = new Set(effects).size !== effects.length
  const completed = detail.turnEnds.length === 1 && detail.turnEnds[0] === 'completed' && detail.turnStarts === 1
  if (repeated) throw new Error(`a tool ran twice: ${effects.join(', ')}`)
  if (!completed || stub.unscripted > 0 || requests.length !== scenario.replies.length) {
    throw new Error(`the turn did not continue as one: ${JSON.stringify(detail)}`)
  }
  const items: Record<string, number | undefined> = {
    'pause': scenario.resumeChats ? detail.pauseMs : undefined,
    'drain': detail.drainMs,
    'successor-resume': detail.successorResumeMs,
    'takeover': detail.takeoverMs,
    'turn-end': detail.turnEndMs,
  }
  if (scenario.resumeChats && (detail.suspendedAt === undefined || detail.continuedAt === undefined)) {
    throw new Error(`the chat was not suspended and continued: ${JSON.stringify(detail)}`)
  }
  return Object.fromEntries(Object.entries(items).filter((entry): entry is [string, number] => entry[1] !== undefined))
}

/** The template home: the installed home with the chat's folder. */
function template(context: SuiteContext): Promise<BenchRoot> {
  return templateHome(context, `chats-${String(context.options.chatsSmall)}-resume`, context.options.chatsSmall, (root) => {
    mkdirSync(join(root.home, PROJECT), { recursive: true })
  })
}

async function runScenario(context: SuiteContext, scenario: Scenario): Promise<ScenarioResult> {
  const fixtures = await context.fixtures()
  const base = await template(context)
  fixtures.channel.serve(await installedChannel(fixtures))
  const samples = new Samples()
  const failures: string[] = []
  let completed = 0
  for (let index = 0; index < context.options.repeat; index++) {
    context.log(`resume/${scenario.id}: repetition ${String(index + 1)} of ${String(context.options.repeat)}`)
    const root = context.newRoot()
    const home: InstalledHome = { root, launcher: fixtures.channel.launcher }
    const stub = await startModelStub()
    try {
      copyHome(base, root)
      for (const [item, value] of Object.entries(await within(repetition(context, home, stub, scenario), 600_000, 'the repetition'))) samples.add(item, value)
      completed++
    } catch (error) {
      failures.push(context.scrubber.scrub(error instanceof Error ? error.message : String(error)))
    } finally {
      await stopHome(home).catch(() => killLeftovers(root))
      await stub.close()
      root.dispose()
    }
  }
  return { scenario: scenario.id, description: scenario.description, parameters: { model: 'loopback stub', tool: 'bash' }, completed, phases: samples.results(Object.keys(RESUME_ITEMS)), failures }
}

/** The suite. */
export const resumeSuite: Suite = {
  id: 'resume',
  title: 'Prototype: a restart in the middle of a turn, and the turn continuing on the new Host',
  items: RESUME_ITEMS,
  scenarios: RESUME_SCENARIOS.map(({ id, description }) => ({ id, description })),
  async run(context: SuiteContext, selected: readonly string[]): Promise<SuiteResult> {
    const scenarios: ScenarioResult[] = []
    for (const scenario of RESUME_SCENARIOS.filter(candidate => selected.includes(candidate.id))) scenarios.push(await runScenario(context, scenario))
    return { suite: 'resume', scenarios, skipped: [{ item: 'an approval wait and a helper agent', reason: 'answering an approval needs the studio\'s remote-event channel; both are covered by the in-process prototype' }] }
  },
}
