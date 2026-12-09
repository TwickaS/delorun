import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { CARD_ROUTES, type CardTransport, deviceCards, elevationCards, mcpCards, pollCards, watchCards } from '../src/person/cards.ts'
import { APPROVAL_ALLOWED, APPROVAL_REJECTED, askOfWaterfall, type EventsResult, outcomeOf, parseEventsFrame, pumpEvents } from '../src/person/events.ts'
import { createPerson, type Person, PromptCountError } from '../src/person/person.ts'
import { findSeams, SEAM_RULES, SEAMS, unreadSeams } from '../src/person/seams.ts'
import { logBaseline, loggedApprovals, newestLog, sessionLogs, uncountedApprovals } from '../src/person/sessions.ts'
import { keysOf, pendingQuestion, runOnTerminal, TERMINAL_SIZE } from '../src/person/terminal.ts'

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const FIXTURE = fileURLToPath(new URL('fixtures/ask-on-terminal.ts', import.meta.url))

const temporary: string[] = []
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

function folder(): string {
  const path = mkdtempSync(join(tmpdir(), 'shake-person-'))
  temporary.push(path)
  return path
}

/** The approval waterfall a tool's ask arrives as. */
function approvalFrame(eventId: string, toolName: string, reason: string): unknown {
  return { type: 'waterfall', event: 'approval/request', eventId, agentId: 'a1', request: { toolName, reason } }
}

/**
 * Run a scenario's `$events` stream through the person and check its count, as the runner does.
 * @returns the answers sent, or the error the scenario fails with.
 */
async function scenario(person: Person, prompts: number, frames: readonly unknown[]): Promise<{ readonly sent: EventsResult[]; readonly error: unknown }> {
  const sent: EventsResult[] = []
  async function* stream(): AsyncGenerator<unknown> {
    yield { type: 'ready', clientId: 'c1', host: { home: '/h' } }
    yield* frames
  }
  await pumpEvents(stream(), async result => { sent.push(result) }, person)
  try {
    person.finish(prompts)
    return { sent, error: undefined }
  } catch (error) {
    return { sent, error }
  }
}

describe('the person', () => {
  it('answers an expected ask as declared and counts it', () => {
    const person = createPerson()
    person.expect('approval', /^bash: /u).allow()
    person.expect('terminal', 'Apply c1? [y/N]').deny()
    expect(person.ask({ kind: 'approval', text: 'bash: run make' })).toEqual({ kind: 'allow' })
    expect(person.ask({ kind: 'terminal', text: 'Apply c1? [y/N]' })).toEqual({ kind: 'deny' })
    expect(() => { person.finish(2) }).not.toThrow()
    expect(person.asks).toHaveLength(2)
  })

  it('fails at once on an unexpected ask, with its kind and text, and denies it', () => {
    const person = createPerson()
    person.expect('approval', /bash/u).allow()
    expect(person.ask({ kind: 'question', text: 'Which colour?' })).toEqual({ kind: 'deny' })
    expect(person.signal.aborted).toBe(true)
    expect(person.signal.reason).toBeInstanceOf(PromptCountError)
    expect(String(person.signal.reason)).toContain('an unexpected prompt: question "Which colour?"')
    // An ask of the right kind but other text is as unexpected.
    const other = createPerson()
    other.expect('approval', /bash/u).allow()
    other.ask({ kind: 'approval', text: 'pwsh: Get-Item' })
    expect(String(other.signal.reason)).toContain('approval "pwsh: Get-Item"')
    expect(() => { other.finish(1) }).toThrow('an unexpected prompt')
  })

  it('fails when the count is one more or one fewer than the scenario declares', () => {
    const more = createPerson()
    more.expect('approval', /bash/u).allow().times(2)
    more.ask({ kind: 'approval', text: 'bash: a' })
    more.ask({ kind: 'approval', text: 'bash: b' })
    expect(() => { more.finish(1) }).toThrow('the scenario declares 1 prompt(s) and met 2')
    const fewer = createPerson()
    expect(() => { fewer.finish(1) }).toThrow('the scenario declares 1 prompt(s) and met 0')
  })

  it('fails on an expectation left unmet, one with no answer, and one answered twice', () => {
    const unmet = createPerson()
    unmet.expect('device', /phone/u).answer('12345678')
    expect(() => { unmet.finish(0) }).toThrow('expected device /phone/u 1 time(s), met 0')
    const unanswered = createPerson()
    unanswered.expect('approval', /bash/u)
    unanswered.ask({ kind: 'approval', text: 'bash: a' })
    expect(String(unanswered.signal.reason)).toContain('has no answer')
    expect(() => createPerson().expect('approval', /x/u).allow().deny()).toThrow('already has its answer')
    expect(() => createPerson().expect('approval', /x/u).times(0)).toThrow('at least once')
  })

  it('matches with a global pattern every time, not every other time', () => {
    const person = createPerson()
    person.expect('approval', /bash/gu).allow().times(2)
    person.ask({ kind: 'approval', text: 'bash: a' })
    person.ask({ kind: 'approval', text: 'bash: b' })
    expect(person.signal.aborted).toBe(false)
    person.finish(2)
  })

  it('takes cross-check findings into its end', () => {
    expect(() => { createPerson().finish(0, ['an approval nobody saw']) }).toThrow('an approval nobody saw')
  })

  it('confirms a studio action only on yes', () => {
    const person = createPerson()
    person.expect('confirmation', /Apply c1/u).allow()
    person.expect('confirmation', /Apply c2/u).deny()
    expect(person.confirm('Apply c1 despite its risks?')).toBe(true)
    expect(person.confirm('Apply c2 despite its risks?')).toBe(false)
    person.finish(2)
  })
})

