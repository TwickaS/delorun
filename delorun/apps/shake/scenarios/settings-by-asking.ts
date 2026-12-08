/**
 * A chat changes Delorun's settings when asked: the person asks for a model provider, the chat adds it to the
 * `llm-pi-ai` row through the `delorun_settings` tool with one question, and the provider is in the profile's
 * `cordis.patch.yml` and loaded. The person then asks to take it back; the chat goes back to the version the change
 * saved first, with one more question, and the file is as it was.
 *
 * The model is the stand-in. The provider points at a loopback address no request reaches; its key variable is never
 * set, and the scenario never sends a chat to it.
 *
 * @module @delorun/shake/scenarios/settings-by-asking
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROFILE } from '../src/fixtures/home.ts'
import { scenario, text, toolCall } from '../src/scenario.ts'
import type { ModelStub } from '../src/standins/model.ts'

/** The tool, as the model calls it. */
const TOOL = 'delorun_settings'

/** The row that holds the model providers. */
const ROW = 'llm-pi-ai'

/** The provider the person asks for: a loopback address no request reaches, and a key variable no one sets. */
const PROVIDER = {
  displayName: 'Shake Example',
  api: 'openai-completions',
  baseURL: 'http://127.0.0.1:9/v1',
  apiKeyEnv: 'SHAKE_EXAMPLE_API_KEY',
  models: [{ id: 'shake-large', name: 'Shake Large', contextWindow: 131072, maxTokens: 8192, input: ['text'] }],
}

/**
 * The text a call of the tool returned to the model, as JSON.
 * @param model - the stand-in model.
 * @param id - the call's id.
 * @returns the parsed result.
 * @throws AssertionError when the tool was not offered, the call failed, or no request carried its result back.
 */
function resultOf(model: ModelStub, id: string): Record<string, unknown> {
  const exchanges = model.exchanges
  const calling = exchanges.findIndex(({ reply }) => reply?.kind === 'tool' && reply.id === id)
  assert.ok(calling >= 0, `the model was never asked for the turn that calls ${TOOL} (${id})`)
  assert.ok(exchanges[calling]!.details.tools.includes(TOOL), `the Host did not offer ${TOOL}; it offered ${JSON.stringify(exchanges[calling]!.details.tools)}`)
  const back = exchanges.slice(calling + 1).find(({ toolResults }) => toolResults.some(result => result.id === id))
  assert.ok(back !== undefined, `no request carried the result of ${TOOL} (${id}) back to the model`)
  const result = back.details.results.find(item => item.id === id)
  assert.equal(back.toolResults.find(item => item.id === id)!.isError, false, `${TOOL} (${id}) failed: ${String(result?.text)}`)
  const parsed: unknown = JSON.parse(result?.text ?? 'null')
  assert.ok(typeof parsed === 'object' && parsed !== null, `${TOOL} (${id}) returned no object: ${String(result?.text)}`)
  return parsed as Record<string, unknown>
}

export default scenario({
  id: 'settings-by-asking',
  title: 'A chat adds a model provider with one question, and takes it back with one more',
  sets: ['pr', 'nightly'],
  prompts: 2,
  model: [
    toolCall('toolu_settings_read', TOOL, { action: 'read', row: ROW }),
    text('I read the providers.'),
  ],
  async run({ home, studio, model, person, step }) {
    const patch = join(home.root.delorunHome, 'profiles', PROFILE, 'cordis.patch.yml')
    const before = readFileSync(patch, 'utf8')

    step('the chat reads the providers')
    const chat = await studio.chat('Which model providers does Delorun have?')
    const read = resultOf(model, 'toolu_settings_read')
    const providers = (read.config as { providers?: Record<string, unknown> } | undefined)?.providers ?? {}
    assert.equal(Object.hasOwn(providers, 'shake'), false, 'the shake provider is there before it was asked for')

    step('the chat adds the provider with one question')
    model.script([
      toolCall('toolu_settings_change', TOOL, { action: 'change', row: ROW, set: { providers: { ...providers, shake: PROVIDER } }, reason: 'You asked for the Shake Example provider.' }),
      text('Added the Shake Example provider.'),
    ])
    person.expect('approval', /change the settings of llm-pi-ai/u).allow()
    await studio.send(chat, 'Add the Shake Example provider at http://127.0.0.1:9/v1; its key is in SHAKE_EXAMPLE_API_KEY.')
    const changed = resultOf(model, 'toolu_settings_change')
    const saved = changed.savedVersion
    assert.equal(typeof saved, 'string', `the change named no version to go back to: ${JSON.stringify(changed)}`)
    const added = readFileSync(patch, 'utf8')
    assert.match(added, /127\.0\.0\.1:9\/v1/u, 'the profile patch does not hold the provider')
    assert.doesNotMatch(added, /sk-/u, 'the profile patch holds something like a key')

    step('the chat takes it back with one more question')
    model.script([
      toolCall('toolu_settings_back', TOOL, { action: 'go_back', version: saved, reason: 'You asked to take the provider back.' }),
      text('The provider is gone again.'),
    ])
    person.expect('approval', /switch this profile's setup back to version/u).allow()
    await studio.send(chat, 'Take the Shake Example provider back out.')
    assert.equal(resultOf(model, 'toolu_settings_back').switched, true, 'the chat did not switch back')
    assert.equal(readFileSync(patch, 'utf8'), before, 'the profile patch is not as it was before the provider was added')
  },
})
