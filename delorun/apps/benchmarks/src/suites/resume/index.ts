/**
 * The real-Host proof of a restart with `resumeChats` (L385, #271): restart Delorun while chats are in the middle of
 * their turns, and check that each turn continues once on the next Host, or is closed where it must not continue.
 * Each repetition copies an installed home, starts it with `delorun start` against the loopback model stub (the turn
 * suite's), opens the scenario's chats through the studio's Web API and its forwarded-event stream, and sends each one
 * message. Once every chat is at its moment it asks the studio for a restart (`POST /delorun/changes/restart` with
 * `{ resumeChats: true }`). It then signs in to the new Host, answers the continued approval as the person would after
 * holding it unanswered, and reads what happened from the stub (every model request, by chat), the home log and each
 * chat's stored log.
 *
 * Each `bash` call appends a line to its chat's `effects-<key>.log` before it does anything else, so a call that ran
 * twice shows as a second line for the same step. A repetition fails when a check does: a tool that ran twice, an
 * approval that did not wait for the answer, or a chat continued where it should not be; the timings are its items.
 *
 * @module @delorun/benchmarks/suites/resume
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { copyHome, delorunRequest, killLeftovers, PROFILE, signInLink, startForLink, stopHome, type InstalledHome } from '@delorun/shake/fixtures/home'
import { run } from '@delorun/shake/harness/processes'
import type { BenchRoot } from '@delorun/shake/harness/roots'
import { startModelStub, type ModelStub, type ScriptedReply } from '@delorun/shake/standins/model'
import { openStudio, sessionIdOf, within } from '@delorun/shake/studio-client'
import { installedChannel, templateHome } from '../../fixtures/releases.ts'
import { Samples, type ScenarioResult, type SuiteResult } from '../../harness/result.ts'
import type { Suite, SuiteContext } from '../../harness/suite.ts'

/** The chats' folder, under the root's home. */
const PROJECT = 'project'

/** The suite's items. */
export const RESUME_ITEMS: Readonly<Record<string, string>> = {
  'preflight': 'The restart\'s check of the profile its successor boots: a dry-run composition, before anything pauses (home log)',
  'recheck': 'The same check once the wait has ended, before anything is recorded or stopped (home log)',
  'refusal': 'Protected row: from asking for the restart to its 409 answer, the preflight\'s refusal included',
  'drain': 'From the restart beginning to wait to the old Host suspending the chats at safe points (home log)',
  'successor-resume': 'From the suspension to the new Host continuing the first chat (home log)',
  'takeover': 'From asking for the restart to the old Host logging that the successor took over: the span new turns are refused',
  'turn-end': 'From asking for the restart to the last chat\'s last model reply ending (an approval chat includes the 3 s hold)',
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

/** The start ids of the home-log lines that contain a part of a message, in order. */
function logStartIds(root: BenchRoot, part: string): string[] {
  const path = join(root.delorunHome, 'logs', `home-${PROFILE}`, 'home.log')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(line => line.includes(part)).map(line => String((JSON.parse(line) as { startId?: unknown }).startId))
}

/**
 * Append one event to a chat's stored log, as another writer would: a copy of its latest title with the next seq,
 * in its own checksummed Zstandard frame when the log is compressed.
 * @param delorunHome - the home's `.delorun`.
 * @param sessionId - the chat.
 * @returns the appended event's seq.
 */
export function appendToStoredLog(delorunHome: string, sessionId: string): number {
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (path.includes(sessionId) && /\.jsonl(\.zstd?)?$/u.test(name)) found.push(path)
    }
  }
  walk(delorunHome)
  const path = found.sort().at(-1)
  if (path === undefined) throw new Error(`no stored log for ${sessionId}`)
  const plain = path.endsWith('.jsonl')
  const bytes = readFileSync(path)
  const lines = (plain ? bytes.toString('utf8') : zstdDecompressSync(bytes).toString('utf8')).split('\n').filter(line => line.trim() !== '')
  const events = lines.map(line => JSON.parse(line) as Record<string, unknown>)
  const last = events.at(-1)
  const title = events.findLast(event => event.type === 'session/title')
  if (last === undefined || typeof last.seq !== 'number' || title === undefined) throw new Error(`the stored log of ${sessionId} has no title to copy`)
  const event: Record<string, unknown> = { ...title, seq: last.seq + 1 }
  for (const key of ['ts', 'at', 'time', 'timestamp']) {
    if (typeof last[key] === 'string') event[key] = new Date().toISOString()
    if (typeof last[key] === 'number') event[key] = Date.now()
  }
  const line = Buffer.from(`${JSON.stringify(event)}\n`)
  appendFileSync(path, plain ? line : zstdCompressSync(line, { params: { [constants.ZSTD_c_checksumFlag]: 1 } }))
  return last.seq + 1
}