describe('the events channel', () => {
  it('reads the stream\'s four frames and refuses anything else', () => {
    expect(parseEventsFrame({ type: 'ready', clientId: 'c1', host: { home: '/h' } })).toEqual({ type: 'ready', clientId: 'c1' })
    expect(parseEventsFrame({ type: 'emit', event: 'x', args: [] })).toEqual({ type: 'emit', event: 'x' })
    expect(parseEventsFrame({ type: 'cancel', eventId: 'e1' })).toEqual({ type: 'cancel', eventId: 'e1' })
    expect(parseEventsFrame(approvalFrame('e1', 'bash', 'r'))).toMatchObject({ type: 'waterfall', event: 'approval/request', eventId: 'e1' })
    expect(() => parseEventsFrame({ type: 'waterfall', event: 'x' })).toThrow('not one of its frames')
    expect(() => parseEventsFrame(null)).toThrow('not one of its frames')
  })

  it('shows an approval by its tool and the reason the studio shows, and a question by its text', () => {
    expect(askOfWaterfall('approval/request', { toolName: 'bash', reason: 'raw', displayReason: 'shown' })).toEqual({ kind: 'approval', text: 'bash: shown', tool: 'bash' })
    expect(askOfWaterfall('approval/request', { toolName: 'bash', reason: 'raw' })).toEqual({ kind: 'approval', text: 'bash: raw', tool: 'bash' })
    expect(askOfWaterfall('user-questions/request', { questions: [{ id: 'q1', question: 'Which colour?' }, { id: 'q2', question: 'How many?' }] })).toEqual({ kind: 'question', text: 'Which colour?\nHow many?' })
    expect(askOfWaterfall('other/request', {})).toBeUndefined()
  })

  it('sends the approval service\'s answers, a question\'s answers as given, and a refusal otherwise', () => {
    expect(outcomeOf('approval/request', { kind: 'allow' })).toEqual({ kind: 'result', value: APPROVAL_ALLOWED })
    expect(outcomeOf('approval/request', { kind: 'deny' })).toEqual({ kind: 'result', value: APPROVAL_REJECTED })
    const answers = { answers: [{ id: 'q1', selected: ['Blue'] }] }
    expect(outcomeOf('user-questions/request', { kind: 'answer', value: answers })).toEqual({ kind: 'result', value: answers })
    expect(outcomeOf('user-questions/request', { kind: 'deny' })).toMatchObject({ kind: 'rejected' })
    expect(outcomeOf('user-questions/request', { kind: 'allow' })).toMatchObject({ kind: 'rejected', error: { message: expect.stringContaining('answer()') } })
  })

  it('answers each waterfall under the stream\'s client id and the event\'s id', async () => {
    const person = createPerson()
    person.expect('approval', /^bash: /u).allow()
    person.expect('approval', /^pwsh: /u).deny()
    const { sent, error } = await scenario(person, 2, [{ type: 'emit', event: 'commands/change', args: [] }, approvalFrame('e1', 'bash', 'make'), approvalFrame('e2', 'pwsh', 'Get-Item')])
    expect(error).toBeUndefined()
    expect(sent).toEqual([
      { clientId: 'c1', eventId: 'e1', outcome: { kind: 'result', value: APPROVAL_ALLOWED } },
      { clientId: 'c1', eventId: 'e2', outcome: { kind: 'result', value: APPROVAL_REJECTED } },
    ])
  })

  it('fails a scenario that expects no prompt when a plugin adds one approval, and one that expects one when it is gone', async () => {
    const added = await scenario(createPerson(), 0, [approvalFrame('e1', 'test-only-plugin', 'one more approval')])
    expect(added.error).toBeInstanceOf(PromptCountError)
    expect(String(added.error)).toContain('an unexpected prompt: approval "test-only-plugin: one more approval"')
    expect(added.sent[0]?.outcome).toEqual({ kind: 'result', value: APPROVAL_REJECTED })
    const expecting = createPerson()
    expecting.expect('approval', /^test-only-plugin: /u).allow()
    const removed = await scenario(expecting, 1, [])
    expect(String(removed.error)).toContain('the scenario declares 1 prompt(s) and met 0')
  })

  it('fails on a waterfall the counter does not read, and refuses it', async () => {
    const person = createPerson()
    const { sent, error } = await scenario(person, 0, [{ type: 'waterfall', event: 'other/request', eventId: 'e1', agentId: 'a1', request: {} }])
    expect(String(error)).toContain('a waterfall the counter does not read: other/request')
    expect(sent[0]?.outcome).toMatchObject({ kind: 'rejected' })
  })

  it('fails the person when the stream ends before the person closes it', async () => {
    async function* stream(): AsyncGenerator<unknown> {
      yield { type: 'ready', clientId: 'c1' }
    }
    const dropped = createPerson()
    await pumpEvents(stream(), async () => {}, dropped, () => false)
    expect(String(dropped.signal.reason)).toContain('the $events stream ended while the scenario ran')
    const closed = createPerson()
    await pumpEvents(stream(), async () => {}, closed, () => true)
    expect(closed.signal.aborted).toBe(false)
  })

  it('refuses a stream that does not open with ready, and fails the person when an answer is refused', async () => {
    async function* stream(): AsyncGenerator<unknown> {
      yield approvalFrame('e1', 'bash', 'r')
    }
    await expect(pumpEvents(stream(), async () => {}, createPerson())).rejects.toThrow('opened with waterfall, not ready')
    const person = createPerson()
    person.expect('approval', /bash/u).allow()
    async function* ready(): AsyncGenerator<unknown> {
      yield { type: 'ready', clientId: 'c1' }
      yield approvalFrame('e1', 'bash', 'r')
    }
    await pumpEvents(ready(), () => Promise.reject(new Error('HTTP 403')), person)
    expect(String(person.signal.reason)).toContain('answering approval/request failed: HTTP 403')
  })
})

