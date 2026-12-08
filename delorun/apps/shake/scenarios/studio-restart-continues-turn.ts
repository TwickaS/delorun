/**
 * The studio's Restart pauses a running chat and the new Host continues it: a chat's turn is inside a `bash` call when
 * the person presses Restart now, which asks for the restart with `resumeChats` (#282). The call ends only once the
 * restart waits for running chats, so the restart always finds the turn running. The restart pauses the turn at its
 * next safe point, starts a new Host and, once that Host has taken over, the turn goes on there: each step's command
 * runs once, the turn ends once, completed, and the home log shows the pause and the continuation.
 *
 * @module @delorun/shake/scenarios/studio-restart-continues-turn
 */
import assert from 'node:assert/strict'
import { heldTurns, recordStep, until } from '../src/held-turns.ts'
import { scenario, text } from '../src/scenario.ts'

/** The studio's restart route (`@delorun/plugin-changes`, C21). */
const RESTART_PATH = '/delorun/changes/restart'

/** How long the restart may take: the wait, the new Host's start and its health check. */
const RESTART_TIMEOUT_MS = 300_000

export default scenario({
  id: 'studio-restart-continues-turn',
  title: 'The studio\'s Restart pauses a running chat and the new Host continues it',
  sets: ['pr', 'nightly'],
  prompts: 0,
  model: [recordStep('step-1', true), recordStep('step-2', false), text('Done after the restart.')],
  async run({ home, whileHostRestarts, studio, step }) {
    const turns = heldTurns(home)

    step('a chat runs a call when the person presses Restart now')
    const chat = await studio.begin('Record two steps, then say you are done.')
    await until('the model\'s call step-1', () => turns.effects().includes('step-1'))

    step('the restart pauses the chat and a new Host takes over')
    await whileHostRestarts(async () => {
      const asked = await studio.post(RESTART_PATH, { resumeChats: true })
      assert.equal(asked.status, 200, `the restart route answered ${String(asked.status)}: ${JSON.stringify(asked.body)}`)
      await until('the restart\'s wait for running chats', () => turns.logged('restart: waiting for running chats') > 0, RESTART_TIMEOUT_MS)
      turns.release('step-1')
      await until('the new Host\'s takeover', () => turns.logged('restart: the successor took over') > 0, RESTART_TIMEOUT_MS)
    })

    step('the new Host continues the turn where it paused')
    assert.deepEqual(await turns.turnsEnded(studio, chat, 1), ['completed'])
    assert.match(await studio.history(chat), /Done after the restart\./u)
    assert.deepEqual(turns.effects(), ['step-1', 'step-2'], 'each step of the paused turn runs once')
    assert.equal(turns.logged('turn suspender: suspended 1 chat(s) at safe points'), 1, 'the Host that ran the turn did not pause it')
    assert.equal(turns.logged(`turn suspender: continued chat ${chat}`), 1, 'the new Host did not continue the paused turn')
  },
})