/** The home log's lines. */
function readHomeLog(root: BenchRoot): string[] {
  const path = join(root.delorunHome, 'logs', `home-${PROFILE}`, 'home.log')
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []
}

/** The restart's profile checks in the home log, in order: when each ran (`begin` or `switch`), its outcome and time. */
function preflightsOf(root: BenchRoot): Array<{ readonly at: string, readonly outcome: string, readonly ms: number }> {
  const part = 'restart: checked the profile its successor boots '
  return readHomeLog(root).filter(each => each.includes(part)).flatMap((line) => {
    // The logger appends a record's data to its message as JSON.
    const msg = String((JSON.parse(line) as { msg?: unknown }).msg)
    const data = JSON.parse(msg.slice(msg.indexOf(part) + part.length)) as { at?: unknown, outcome?: unknown, ms?: unknown } | undefined
    return typeof data?.at === 'string' && typeof data.outcome === 'string' && typeof data.ms === 'number' ? [{ at: data.at, outcome: data.outcome, ms: data.ms }] : []
  })
}

/** How many home-log lines contain a part of a message. */
function logCount(root: BenchRoot, part: string): number {
  const path = join(root.delorunHome, 'logs', `home-${PROFILE}`, 'home.log')
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(line => line.includes(part)).length : 0
}

/** One chat of a scenario: its script, and the moment of its turn at which the restart may be asked. */
interface ChatPlan {
  /** The chat's key: its prompt starts with `Chat <key>:`, and its side effects go to `effects-<key>.log`. */
  readonly key: string
  readonly replies: readonly ScriptedReply[]
  /**
   * `tool`: 0.5 s after its first call was sent (the call runs 3 s). `approval`: once its first call waits at the tool
   * pipeline's ask, before dispatch. `in-body`: once its first call's body asks the person while it runs; the person
   * answers on the old Host 3 s after the restart was asked.
   */
  readonly arm: 'tool' | 'approval' | 'in-body'
  /**
   * The whole texts its replies stream, when the scenario checks the continued turn as the chat shows it: one turn, one
   * `resume` request header at step 2 or later, and each text written once ({@link continuedTurn}).
   */
  readonly texts?: readonly string[]
}

interface Scenario {
  readonly id: string
  readonly description: string
  readonly chats: readonly ChatPlan[]
  /**
   * `failed-successor`: the profile gains a row whose plugin is not installed before the restart. Composing the profile
   * loads no plugin, so the preflight passes; the successor fails H4 and this process's Host boots again.
   * `protected-row`: the profile disables a row the start requires before the restart, so the preflight refuses it and
   * nothing pauses. `log-moved`: one event is appended to the chat's stored log while the successor boots, after the
   * suspension, so the log no longer ends where the turn was suspended.
   */
  readonly fault?: 'failed-successor' | 'protected-row' | 'log-moved'
}

/** The row the `failed-successor` fault inserts: its plugin is installed nowhere, so it does not load. */
const UNLOADABLE_ROW = { id: 'proof-not-installed', name: '@delorun-proof/not-installed' }

/** The row the `protected-row` fault disables: one the start requires, so a start would refuse the profile (#368). */
const PROTECTED_ROW = 'delorun-multiview'

/**
 * One `bash` call that appends its step to the chat's effects file, then sleeps; `escalate` asks the person first, and
 * `lead` is text the reply streams before the call.
 */
function bash(key: string, step: number, sleepS: number, escalate = false, lead?: readonly string[]): ScriptedReply {
  const command = `echo step-${String(step)} >> effects-${key}.log${sleepS > 0 ? `; sleep ${String(sleepS)}` : ''}`
  const input = {
    command,
    description: `record step ${String(step)}`,
    ...escalate ? { sandbox_permissions: 'danger-full-access', justification: 'the restart proof needs a call that waits for the person' } : {},
  }
  return { kind: 'tool', id: `toolu_${key}_${String(step)}`, name: 'bash', input: JSON.stringify(input), ...lead === undefined ? {} : { text: lead } }
}