describe('the session-log cross-check', () => {
  function log(home: string, project: string, session: string, name: string, records: readonly unknown[], zstd = false): void {
    const directory = join(home, 'sessions', project, session)
    mkdirSync(directory, { recursive: true })
    const lines = records.map(record => `${JSON.stringify(record)}\n`)
    // A Zstandard log is concatenated frames, one per write.
    writeFileSync(join(directory, name), zstd ? Buffer.concat(lines.map(line => zstdCompressSync(Buffer.from(line)))) : lines.join(''))
  }
  const asked = (seq: number, toolName: string, reason?: string): unknown => ({ type: 'approval/asked', seq, time: 0, data: { id: `r${String(seq)}`, toolName, ...reason === undefined ? {} : { reason } } })

  it('reads approval/asked from plain and Zstandard logs, and skips a torn last line', () => {
    const home = folder()
    log(home, '--p--', 's1', 'session.jsonl', [{ type: 'user/message', seq: 1, time: 0, data: {} }, asked(2, 'bash', 'make')])
    log(home, '_no-cwd', 's2', 'session.jsonl.zstd', [asked(1, 'pwsh'), asked(2, 'bash', 'again')], true)
    const plain = join(home, 'sessions', '--p--', 's1', 'session.jsonl')
    writeFileSync(plain, `${readFileSync(plain, 'utf8')}{"type":"appr`)
    expect(loggedApprovals(plain)).toEqual([{ log: plain, time: 0, toolName: 'bash', reason: 'make' }])
    expect(loggedApprovals(join(home, 'sessions', '_no-cwd', 's2', 'session.jsonl.zstd')).map(record => record.toolName)).toEqual(['pwsh', 'bash'])
  })

  it('reads the newest format version of each session, as an installed Delorun writes it', () => {
    expect(newestLog(['session.jsonl', 'session.v4.jsonl.zstd', 'session.v3.jsonl.zstd', 'notes.txt'])).toBe('session.v4.jsonl.zstd')
    expect(newestLog(['session.v10.jsonl', 'session.v9.jsonl'])).toBe('session.v10.jsonl')
    expect(newestLog(['session.jsonl'])).toBe('session.jsonl')
    expect(newestLog(['session.v0.jsonl', 'session.jsonl.tmp', 'notes.txt'])).toBeUndefined()
    const home = folder()
    // A migrated session keeps its older log; its approval is counted once, from the newest.
    log(home, '--p--', 's1', 'session.v3.jsonl.zstd', [asked(1, 'bash', 'make')], true)
    log(home, '--p--', 's1', 'session.v4.jsonl.zstd', [asked(1, 'bash', 'make')], true)
    expect(sessionLogs(home)).toEqual([join(home, 'sessions', '--p--', 's1', 'session.v4.jsonl.zstd')])
    expect(uncountedApprovals(home, [{ kind: 'approval', tool: 'bash', text: 'bash: make' }])).toEqual([])
  })

  it('names each approval in the logs the person did not count, pairing them by tool', () => {
    const home = folder()
    log(home, '--p--', 's1', 'session.jsonl', [asked(1, 'bash', 'make'), asked(2, 'bash', 'test'), asked(3, 'external-agent', 'run')])
    expect(uncountedApprovals(home, [{ kind: 'approval', text: 'bash: shown make', tool: 'bash' }, { kind: 'approval', text: 'bash: shown test', tool: 'bash' }, { kind: 'approval', text: 'external-agent: run', tool: 'external-agent' }])).toEqual([])
    const left = uncountedApprovals(home, [{ kind: 'approval', text: 'bash: shown make', tool: 'bash' }, { kind: 'terminal', text: 'bash: no' }])
    expect(left).toHaveLength(2)
    expect(left[0]).toContain('approval "bash: test"')
    expect(left[1]).toContain('approval "external-agent: run"')
    expect(left[1]).toContain('which the person never saw')
    expect(uncountedApprovals(folder(), [])).toEqual([])
  })

  it('pairs a tool whose name holds a colon, and leaves out the records from before the scenario, by time', () => {
    const home = folder()
    const at = (record: unknown, time: number): unknown => ({ ...record as object, time })
    log(home, '--p--', 's1', 'session.jsonl', [at(asked(1, 'mcp:files', 'read'), 100)])
    const baseline = logBaseline(150)
    expect(uncountedApprovals(home, [], baseline)).toEqual([])
    // The log is compressed under a new name during the scenario: its old record is still the home's.
    rmSync(join(home, 'sessions', '--p--', 's1', 'session.jsonl'))
    log(home, '--p--', 's1', 'session.jsonl.zstd', [at(asked(1, 'mcp:files', 'read'), 100), at(asked(2, 'mcp:files', 'write'), 200)], true)
    expect(uncountedApprovals(home, [{ kind: 'approval', text: 'mcp:files: write', tool: 'mcp:files' }], baseline)).toEqual([])
    expect(uncountedApprovals(home, [], baseline)).toEqual([expect.stringContaining('approval "mcp:files: write"')])
  })

  it('counts a record without a time as the scenario\'s, so it cannot slip under the baseline', () => {
    const home = folder()
    log(home, '--p--', 's1', 'session.jsonl', [{ type: 'approval/asked', seq: 1, data: { id: 'r1', toolName: 'bash', reason: 'make' } }])
    expect(uncountedApprovals(home, [], logBaseline(150))).toEqual([expect.stringContaining('approval "bash: make"')])
  })

  it('names a counted approval no log records, so logs read from the wrong place fail the check', () => {
    const left = uncountedApprovals(folder(), [{ kind: 'approval', text: 'bash: make', tool: 'bash' }, { kind: 'approval', text: 'bash: test', tool: 'bash' }])
    expect(left).toEqual([expect.stringContaining('2 approval(s) of bash the person answered that no session log under')])
  })
})

