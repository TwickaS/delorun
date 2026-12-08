/**
 * An update pauses a running chat and continues it: under release 0.5.0 a chat's turn is inside a `bash` call when
 * `delorun update --yes` starts, and the call ends only once the update waits for running chats, so the update finds
 * the turn running. The update pauses the turn at its next safe point, switches to 0.5.1,
 * and the new Host continues the turn where it paused: each step's command runs once, and the turn ends once, completed.
 * Then the same chat is mid-call again when an update to 0.5.2, whose Host fails its health check, goes back to 0.5.1 by
 * itself, and the Host that runs again continues the turn the same way.
 *
 * Each `bash` call appends its step to `effects.log` in the chat's folder before it does anything else, so a call that
 * ran twice, or never, shows there. The home log shows that the turn paused and was continued, and not just let finish: the Host
 * that ran it logs that it suspended the chat, and the Host that runs next logs that it continued it.
 *
 * @module @delorun/shake/scenarios/update-pauses-chats
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Finished } from '../src/harness/processes.ts'
import { PROFILE } from '../src/fixtures/home.ts'
import { scenario, text, toolCall, type ScenarioContext } from '../src/scenario.ts'
import { PROJECT_DIRECTORY } from '../src/studio.ts'
import { INSTALLED_VERSION, UNHEALTHY_VERSION, UPDATED_VERSION } from '../src/trust.ts'

/** How long an update may take: fetching, verifying and unpacking the release, then starting its Host and checking it. */
const UPDATE_TIMEOUT_MS = 600_000

/** How long a continued turn has to end once the update has returned. */
const TURN_END_TIMEOUT_MS = 120_000

/** How long a held call waits for its release file at most, in tenths of a second, so a failed run never hangs on it. */
const HOLD_TENTHS = 1800

/** The file each call appends its step to, in the chat's folder. */
const EFFECTS = 'effects.log'

/**
 * A `bash` call that appends its step to {@link EFFECTS}, then, when it is held, waits for the file `<step>.release`
 * in the chat's folder.
 * @param step - the step's name, which is also the call's id.
 * @param held - whether it waits for its release file.
 * @returns the reply.
 */
function bash(step: string, held: boolean): ReturnType<typeof toolCall> {
  const hold = held ? `; for i in $(seq ${String(HOLD_TENTHS)}); do [ -f ${step}.release ] && break; sleep 0.1; done` : ''
  return toolCall(step, 'bash', { command: `echo ${step} >> ${EFFECTS}${hold}`, description: `record ${step}` })
}

/**
 * A command's output, both streams, as one text.
 * @param finished - the command.
 * @returns its lines, joined.
 */
function output(finished: Finished): string {
  return finished.lines.map(line => line.text).join('\n')
}

/**
 * Each turn end a chat's history holds, by the kind of its reason.
 * @param history - the history, as {@link ScenarioContext.studio}'s `history` gives it.
 * @returns the kinds, in order.
 */
function turnEnds(history: string): readonly string[] {
  const ends: string[] = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) walk(item); return }
    if (typeof value !== 'object' || value === null) return
    const record = value as Record<string, unknown>
    if (record.type === 'turn/end') {
      const data = record.data as { reason?: { kind?: unknown } } | undefined
      ends.push(String(data?.reason?.kind))
      return
    }
    for (const item of Object.values(record)) walk(item)
  }
  walk(JSON.parse(history))
  return ends
}

/**
 * Wait until a chat's history holds a number of turn ends.
 * @param studio - the studio.
 * @param sessionId - the chat.
 * @param count - how many.
 * @returns the turn ends' kinds.
 * @throws AssertionError when they are not there in time.
 */
async function turnsEnded(studio: ScenarioContext['studio'], sessionId: string, count: number): Promise<readonly string[]> {
  const deadline = Date.now() + TURN_END_TIMEOUT_MS
  for (;;) {
    const ends = turnEnds(await studio.history(sessionId))
    if (ends.length >= count) return ends
    if (Date.now() > deadline) assert.fail(`the chat has ${String(ends.length)} turn end(s) ${String(TURN_END_TIMEOUT_MS / 1000)} s after the update, not ${String(count)}`)
    await new Promise(resolve => { setTimeout(resolve, 1000) })
  }
}

/**
 * Wait for a condition, checking it every tenth of a second.
 * @param what - what is waited for, for the failure.
 * @param ready - the condition.
 * @param timeoutMs - the deadline.
 * @throws AssertionError when the condition does not hold in time.
 */