const ANSWER: ScriptedReply = { kind: 'text', chunks: ['Both ', 'steps ', 'are ', 'done.'] }

/** Mid-tool: step 1's call writes its line, then runs 3 s; the restart is asked 0.5 s after the call was sent. */
const TOOL_CHAT: ChatPlan = { key: 'tool', replies: [bash('tool', 1, 3), bash('tool', 2, 0), ANSWER], arm: 'tool' }

/**
 * Mid-tool after text (#282): step 1 streams a line, then its call runs 3 s, and the restart is asked 0.5 s after the
 * call was sent. The continued turn is checked as the chat shows it: one turn, its `resume` header in step 2, and the
 * line and the answer each written once.
 */
const TEXT_CHAT: ChatPlan = {
  key: 'text',
  replies: [bash('text', 1, 3, false, ['Recording ', 'step one.']), bash('text', 2, 0), ANSWER],
  arm: 'tool',
  texts: ['Recording step one.', 'Both steps are done.'],
}

/** One `schedule_create` call, which the schedule consent asks the person about in the pipeline, before dispatch. */
function schedule(key: string, step: number): ScriptedReply {
  const input = { title: `Proof ${key}`, prompt: 'ping', rrule: 'DTSTART:20990115T090000Z\nRRULE:FREQ=DAILY;COUNT=1', target: 'this_session' }
  return { kind: 'tool', id: `toolu_${key}_${String(step)}`, name: 'schedule_create', input: JSON.stringify(input) }
}

/**
 * At an approval: step 1's call waits at the pipeline's ask and is never answered on the old Host. The suspension
 * settles it as not run; the continued turn's next request gets the same call again, which asks again on the new Host.
 */
const APPROVAL_CHAT: ChatPlan = { key: 'approval', replies: [schedule('approval', 1), schedule('approval', 2), ANSWER], arm: 'approval' }

/**
 * An ask from inside a running tool: step 1's `bash` asks to escalate while its body runs. That is not a safe point, so
 * the restart waits; the person allows it on the old Host, the call runs there, and the turn pauses at step 2.
 */
const IN_BODY_CHAT: ChatPlan = { key: 'in-body', replies: [bash('in-body', 1, 0, true), bash('in-body', 2, 0), ANSWER], arm: 'in-body' }

/** The suite's scenarios; every restart is asked with `resumeChats`. */
export const RESUME_SCENARIOS: readonly Scenario[] = [
  { id: 'tool', description: 'one chat mid-tool: a 3 s `bash` call, 0.5 s in', chats: [TOOL_CHAT] },
  { id: 'approval', description: 'one chat whose `schedule_create` call waits at the tool pipeline\'s ask for the person\'s approval', chats: [APPROVAL_CHAT] },
  { id: 'both', description: 'both chats in one restart: one waits for approval, the other is 0.5 s into its 3 s call', chats: [APPROVAL_CHAT, TOOL_CHAT] },
  { id: 'failed-successor', description: 'one chat mid-tool; the successor fails its health check (a row whose plugin does not load), so this process\'s Host boots again and continues the chat', chats: [TOOL_CHAT], fault: 'failed-successor' },
  { id: 'protected-row', description: 'one chat mid-tool; the profile disables a protected row, so the restart is refused before anything pauses and the chat finishes on the same Host', chats: [TOOL_CHAT], fault: 'protected-row' },
  { id: 'log-moved', description: 'one chat mid-tool; an event lands in its stored log after the suspension, so the new Host closes the turn as interrupted', chats: [TOOL_CHAT], fault: 'log-moved' },
  { id: 'in-body', description: 'one chat whose running `bash` body asks the person: the restart waits until the person answers', chats: [IN_BODY_CHAT] },
  { id: 'continued-text', description: 'one chat mid-tool after streaming a line: the new Host continues one turn, its resume header in step 2, with no text written twice', chats: [TEXT_CHAT] },
]

/** A stored event as {@link continuedTurn} reads it. */
interface StoredEvent {
  readonly type: string
  readonly data: Readonly<Record<string, unknown>>
}

/**
 * What a continued chat's stored log says about its turn as the chat shows it: the turns started, the step of each
 * `resume` request header (the step whose `step/start` came last before it; #282's line marks a turn continued only at
 * a step after the first), and how many assistant messages hold each text.
 * @param events - the chat's stored events, in order.
 * @param texts - the texts to count.
 * @returns the facts.
 */