describe('the terminal channel', () => {
  it('reads a question at the end of the output, and none once it is answered', () => {
    expect(pendingQuestion('Change c1 is ready.\n\u001b[1mApply c1? [y/N] \u001b[0m')).toBe('Apply c1? [y/N]')
    expect(pendingQuestion('To import it anyway, type the key fingerprint shown above: ')).toBe('To import it anyway, type the key fingerprint shown above:')
    expect(pendingQuestion('Applying c1...\n')).toBeUndefined()
    expect(pendingQuestion('note: see the log\n')).toBeUndefined()
    expect(pendingQuestion('│\n◆  Apply the update to Delorun 1.1?\n│  ● Yes / ○ No\n└\n')).toBe('Apply the update to Delorun 1.1?')
    expect(pendingQuestion('◆  Apply the update?\n│  ● Yes / ○ No\n\r◇  Apply the update?\n│  Yes\n')).toBeUndefined()
    expect(pendingQuestion('◇  Done\n▲  Type the 8-digit code\n│  must be 8 digits\n')).toBe('Type the 8-digit code')
  })

  it('types y, n or the answer, and Enter', () => {
    expect(keysOf({ kind: 'allow' })).toBe('y\r')
    expect(keysOf({ kind: 'deny' })).toBe('n\r')
    expect(keysOf({ kind: 'answer', value: 12345678 })).toBe('12345678\r')
  })

  it('runs a command on a terminal and answers each question it asks', async () => {
    const person = createPerson()
    person.expect('terminal', 'Apply c7? [y/N]').allow()
    person.expect('terminal', /^Type the code/u).answer('ABCD-1234')
    const run = await runOnTerminal(person, [process.execPath, FIXTURE, 'c7'], { timeoutMs: 20_000 })
    expect(run.output).toContain('applied with ABCD-1234')
    expect(run.code).toBe(0)
    person.finish(2)
  })

  it('asks a clack prompt again when it refuses the value, and not on a redraw of the same words', async () => {
    const person = createPerson()
    person.expect('terminal', 'Type the 8-digit code').answer('1234')
    person.expect('terminal', 'Type the 8-digit code').answer('12345678')
    const run = await runOnTerminal(person, [process.execPath, FIXTURE, 'clack'], { timeoutMs: 20_000 })
    expect(run.output).toContain('took 12345678')
    expect(run.code).toBe(0)
    person.finish(2)
  })

  it('gives the terminal a person\'s size, so a clack prompt keeps its text on its mark\'s line', async () => {
    const run = await runOnTerminal(createPerson(), [process.execPath, FIXTURE, 'size'], { timeoutMs: 20_000 })
    expect(run.output).toContain(`size ${String(TERMINAL_SIZE.columns)}x${String(TERMINAL_SIZE.rows)}`)
    expect(run.code).toBe(0)
  })

  it('fails on a question the scenario did not expect, and answers it no', async () => {
    const person = createPerson()
    const run = await runOnTerminal(person, [process.execPath, FIXTURE, 'c8'], { timeoutMs: 20_000 })
    expect(run.code).toBe(1)
    expect(String(person.signal.reason)).toContain('an unexpected prompt: terminal "Apply c8? [y/N]"')
  })
})

