/**
 * Moving Delorun to another computer, as the guide "Move Delorun to another computer" tells a person to: two
 * workspaces with a chat each and the default model changed in Settings; then, with Delorun stopped, the setup written
 * with `delorun setup export`, the home folder copied without its secrets, a fresh install on the "new computer" (the
 * same root, the old home put aside), the project folders copied to new paths, `delorun import-home --from` the copy
 * with a `--folder` move for each, and `delorun setup import`. After the start both chats are listed with their
 * history, both workspaces are registered at their new folders, a new chat asks the model the person chose, and a
 * moved chat continues in its new folder.
 *
 * @module @delorun/shake/scenarios/move-to-another-computer
 */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { patchStudioPort } from '../src/fixtures/home.ts'
import { expectSuccess } from '../src/harness/processes.ts'
import { scenario, text } from '../src/scenario.ts'
import { INSTALLED_VERSION } from '../src/trust.ts'

/** The model the person chooses in place of the default `deepseek-flash`. */
const CHOSEN_MODEL = 'deepseek-v4-pro'

/** The entries of the old home the copy leaves behind: its secrets, which belong to the old computer, and its installed programs. */
const LEFT_BEHIND = new Set(['secrets', '.credentials.yaml', '.env', 'runtimes', 'staging', 'packs', 'run'])

/**
 * The settings namespace of the default model, from `settings/describe`.
 * @param value - the describe value.
 * @returns the namespace and its revision.
 */
function defaultModelNamespace(value: unknown): { readonly ns: string, readonly revision: number | undefined } {
  const namespaces = typeof value === 'object' && value !== null && 'namespaces' in value && Array.isArray(value.namespaces) ? value.namespaces as readonly Record<string, unknown>[] : []
  const found = namespaces.find(entry => {
    const current = entry.value
    return typeof current === 'object' && current !== null && 'provider' in current && 'model' in current && String(entry.ns).includes('default-model')
  })
  if (found === undefined) throw new Error(`settings/describe lists no default-model namespace: ${namespaces.map(entry => String(entry.ns)).join(', ')}`)
  return { ns: String(found.ns), revision: typeof found.revision === 'number' ? found.revision : undefined }
}

export default scenario({
  id: 'move-to-another-computer',
  title: 'Delorun moved to another computer keeps its chats, workspaces and model setting',
  sets: ['nightly'],
  prompts: 2,
  model: [text('The alpha answer.'), text('The beta answer.'), text('The chosen model answers.'), text('The moved home answers.'), text('The alpha chat continues.')],
  async run({ home, studio, restart, delorun, terminal, person, model, step }) {
    const root = home.root
    const folder = (name: string): string => join(root.home, name)

    step('two workspaces on the old computer, a chat in each')
    const started: string[] = []
    for (const name of ['alpha', 'beta']) {
      mkdirSync(folder(name), { recursive: true })
      await studio.remote('workspace/create', { request: { path: folder(name) } })
      started.push(await studio.chat(`Start the ${name} chat.`, name))
    }
    const [alpha, beta] = started as [string, string]
    const chats = await studio.chats()
    assert.equal(chats.length, 2, `the old computer lists ${JSON.stringify(chats)}, not two chats`)

    step('the person chooses another default model in Settings, and a new chat asks it')
    const { ns, revision } = defaultModelNamespace(await studio.remote('settings/describe', {}))
    await studio.remote('settings/update', { ns, patch: { model: CHOSEN_MODEL }, expectedRevision: revision })
    await studio.chat('Which model answers?', 'alpha')
    assert.equal(model.exchanges.at(-1)?.details.model, CHOSEN_MODEL, 'the old computer did not ask the chosen model')

    step('move: export the setup, copy the home without its secrets, install fresh, import the chats and the setup')
    const setupFile = folder('my-setup.delorun')
    const carried = folder('from-old-computer')
    person.expect('terminal', /Copy your chats, attachments and workspace list into the Delorun home\?/u).allow()
    person.expect('terminal', /Replace the setup of the profile default with this one\?/u).allow()
    let imported = ''
    await restart(async () => {
      expectSuccess(await delorun(['setup', 'export', '--out', setupFile]), '`delorun setup export` on the old computer')
      cpSync(root.delorunHome, carried, { recursive: true, verbatimSymlinks: true, filter: source => !LEFT_BEHIND.has(source.slice(root.delorunHome.length + 1).split('/')[0]!) })
      // The old computer: its home stays as it was, out of the way of the new computer's install at the same path.
      renameSync(root.delorunHome, join(root.path, 'old-computer-home'))
      expectSuccess(await delorun(['setup', '--yes'], 900_000), 'the fresh install and setup on the new computer')
      patchStudioPort(root, INSTALLED_VERSION)
      // On the new computer the project folders live elsewhere, as /home/ubuntu/... becomes /home/<someone>/....
      const moves = ['alpha', 'beta'].flatMap((name) => {
        cpSync(folder(name), folder(`new-place/${name}`), { recursive: true })
        return ['--folder', `${folder(name)}=${folder(`new-place/${name}`)}`]
      })
      const copy = await terminal(['import-home', '--from', carried, ...moves], 300_000)
      assert.equal(copy.code, 0, `delorun import-home:\n${copy.output.slice(-2000)}`)
      imported = copy.output
      const setup = await terminal(['setup', 'import', setupFile], 300_000)
      assert.equal(setup.code, 0, `delorun setup import:\n${setup.output.slice(-2000)}`)
    })
    assert.match(imported, /Folder moves/u)
    assert.match(imported, /"[^"]*\/alpha" -> "[^"]*\/new-place\/alpha": 1 workspace and 2 chats/u)
    assert.match(imported, /"[^"]*\/beta" -> "[^"]*\/new-place\/beta": 1 workspace and 1 chat/u)
    // The new computer has a home key of its own; the old one's never left the old computer.
    assert.equal(existsSync(join(carried, 'secrets')), false, 'the copy carried the old computer\'s secrets')

    step('the new computer lists both chats with their history')
    const moved = await studio.chats()
    for (const id of [alpha, beta]) assert.ok(moved.includes(id), `the new computer lists ${JSON.stringify(moved)}, without ${id}`)
    assert.match(await studio.history(alpha), /The alpha answer\./u)
    assert.match(await studio.history(beta), /The beta answer\./u)

    step('both workspaces are registered at their new folders on the new computer')
    for (const name of ['alpha', 'beta']) {
      const again = await studio.remote('workspace/create', { request: { path: folder(`new-place/${name}`) } })
      assert.equal(typeof again === 'object' && again !== null && 'created' in again ? again.created : undefined, false, `the workspace ${name} was not registered on the new computer: ${JSON.stringify(again)}`)
    }

    step('a new chat on the new computer asks the model the person chose')
    await studio.chat('Which model answers now?', 'new-place/beta')
    assert.equal(model.exchanges.at(-1)?.details.model, CHOSEN_MODEL, 'the new computer did not keep the chosen model')

    step('a moved chat continues')
    await studio.send(alpha, 'Continue the alpha chat.')
    assert.match(await studio.history(alpha), /The alpha chat continues\./u)
    // Upstream appends to a chat under its folder's project directory, so the moved chat lives under the new one only.
    const projects = readdirSync(join(root.delorunHome, 'sessions')).filter(name => existsSync(join(root.delorunHome, 'sessions', name, alpha)))
    assert.deepEqual(projects.map(name => name.endsWith('-new-place-alpha--')), [true], `the alpha chat lies under ${JSON.stringify(projects)}`)
  },
})
