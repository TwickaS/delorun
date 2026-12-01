/**
 * A restart keeps chats: two chats with answers, `delorun stop` and `delorun start`, and both are listed with their
 * history, and the first continues where it was.
 *
 * @module @delorun/shake/scenarios/restart-keeps-chats
 */
import assert from 'node:assert/strict'
import { scenario, text } from '../src/scenario.ts'

export default scenario({
  id: 'restart-keeps-chats',
  title: 'A restart keeps chats',
  sets: ['pr', 'nightly'],
  prompts: 0,
  model: [text('The first ', 'answer.'), text('The second answer.'), text('The third answer.')],
  async run({ studio, restart, step, pending }) {
    step('two chats with answers')
    const first = await studio.chat('Start the first chat.')
    const second = await studio.chat('Start the second chat.')
    step('restart')
    await restart()
    step('both chats are listed')
    const listed = await studio.chats()
    assert.ok(listed.includes(first) && listed.includes(second), `the studio lists ${JSON.stringify(listed)} after the restart, not both chats`)
    step('both histories are kept')
    assert.match(await studio.history(first), /The first answer\./u)
    assert.match(await studio.history(second), /The second answer\./u)
    pending('restart-open-page')
    step('the first chat continues')
    await studio.send(first, 'Continue the first chat.')
    assert.match(await studio.history(first), /The third answer\./u)
  },
})