describe('the card channel', () => {
  const devices = { pending: [{ requestId: 'd1', label: 'Phone', platform: 'ios', address: '192.0.2.10', createdAt: 1, expiresAt: 2 }] }
  const servers = { servers: [{ serverName: 'files', reviewId: 'v1', command: '/usr/bin/mcp-files', state: 'waiting' }, { serverName: 'old', reviewId: 'v0', command: '/usr/bin/mcp-old', state: 'declined' }], accepted: [] }
  const elevations = { pending: [{ requestId: 'e1', deviceId: 'dev-1', listener: 'l1', sessionId: 's', requestedAt: 1, expiresAt: 2 }], running: [] }
  const routes = (route: string): unknown => route === CARD_ROUTES.devicesPending ? devices : route === CARD_ROUTES.elevationPending ? elevations : servers

  it('reads the device and MCP cards, and the call each decision makes', () => {
    const [device] = deviceCards(devices)
    expect(device?.ask).toEqual({ kind: 'device', text: 'Phone (ios) from 192.0.2.10' })
    expect(device?.answer({ kind: 'answer', value: '12345678' })).toEqual({ route: CARD_ROUTES.devicesApprove, body: { requestId: 'd1', typedCode: '12345678' } })
    expect(device?.answer({ kind: 'allow' })).toEqual({ route: CARD_ROUTES.devicesCancel, body: { requestId: 'd1' } })
    const [server] = mcpCards(servers)
    expect(server?.ask).toEqual({ kind: 'mcp-consent', text: 'files: /usr/bin/mcp-files' })
    expect(server?.answer({ kind: 'allow' })).toEqual({ route: CARD_ROUTES.mcpAccept, body: { serverName: 'files', reviewId: 'v1', confirmed: true } })
    expect(server?.answer({ kind: 'deny' })).toEqual({ route: CARD_ROUTES.mcpDecline, body: { serverName: 'files', reviewId: 'v1' } })
    expect(mcpCards(servers).map(card => card.id), 'a declined review waits on no one').toEqual(['mcp:v1'])
    const [elevation] = elevationCards(elevations)
    expect(elevation?.ask).toEqual({ kind: 'device', text: 'unlock for device dev-1' })
    expect(elevation?.answer({ kind: 'answer', value: '87654321' })).toEqual({ route: CARD_ROUTES.elevationApprove, body: { requestId: 'e1', typedCode: '87654321' } })
    expect(elevation?.answer({ kind: 'deny' })).toEqual({ route: CARD_ROUTES.elevationRevoke, body: { id: 'e1' } })
    expect(deviceCards({})).toEqual([])
    expect(mcpCards({ servers: [{ serverName: 'x' }] })).toEqual([])
  })

  it('fails the scenario when a card that takes a code is given allow(), and declines it', async () => {
    const posted: string[] = []
    const person = createPerson()
    person.expect('device', /^Phone/u).allow()
    person.expect('device', /^unlock/u).answer('87654321')
    person.expect('mcp-consent', /^files: /u).allow()
    await pollCards({ get: async route => routes(route), post: async route => { posted.push(route) } }, person, new Set())
    expect(String(person.signal.reason)).toContain('a device is approved with the code it shows')
    expect(posted).toEqual([CARD_ROUTES.devicesCancel, CARD_ROUTES.elevationApprove, CARD_ROUTES.mcpAccept])
  })

  it('reads the cards once more when stopped, so a card that came after the last read is asked', async () => {
    let reads = 0
    const person = createPerson()
    person.expect('mcp-consent', /^files: /u).allow()
    const stop = watchCards({ get: async route => {
      if (route === CARD_ROUTES.mcpPending) reads += 1
      return route === CARD_ROUTES.mcpPending && reads > 1 ? servers : {}
    }, post: async () => {} }, person, 60_000)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(person.asks).toHaveLength(0)
    await stop()
    expect(person.asks).toHaveLength(1)
    person.finish(1)
  })

  it('asks each card once however often it is read', async () => {
    const posted: { route: string; body: unknown }[] = []
    const transport: CardTransport = {
      get: async route => routes(route),
      post: async (route, body) => { posted.push({ route, body }) },
    }
    const person = createPerson()
    person.expect('device', /^Phone/u).answer('12345678')
    person.expect('device', /^unlock/u).deny()
    person.expect('mcp-consent', /^files: /u).deny()
    const asked = new Set<string>()
    await pollCards(transport, person, asked)
    await pollCards(transport, person, asked)
    expect(posted.map(call => call.route)).toEqual([CARD_ROUTES.devicesApprove, CARD_ROUTES.elevationRevoke, CARD_ROUTES.mcpDecline])
    person.finish(3)
  })

  it('waits for a promised code, as a scenario learns it from the device\'s request, and types it', async () => {
    const posted: { route: string; body: unknown }[] = []
    const transport: CardTransport = {
      get: async route => route === CARD_ROUTES.devicesPending ? routes(route) : {},
      post: async (route, body) => { posted.push({ route, body }) },
    }
    const person = createPerson()
    let give: (code: string) => void = () => {}
    person.expect('device', /^Phone/u).answer(new Promise<string>((resolve) => { give = resolve }))
    const polled = pollCards(transport, person, new Set())
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(posted).toEqual([])
    give('24681357')
    await polled
    expect(posted).toEqual([{ route: CARD_ROUTES.devicesApprove, body: expect.objectContaining({ typedCode: '24681357' }) }])
    person.finish(1)
  })
})

