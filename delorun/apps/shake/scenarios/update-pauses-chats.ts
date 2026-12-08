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
import type { Finished } from '../src/harness/processes.ts'
import { heldTurns, recordStep, until } from '../src/held-turns.ts'
import { scenario, text } from '../src/scenario.ts'
import { INSTALLED_VERSION, UNHEALTHY_VERSION, UPDATED_VERSION } from '../src/trust.ts'

/** How long an update may take: fetching, verifying and unpacking the release, then starting its Host and checking it. */
const UPDATE_TIMEOUT_MS = 600_000

/**
 * A command's output, both streams, as one text.
 * @param finished - the command.
 * @returns its lines, joined.
 */
function output(finished: Finished): string {
  return finished.lines.map(line => line.text).join('\n')
}

/**
 * The home log's line for an update's wait for running chats.
 * @param from - the version it leaves.
 * @param to - the version it goes to.
 * @returns the line's message.
 */
function waitingPhase(from: string, to: string): string {
  return `update phase ${JSON.stringify({ phase: 'waiting', from, to })}`
}

export default scenario({
  id: 'update-pauses-chats',
  title: 'An update pauses a running chat and continues it after the switch, and after a rollback',
  sets: ['nightly', 'release'],
  prompts: 0,
  model: [
    recordStep('step-1', true), recordStep('step-2', false), text('Done after the update.'),
    recordStep('step-3', true), recordStep('step-4', false), text('Done after the rollback.'),
  ],
  async run({ home, delorun, whileHostRestarts, studio, trust, step }) {
    const turns = heldTurns(home)
    /**
     * Run `delorun update --yes` while a held call runs, and release the call once the update waits for running chats.
     * @param held - the held call.
     * @param waiting - the home log's line for this update's wait.
     * @returns how the update finished.
     */
    const updateDuring = async (held: string, waiting: string): Promise<Finished> => {
      await until(`the model's call ${held}`, () => turns.effects().includes(held))
      return whileHostRestarts(async () => {
        const running = delorun(['update', '--yes'], UPDATE_TIMEOUT_MS)
        await until('the update\'s wait for running chats', () => turns.logged(waiting) > 0, UPDATE_TIMEOUT_MS)
        turns.release(held)
        return running
      })
    }

    step('a chat runs a call when an update starts')
    const updated = await trust.serveUpdated()
    const chat = await studio.begin('Record two steps, then say you are done.')

    step(`delorun update --yes pauses the chat and goes to ${UPDATED_VERSION}`)
    const update = await updateDuring('step-1', waitingPhase(INSTALLED_VERSION, UPDATED_VERSION))
    assert.equal(update.code, 0, output(update))
    assert.match(output(update), new RegExp(`^Delorun ${updated.replaceAll('.', '\\.')} runs now\\.`, 'mu'))

    step(`the new Host continues the turn where it paused, under ${UPDATED_VERSION}`)
    assert.deepEqual(await turns.turnsEnded(studio, chat, 1), ['completed'])
    assert.match(await studio.history(chat), /Done after the update\./u)
    assert.deepEqual(turns.effects(), ['step-1', 'step-2'], 'each step of the paused turn runs once')
    assert.equal(turns.logged('turn suspender: suspended 1 chat(s) at safe points'), 1, 'the Host that ran the turn did not pause it')
    assert.equal(turns.logged(`turn suspender: continued chat ${chat}`), 1, 'the new Host did not continue the paused turn')

    step('the chat runs a call when another update starts')
    const unhealthy = await trust.serveUnhealthy()
    await studio.prompt(chat, 'Record two more steps, then say you are done.')

    step(`an update to ${UNHEALTHY_VERSION} pauses the chat, fails its health check and goes back to ${UPDATED_VERSION}`)
    const failed = await updateDuring('step-3', waitingPhase(UPDATED_VERSION, UNHEALTHY_VERSION))
    assert.equal(failed.code, 1, output(failed))
    assert.match(output(failed), new RegExp(`Delorun ${unhealthy.replaceAll('.', '\\.')} failed its health check`, 'u'))

    step(`the Host that runs again continues the turn, under ${UPDATED_VERSION}`)
    assert.deepEqual(await turns.turnsEnded(studio, chat, 2), ['completed', 'completed'])
    assert.match(await studio.history(chat), /Done after the rollback\./u)
    assert.deepEqual(turns.effects(), ['step-1', 'step-2', 'step-3', 'step-4'], 'each step of the paused turn runs once')
    assert.equal(turns.logged('turn suspender: suspended 1 chat(s) at safe points'), 2, 'the Host that ran the turn did not pause it')
    assert.equal(turns.logged(`turn suspender: continued chat ${chat}`), 2, 'the Host that runs after the rollback did not continue the paused turn')
  },
})