async function until(what: string, ready: () => boolean, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!ready()) {
    if (Date.now() > deadline) assert.fail(`${what} did not happen within ${String(timeoutMs / 1000)} s`)
    await new Promise(resolve => { setTimeout(resolve, 100) })
  }
}

export default scenario({
  id: 'update-pauses-chats',
  title: 'An update pauses a running chat and continues it after the switch, and after a rollback',
  sets: ['nightly', 'release'],
  prompts: 0,
  model: [
    bash('step-1', true), bash('step-2', false), text('Done after the update.'),
    bash('step-3', true), bash('step-4', false), text('Done after the rollback.'),
  ],
  async run({ home, delorun, whileHostRestarts, studio, trust, step }) {
    const folder = join(home.root.home, PROJECT_DIRECTORY)
    const effects = (): readonly string[] => {
      const file = join(folder, EFFECTS)
      return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(line => line !== '') : []
    }

    // The home log's messages: a line that does not parse is not one.
    const logged = (message: string): number => {
      const file = join(home.root.delorunHome, 'logs', `home-${PROFILE}`, 'home.log')
      if (!existsSync(file)) return 0
      return readFileSync(file, 'utf8').split('\n').filter((line) => {
        try { return (JSON.parse(line) as { msg?: unknown }).msg === message } catch { return false }
      }).length
    }

    const waiting = (): number => logged(`update phase ${JSON.stringify({ phase: 'waiting', from: INSTALLED_VERSION, to: UPDATED_VERSION })}`)
    /**
     * Run `delorun update --yes` while a held call runs, and release the call once the update waits for running chats.
     * @param held - the held call.
     * @param phase - how many times the update's waiting phase has begun once this one has.
     * @param waits - counts the waiting phases the update logs.
     * @returns how the update finished.
     */
    const updateDuring = async (held: string, phase: number, waits: () => number): Promise<Finished> => {
      await until(`the model's call ${held}`, () => effects().includes(held))
      return whileHostRestarts(async () => {
        const running = delorun(['update', '--yes'], UPDATE_TIMEOUT_MS)
        await until('the update\'s wait for running chats', () => waits() >= phase, UPDATE_TIMEOUT_MS)
        writeFileSync(join(folder, `${held}.release`), '')
        return running
      })
    }

    step('a chat runs a call when an update starts')
    const updated = await trust.serveUpdated()
    const chat = await studio.begin('Record two steps, then say you are done.')

    step(`delorun update --yes pauses the chat and goes to ${UPDATED_VERSION}`)
    const update = await updateDuring('step-1', 1, waiting)
    assert.equal(update.code, 0, output(update))
    assert.match(output(update), new RegExp(`^Delorun ${updated.replaceAll('.', '\\.')} runs now\\.`, 'mu'))

    step(`the new Host continues the turn where it paused, under ${UPDATED_VERSION}`)
    assert.deepEqual(await turnsEnded(studio, chat, 1), ['completed'])
    assert.match(await studio.history(chat), /Done after the update\./u)
    assert.deepEqual(effects(), ['step-1', 'step-2'], 'each step of the paused turn runs once')
    assert.equal(logged('turn suspender: suspended 1 chat(s) at safe points'), 1, 'the Host that ran the turn did not pause it')
    assert.equal(logged(`turn suspender: continued chat ${chat}`), 1, 'the new Host did not continue the paused turn')

    step('the chat runs a call when another update starts')
    const unhealthy = await trust.serveUnhealthy()
    await studio.prompt(chat, 'Record two more steps, then say you are done.')

    step(`an update to ${UNHEALTHY_VERSION} pauses the chat, fails its health check and goes back to ${UPDATED_VERSION}`)
    const failed = await updateDuring('step-3', 1, () => logged(`update phase ${JSON.stringify({ phase: 'waiting', from: UPDATED_VERSION, to: UNHEALTHY_VERSION })}`))
    assert.equal(failed.code, 1, output(failed))
    assert.match(output(failed), new RegExp(`Delorun ${unhealthy.replaceAll('.', '\\.')} failed its health check`, 'u'))

    step(`the Host that runs again continues the turn, under ${UPDATED_VERSION}`)
    assert.deepEqual(await turnsEnded(studio, chat, 2), ['completed', 'completed'])
    assert.match(await studio.history(chat), /Done after the rollback\./u)
    assert.deepEqual(effects(), ['step-1', 'step-2', 'step-3', 'step-4'], 'each step of the paused turn runs once')
    assert.equal(logged('turn suspender: suspended 1 chat(s) at safe points'), 2, 'the Host that ran the turn did not pause it')
    assert.equal(logged(`turn suspender: continued chat ${chat}`), 2, 'the Host that runs after the rollback did not continue the paused turn')
  },
})