describe('the seams', () => {
  it('lists every seam the rules find in the tree, and nothing they no longer find', () => {
    const { unread, stale } = unreadSeams(findSeams(ROOT))
    expect(unread, 'a new way to ask the person: give the counter a channel for it and list it in SEAMS').toEqual([])
    expect(stale, 'SEAMS lists a file the rules no longer find: remove it').toEqual([])
  })

  it('fails on a seam the table does not list, and the issue\'s seams are found', () => {
    const root = folder()
    mkdirSync(join(root, 'delorun/packages/plugin-new/src'), { recursive: true })
    writeFileSync(join(root, 'delorun/packages/plugin-new/src/index.ts'), "await ctx.approval.request({ agent, toolName: 'new' })\n")
    mkdirSync(join(root, 'delorun/packages/plugin-new/tests'), { recursive: true })
    writeFileSync(join(root, 'delorun/packages/plugin-new/tests/index.spec.ts'), "await ctx.approval.request({ agent, toolName: 'new' })\n")
    expect(unreadSeams(findSeams(root, SEAM_RULES)).unread).toEqual(['delorun/packages/plugin-new/src/index.ts (approval-service)'])
    const found = new Set(findSeams(ROOT).map(seam => seam.file))
    for (const file of ['delorun/apps/cli/src/mcp/command.ts', 'delorun/apps/cli/src/logs/command.ts', 'delorun/apps/npm-launcher/src/repair.ts', 'delorun/packages/home-auth/src/elevation-routes.ts', 'packages/interaction/tool-ask-user/src/index.ts', 'delorun/packages/home-auth/src/reach-routes.ts', 'delorun/packages/plugin-agent-seats/src/relay/relay.ts', 'delorun/packages/plugin-permission-defaults/src/abstract-socket-consent.ts', 'delorun/apps/cli/src/devices/command.ts', 'delorun/apps/cli/src/import/index.ts']) {
      expect(found, file).toContain(file)
    }
    expect(SEAMS['delorun/apps/cli/src/setup/prompts.ts']).toEqual({ notCounted: 'the onboarding form' })
  })

  it('reads the card routes the source declares', () => {
    const declared = (file: string, key: string): string => {
      const found = new RegExp(`\\b${key}: '([^']+)'`, 'u').exec(readFileSync(join(ROOT, file), 'utf8'))
      if (found === null) throw new Error(`${file} declares no ${key} route`)
      return found[1]!
    }
    expect(CARD_ROUTES.devicesPending).toBe(declared('delorun/packages/bundle-local/src/client/devices-api.ts', 'pending'))
    expect(CARD_ROUTES.devicesApprove).toBe(declared('delorun/packages/bundle-local/src/client/devices-api.ts', 'approve'))
    expect(CARD_ROUTES.elevationPending).toBe(declared('delorun/packages/home-auth/src/elevation-routes.ts', 'pending'))
    expect(CARD_ROUTES.elevationApprove).toBe(declared('delorun/packages/home-auth/src/elevation-routes.ts', 'approve'))
    expect(CARD_ROUTES.elevationRevoke).toBe(declared('delorun/packages/home-auth/src/elevation-routes.ts', 'revoke'))
    expect(CARD_ROUTES.mcpPending).toBe(declared('delorun/packages/plugin-mcp-consent/src/wire.ts', 'pending'))
    expect(CARD_ROUTES.mcpAccept).toBe(declared('delorun/packages/plugin-mcp-consent/src/wire.ts', 'accept'))
    expect(CARD_ROUTES.mcpDecline).toBe(declared('delorun/packages/plugin-mcp-consent/src/wire.ts', 'decline'))
  })

  it('reads every waterfall the Gateway forwards to a studio', () => {
    const text = readFileSync(join(ROOT, 'packages/api/remotes/src/remote-events.ts'), 'utf8')
    const waterfalls = [...text.matchAll(/\{ event: '([^']+)', mode: 'waterfall'/gu)].map(match => match[1])
    expect(waterfalls.sort(), 'a new forwarded waterfall: teach askOfWaterfall to read it').toEqual(['approval/request', 'user-questions/request'])
    for (const event of waterfalls) expect(askOfWaterfall(event!, {}), event).toBeDefined()
  })
})