export function continuedTurn(events: readonly StoredEvent[], texts: readonly string[]): { readonly turnStarts: number, readonly resumeSteps: readonly number[], readonly textCounts: readonly number[] } {
  let step = 0
  const resumeSteps: number[] = []
  const written: string[] = []
  for (const event of events) {
    if (event.type === 'step/start' && typeof event.data.step === 'number') step = event.data.step
    if (event.type === 'request/header' && event.data.reason === 'resume') resumeSteps.push(step)
    if (event.type === 'assistant/message') written.push(assistantText(event.data))
  }
  return {
    turnStarts: events.filter(event => event.type === 'turn/start').length,
    resumeSteps,
    textCounts: texts.map(text => written.filter(message => message.includes(text)).length),
  }
}

/**
 * @param data - an `assistant/message` event's data.
 * @returns the text parts of its message, joined.
 */
function assistantText(data: Readonly<Record<string, unknown>>): string {
  const content = (data.message as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) return ''
  return content.map((part: unknown) => {
    const { type, text } = (typeof part === 'object' && part !== null ? part : {}) as { type?: unknown, text?: unknown }
    return type === 'text' && typeof text === 'string' ? text : ''
  }).join('')
}

/** How long the new Host's approval is left unanswered, to show the continued call waits for the person. */
const HOLD_MS = 3000

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

