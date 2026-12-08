/**
 * A chat knows which Delorun runs it: its runtime context names the installed release, its version, home and profile,
 * and the `delorun` a chat's command runs is that release's own command, not the launcher or another install on the
 * person's `PATH`.
 *
 * @module @delorun/shake/scenarios/chat-knows-its-delorun
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { scenario, text, toolCall } from '../src/scenario.ts'

/** The tool call that asks the shell which `delorun` it finds, and runs it. */
const WHICH = 'which-delorun'

export default scenario({
  id: 'chat-knows-its-delorun',
  title: 'A chat knows which Delorun runs it, and its delorun is that Delorun',
  sets: ['pr'],
  prompts: 0,
  model: [
    toolCall(WHICH, 'bash', { command: 'command -v delorun && delorun --version', description: 'which delorun this chat runs' }),
    text('This chat runs on the installed release.'),
  ],
  async run({ home, studio, model, step }) {
    step('a chat asks which Delorun it runs')
    const chat = await studio.chat('Which Delorun runs this chat?')
    assert.match(await studio.history(chat), /This chat runs on the installed release\./u)
    const delorunHome = join(home.root.home, '.delorun')
    step('the runtime context names the installed release, its home and its profile')
    const first = model.exchanges.find(exchange => exchange.turn)
    assert.ok(first !== undefined, 'the stand-in model saw no turn')
    const context = first.details.text
    assert.match(context, /Your Delorun, the one that runs this studio and this chat: an installed release, version \S+/u, 'the chat was not told how its Delorun runs')
    assert.ok(context.includes(`Its home is ${JSON.stringify(delorunHome)}`), `the chat was not told its home ${delorunHome}`)
    assert.ok(context.includes(JSON.stringify(join(delorunHome, 'profiles', 'default'))), 'the chat was not told its profile directory')
    step('the chat\'s delorun is the installed release\'s own command')
    const result = model.exchanges.flatMap(exchange => exchange.details.results).find(found => found.id === WHICH)
    assert.ok(result !== undefined, 'the shell call returned no result')
    const [found] = result.text.split('\n')
    assert.ok(found !== undefined && found.startsWith(join(delorunHome, 'runtimes')) && found.endsWith(join('@delorun', 'cli', 'bin', 'delorun')), `the chat's delorun is ${JSON.stringify(found)}, not the running release's own command:\n${result.text}`)
    assert.match(result.text, /^Delorun /mu, `the chat's delorun did not print the running version:\n${result.text}`)
  },
})