/** Poll until a condition holds. */
async function until(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${String(timeoutMs / 1000)} seconds`)
    await sleep(10)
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
    await sleep(200)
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

/** How many times a text occurs in the files under a folder whose names contain a part (the schedule's store). */
function countInFiles(dir: string, text: string, namePart: string): number {
  let count = 0
  const walk = (folder: string): void => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name)
      const stat = statSync(path)
      if (stat.isDirectory()) walk(path)
      else if (name.includes(namePart) && stat.size < 10_000_000) count += readFileSync(path, 'utf8').split(text).length - 1
    }
  }
  walk(dir)
  return count
}

/** The lines of a chat's effects file. */
function effectsOf(home: InstalledHome, key: string): string[] {
  const path = join(home.root.home, PROJECT, `effects-${key}.log`)
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(line => line !== '') : []
}

/** What the new Host's approval looked like while it was held unanswered. */
interface Held {
  /** Protected row: how long the 409 took from the ask, and its body. */
  refusedAfterMs?: number
  refusal?: unknown
  /** Log-moved: the seq appended to the stored log, and when. */
  appendedSeq?: number
  appendedAt?: number
  /** In-body: whether the old Host had suspended anything 3 s after the restart was asked, before the answer. */
  suspendedBeforeAnswer?: boolean
  inBodyEffectsBeforeAnswer?: readonly string[]
  inBodyAnsweredAt?: number
  requestsWhileHeld?: number
  effectsWhileHeld?: readonly string[]
  askedOnNewHost?: number
  askedAt?: number
  answeredAt?: number
}

/** After an accepted restart: wait for its outcome, open the Host that runs then, and see each chat to its end. */
async function afterRestart(home: InstalledHome, scenario: Scenario, sessions: ReadonlyMap<string, string>, held: Held, requestsOf: (key: string) => ModelStub['exchanges']): Promise<void> {
  const settled = scenario.fault === 'failed-successor' ? 'restart: kept the running Host' : 'restart: the successor took over'
  await until(() => logTime(home.root, settled) !== undefined, 120_000, `"${settled}"`)
  const opened = await linkAfterRestart(home, 120_000)
  const after = await openStudio(opened.link)
  try {
    const approvals = await after.approvals()
    for (const sessionId of sessions.values()) await after.follow(sessionId)
    if (scenario.chats.some(chat => chat.arm === 'approval')) {
      await until(() => approvals.asked.length > 0, 120_000, 'the new Host\'s approval')
      const pending = approvals.asked[0]!
      held.askedAt = pending.at
      await sleep(HOLD_MS)
      // Unanswered for HOLD_MS: the call has not run and the turn has asked the model nothing more.
      held.requestsWhileHeld = requestsOf('approval').length
      held.effectsWhileHeld = storedEvents(home.root, sessions.get('approval')!).filter(event => event.type === 'tool/result' && event.data.error === undefined).map(() => 'ran')
      held.askedOnNewHost = approvals.asked.length
      held.answeredAt = Date.now()
      await approvals.answer(pending.eventId, 'allowed-once')
    }
    if (scenario.fault === 'log-moved') {
      // The turn is closed as interrupted on resume, so the chat asks the model nothing more.
      await until(() => scenario.chats.every(chat => storedEvents(home.root, sessions.get(chat.key)!).some(event => event.type === 'turn/end')), 120_000, 'the interrupted turn\'s end')
    } else {
      await until(() => scenario.chats.every((chat) => {
        const requests = requestsOf(chat.key)
        return requests.length >= chat.replies.length && requests.at(-1)?.endedAt !== undefined
      }), 120_000, 'every chat\'s last reply')
    }
    // Let the turns' ends reach the store.
    await sleep(1000)
  } finally {
    after.close()
  }
}

/** One repetition: the chats, the restart while each is at its moment, and what the new Host did. */
async function repetition(context: SuiteContext, home: InstalledHome, stub: ModelStub, scenario: Scenario): Promise<Record<string, number>> {
  const { link } = await startForLink(home, { DEEPSEEK_BASE_URL: stub.baseURL })
  const client = await openStudio(link)
  const requestsOf = (key: string): typeof stub.exchanges => stub.exchanges.filter(exchange => exchange.turn && exchange.key === key)
  const sessions = new Map<string, string>()
  const held: Held = {}
  let askedAt: number
  try {
    const approvals = await client.approvals()
    for (const chat of scenario.chats) {
      const sessionId = sessionIdOf(await client.call('session/create', { cwd: join(home.root.home, PROJECT) }))
      sessions.set(chat.key, sessionId)
      await client.follow(sessionId)
      stub.scriptFor(chat.key, chat.replies)
      const asked = approvals.asked.length
      await client.prompt(sessionId, `Chat ${chat.key}: record two steps, then say you are done.`)
      if (chat.arm !== 'tool') {
        await until(() => approvals.asked.length > asked, 60_000, `chat ${chat.key}'s approval`)
      } else {
        await until(() => requestsOf(chat.key)[0]?.endedAt !== undefined, 60_000, `chat ${chat.key}'s first call`)
        await sleep(500)
      }
    }
    const profilePatch = join(home.root.delorunHome, 'profiles', PROFILE, 'cordis.patch.yml')
    if (scenario.fault === 'failed-successor') appendFileSync(profilePatch, `- insert:\n    - id: ${UNLOADABLE_ROW.id}\n      name: '${UNLOADABLE_ROW.name}'\n`)
    if (scenario.fault === 'protected-row') appendFileSync(profilePatch, `- id: ${PROTECTED_ROW}\n  disabled: true\n`)
    askedAt = Date.now()
    const answer = await client.post('/delorun/changes/restart', { resumeChats: true })
    if (scenario.fault === 'protected-row') {
      held.refusedAfterMs = Date.now() - askedAt
      held.refusal = answer.body
      if (answer.status !== 409) throw new Error(`the restart was not refused: HTTP ${String(answer.status)} ${JSON.stringify(answer.body)}`)
      // Nothing paused: the chat goes on on this Host, and the next restart may follow once the person fixed the profile.
      await until(() => requestsOf(TOOL_CHAT.key).length >= TOOL_CHAT.replies.length && requestsOf(TOOL_CHAT.key).at(-1)?.endedAt !== undefined, 120_000, 'the chat\'s last reply on the same Host')
      await sleep(1000)
    } else if (answer.status !== 200) {
      throw new Error(`the restart was refused: HTTP ${String(answer.status)} ${JSON.stringify(answer.body)}`)
    }
    if (scenario.chats.some(chat => chat.arm === 'in-body')) {
      // The body's ask is no safe point: 3 s on, nothing is suspended and the call has not run. The person answers here.
      await sleep(HOLD_MS)
      held.suspendedBeforeAnswer = logTime(home.root, 'restart: suspended running chats') !== undefined
      held.inBodyEffectsBeforeAnswer = effectsOf(home, 'in-body')
      held.inBodyAnsweredAt = Date.now()
      const pending = approvals.asked.at(-1)!
      await approvals.answer(pending.eventId, 'allowed-once')
      await until(() => logTime(home.root, 'restart: suspended running chats') !== undefined, 60_000, 'the suspension after the answer')
    }
    if (scenario.fault === 'log-moved') {
      // The old Host has stopped and the successor is checking its health: nothing writes the log until it resumes.
      await until(() => logTime(home.root, 'the Host booted on the new runtime; checking its health') !== undefined, 120_000, 'the successor\'s boot')
      held.appendedSeq = appendToStoredLog(home.root.delorunHome, sessions.get(scenario.chats[0]!.key)!)
      held.appendedAt = Date.now()
    }
  } finally {
    client.close()
  }
  const before = Object.fromEntries(scenario.chats.map(chat => [chat.key, requestsOf(chat.key).filter(exchange => exchange.arrivedAt <= askedAt).length]))
  if (scenario.fault !== 'protected-row') await afterRestart(home, scenario, sessions, held, requestsOf)
  await stopHome(home)
  const since = (at: number | undefined): number | undefined => at === undefined ? undefined : at - askedAt
  const began = logTime(home.root, 'restart: waiting for running chats')
  const suspendedAt = logTime(home.root, 'restart: suspended running chats')
  const continuedAt = logTime(home.root, 'turn suspender: continued chat')
  const chats = scenario.chats.map((chat) => {
    const events = storedEvents(home.root, sessions.get(chat.key)!)
    const effectsPath = join(home.root.home, PROJECT, `effects-${chat.key}.log`)
    return {
      chat: chat.key,
      turnRequests: requestsOf(chat.key).length,
      requestsBeforeRestart: before[chat.key],
      effects: effectsOf(home, chat.key),
      effectsWrittenAt: existsSync(effectsPath) ? statSync(effectsPath).mtimeMs : undefined,
      turnStarts: events.filter(event => event.type === 'turn/start').length,
      turnEnds: events.filter(event => event.type === 'turn/end').map(event => (event.data.reason as { kind?: string } | undefined)?.kind),
      stepStarts: events.filter(event => event.type === 'step/start').length,
      toolErrors: events.filter(event => event.type === 'tool/result' && event.data.error !== undefined).map(event => (event.data.error as { code?: string }).code),
      approvalsAsked: events.filter(event => event.type === 'approval/asked').length,
      approvalOutcomes: events.filter(event => event.type === 'approval/decided').map(event => event.data.outcome),
      abortedBeforeDispatch: events.some(event => event.type === 'tool/result' && JSON.stringify(event.data).includes('ABORTED_BEFORE_DISPATCH')),
      toolRuns: events.filter(event => event.type === 'tool/result' && event.data.error === undefined && (event.data.message as { isError?: boolean } | undefined)?.isError !== true).length,
      scheduledTasks: countInFiles(home.root.path, `Proof ${chat.key}`, 'schedule'),
      lastRequestAt: requestsOf(chat.key).at(-1)?.arrivedAt,
      thirdRequestAt: requestsOf(chat.key)[2]?.arrivedAt,
      continued: chat.texts === undefined ? undefined : continuedTurn(events, chat.texts),
    }
  })
  const lastEnd = Math.max(...scenario.chats.map(chat => requestsOf(chat.key).at(-1)?.endedAt ?? Number.NaN))
  const detail = {
    scenario: scenario.id,
    unscripted: stub.unscripted,
    suspendedLines: logCount(home.root, 'turn suspender: suspended'),
    continuedLines: logCount(home.root, 'turn suspender: continued chat'),
    chats,
    held,
    drainMs: began === undefined || suspendedAt === undefined ? undefined : suspendedAt - began,
    successorResumeMs: suspendedAt === undefined || continuedAt === undefined ? undefined : continuedAt - suspendedAt,
    takeoverMs: since(logTime(home.root, 'restart: the successor took over')),
    // A log-moved chat asks the model nothing after the restart, so it has no turn end to time.
    turnEndMs: scenario.fault === 'log-moved' ? undefined : since(lastEnd),
    /** P2-4: the new Host's own "took over" line, which follows its health verdict, against its first continued chat. */
    successorTookOverAt: logTime(home.root, 'took over from the previous start'),
    continuedAt,
    tookOverLines: logCount(home.root, 'restart: the successor took over'),
    keptLines: logCount(home.root, 'restart: kept the running Host'),
    healthFailedAt: logTime(home.root, 'restart: the successor failed its health check'),
    healthFailure: readHomeLog(home.root).find(line => line.includes('restart: the successor failed its health check')),
    suspendedBy: logStartIds(home.root, 'turn suspender: suspended'),
    continuedBy: logStartIds(home.root, 'turn suspender: continued chat'),
    successorIds: logStartIds(home.root, 'the Host booted on the new runtime; checking its health'),
    notContinuedLines: logCount(home.root, 'did not continue'),
    preflights: preflightsOf(home.root),
    startedSuccessors: logCount(home.root, 'restart: waiting for running chats'),
  }
  context.log(`resume/${scenario.id}: ${JSON.stringify(detail)}`)
  const problems: string[] = []
  if (stub.unscripted > 0) problems.push('an unscripted model request')
  if (detail.suspendedLines !== (scenario.fault === 'protected-row' ? 0 : 1)) problems.push(`${String(detail.suspendedLines)} suspension line(s) on the old Host`)
  // A refused restart checks once; an accepted one checks again once its wait has ended, and passes both times.
  const checks = scenario.fault === 'protected-row' ? 'begin:refused' : 'begin:passes,switch:passes'
  if (detail.preflights.map(check => `${check.at}:${check.outcome}`).join(',') !== checks) problems.push(`the profile checks were ${JSON.stringify(detail.preflights)}, not ${checks}`)
  if (scenario.fault === 'protected-row') {
    // Refused before the wait began: nothing paused, no successor, and the answer names the row the start would refuse.
    const refusal = held.refusal as { code?: string, message?: string } | undefined
    if (refusal?.code !== 'RESTART_PROFILE_REFUSED' || refusal.message?.includes(`${PROTECTED_ROW} is disabled`) !== true) problems.push(`the refusal was ${JSON.stringify(refusal)}`)
    if (detail.startedSuccessors !== 0 || detail.successorIds.length !== 0 || detail.continuedLines !== 0 || detail.keptLines !== 0) problems.push('the refused restart began')
  }
  if (scenario.fault === undefined) {
    if (detail.continuedLines !== scenario.chats.length) problems.push(`${String(detail.continuedLines)} chat(s) continued on the new Host`)
    if (detail.successorTookOverAt === undefined || continuedAt === undefined || continuedAt < detail.successorTookOverAt) problems.push('a chat continued before the successor took over')
  }
  if (scenario.fault === 'failed-successor') {
    // The successor failed H3 and continued nothing; this process's Host booted again and continued the chat.
    if (detail.tookOverLines !== 0 || detail.keptLines !== 1 || detail.healthFailure?.includes('H4-unnamed-rows-load') !== true) problems.push('the successor did not fail H4 and leave this Host running')
    if (detail.continuedLines !== scenario.chats.length) problems.push(`${String(detail.continuedLines)} chat(s) continued`)
    if (!/^[0-9a-f]{32}$/u.test(detail.suspendedBy[0] ?? '')) problems.push(`the suspension line names no start id: ${JSON.stringify(detail.suspendedBy)}`)
    if (detail.continuedBy.some(id => id !== detail.suspendedBy[0]) || detail.continuedBy.some(id => detail.successorIds.includes(id))) problems.push(`the chats were continued by ${detail.continuedBy.join(', ')}, not by the process that suspended them`)
    if (detail.healthFailedAt === undefined || continuedAt === undefined || continuedAt < detail.healthFailedAt) problems.push('a chat continued before the successor failed')
  }
  if (scenario.fault === 'log-moved') {
    // The log moved past its mark: the new Host closed the turn as interrupted and ran nothing more.
    if (detail.tookOverLines !== 1 || detail.continuedLines !== 0 || detail.notContinuedLines < 1) problems.push(`${String(detail.continuedLines)} chat(s) continued, ${String(detail.notContinuedLines)} "did not continue" line(s)`)
    if (held.appendedSeq === undefined || continuedAt !== undefined) problems.push('the log was not moved before the resume')
  }
  for (const [index, chat] of chats.entries()) {
    const plan = scenario.chats[index]!
    if (scenario.fault === 'log-moved') {
      if (chat.turnStarts !== 1 || chat.turnEnds.join(',') !== 'interrupted') problems.push(`chat ${chat.chat}: turn ends ${JSON.stringify(chat.turnEnds)}`)
      if (chat.effects.join(',') !== 'step-1' || chat.turnRequests !== 1) problems.push(`chat ${chat.chat}: effects ${chat.effects.join(',')}, ${String(chat.turnRequests)} model request(s)`)
      continue
    }
    if (new Set(chat.effects).size !== chat.effects.length) problems.push(`chat ${chat.chat}: a tool ran twice`)
    if (chat.turnStarts !== 1 || chat.turnEnds.length !== 1 || chat.turnEnds[0] !== 'completed') problems.push(`chat ${chat.chat}: not one completed turn`)
    if (chat.turnRequests !== plan.replies.length) problems.push(`chat ${chat.chat}: ${String(chat.turnRequests)} model requests`)
    if (plan.arm === 'tool' && chat.effects.join(',') !== 'step-1,step-2') problems.push(`chat ${chat.chat}: effects ${chat.effects.join(',')}`)
    if (chat.continued !== undefined) {
      // As the chat shows it: one turn, marked continued at a later step, and nothing the model wrote shown twice.
      const [resumed, ...more] = chat.continued.resumeSteps
      if (chat.continued.turnStarts !== 1) problems.push(`chat ${chat.chat}: ${String(chat.continued.turnStarts)} turn starts`)
      if (resumed === undefined || resumed < 2 || more.length > 0) problems.push(`chat ${chat.chat}: resume header(s) at step(s) ${JSON.stringify(chat.continued.resumeSteps)}`)
      if (chat.continued.textCounts.some(count => count !== 1)) problems.push(`chat ${chat.chat}: assistant texts written ${JSON.stringify(chat.continued.textCounts)} time(s)`)
    }
    if (plan.arm === 'approval') {
      // Step 1's call was never answered, so it never ran; step 2's ran once, after the person allowed it.
      if (!chat.abortedBeforeDispatch) problems.push(`chat ${chat.chat}: step 1's call was not settled before dispatch: ${JSON.stringify(chat.toolErrors)}`)
      if (chat.toolRuns !== 1 || chat.scheduledTasks !== 1) problems.push(`chat ${chat.chat}: ${String(chat.toolRuns)} successful call(s), ${String(chat.scheduledTasks)} stored task(s)`)
      if (chat.approvalOutcomes.at(-1) !== 'allowed-once' || chat.approvalOutcomes.includes('unavailable')) problems.push(`chat ${chat.chat}: approvals ${JSON.stringify(chat.approvalOutcomes)}`)
      if (held.requestsWhileHeld !== 2 || held.effectsWhileHeld?.length !== 0) problems.push(`chat ${chat.chat}: the call did not wait for the person`)
      if (chat.thirdRequestAt === undefined || held.answeredAt === undefined || chat.thirdRequestAt < held.answeredAt) problems.push(`chat ${chat.chat}: the turn went on before the answer`)
    }
    if (plan.arm === 'in-body') {
      // The restart waited for the person: the call ran once, on the old Host, after the answer; step 2 ran on the new one.
      if (chat.effects.join(',') !== 'step-1,step-2') problems.push(`chat ${chat.chat}: effects ${chat.effects.join(',')}`)
      if (held.suspendedBeforeAnswer !== false || held.inBodyEffectsBeforeAnswer?.length !== 0) problems.push(`chat ${chat.chat}: the restart did not wait for the person`)
      if (chat.approvalOutcomes.join(',') !== 'allowed-once') problems.push(`chat ${chat.chat}: approvals ${JSON.stringify(chat.approvalOutcomes)}`)
    }
  }
  if (problems.length > 0) throw new Error(`${problems.join('; ')}: ${JSON.stringify(detail)}`)
  const items: Record<string, number | undefined> = {
    'preflight': detail.preflights.find(check => check.at === 'begin')?.ms,
    'recheck': detail.preflights.find(check => check.at === 'switch')?.ms,
    'refusal': held.refusedAfterMs,
    'drain': detail.drainMs,
    'successor-resume': detail.successorResumeMs,
    'takeover': detail.takeoverMs,
    'turn-end': detail.turnEndMs,
  }
  return Object.fromEntries(Object.entries(items).filter((entry): entry is [string, number] => entry[1] !== undefined))
}

/** The template home: the installed home with the chats' folder. */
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
  title: 'A restart with resumeChats: chats paused at safe points and continued on the next Host',
  items: RESUME_ITEMS,
  scenarios: RESUME_SCENARIOS.map(({ id, description }) => ({ id, description })),
  async run(context: SuiteContext, selected: readonly string[]): Promise<SuiteResult> {
    const scenarios: ScenarioResult[] = []
    for (const scenario of RESUME_SCENARIOS.filter(candidate => selected.includes(candidate.id))) scenarios.push(await runScenario(context, scenario))
    return { suite: 'resume', scenarios, skipped: [{ item: 'a helper agent', reason: 'covered by the in-process specs' }] }
  },
}
