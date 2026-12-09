/**
 * A change, from the request to its undoing, against today's change system (contract C21). The person turns protection
 * on at a terminal. In a Creator chat the model writes a plugin of the person's own into the workspace's `plugins`
 * folder and asks `plugin_manager` to install it, which records a request and installs nothing. The review lists the
 * request; the person applies it and then the folder's content it adds (one prompt each), and the running Delorun loads
 * the plugin without a restart. The person makes the harness's writable copy; a second Creator chat's model is refused
 * it, since the copy is under the protected home, and the person adds the one line to Delorun's own bundle patch that
 * turns a row off. The review lists that edit of Delorun itself; the
 * person applies it, it does not take effect while Delorun runs, and it does after one restart. `delorun changes undo`
 * then takes each back: the plugin unloads without a restart, the edit after the next one.
 *
 * Stage 4 builds four steps, marked pending: the change built aside in a separate clone, the harness proving it before
 * the person is asked, the agent making the edit of Delorun itself, and a change to server code swapped in live.
 *
 * @module @delorun/shake/scenarios/change-loop
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Finished } from '../src/harness/processes.ts'
import type { TerminalRun } from '../src/person/terminal.ts'
import { scenario, text, toolCall } from '../src/scenario.ts'
import { CREATOR_PRESET, PROJECT_DIRECTORY, type PluginRow } from '../src/studio.ts'

/** The person's own plugin: its folder under the workspace's `plugins`, its package name and its one row. */
const PLUGIN = { folder: 'shake-own', name: 'shake-own-plugin', row: 'shake-own-row' } as const

/** The harness file the edit changes, relative to the runtime: Delorun's own bundle patch. */
const HARNESS_FILE = 'app/node_modules/@delorun/bundle-local/cordis.patch.yml'

/** The row the edit turns off, as the journey's release that switches off one more row turns it off. */
const ROW_OFF = 'session-turn-outline'

/** The one line the edit adds to {@link HARNESS_FILE}. */
const EDIT_LINE = `- { id: ${ROW_OFF}, disabled: true }`

/** How long a change may take to load or unload in the running Delorun. */
const LOAD_TIMEOUT_MS = 60_000

/** A change as `delorun changes list --json` lists it, in any of its lists. */
interface Listed {
  readonly id: string
  readonly kind: string
  readonly state?: string
  readonly subject?: Readonly<Record<string, unknown>>
  /** A change waiting in the harness's writable copy: the file it changes, relative to the runtime; it has no state. */
  readonly file?: string
}

/**
 * Every change a `delorun changes list --json` answer names, from any of its lists.
 * @param json - the answer.
 * @returns the changes, each once.
 */
function listed(json: string): Listed[] {
  const found = new Map<string, Listed>()
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(walk); return }
    if (value === null || typeof value !== 'object') return
    const entry = value as Record<string, unknown>
    if (typeof entry.id === 'string' && /^c[0-9a-f]{10}$/u.test(entry.id) && typeof entry.kind === 'string' && !found.has(entry.id)) {
      const { id, kind, state, subject, file } = entry
      found.set(id, {
        id,
        kind,
        ...typeof state === 'string' ? { state } : {},
        ...subject !== null && typeof subject === 'object' && !Array.isArray(subject) ? { subject: subject as Record<string, unknown> } : {},
        ...typeof file === 'string' ? { file } : {},
      })
    }
    Object.values(entry).forEach(walk)
  }
  walk(JSON.parse(json))
  return [...found.values()]
}

/**
 * A command's output, both streams.
 * @param finished - how it finished.
 * @returns the text.
 */
function output(finished: Finished): string {
  return finished.lines.map(line => line.text).join('\n')
}

/**
 * A terminal run that ended well.
 * @param run - the run.
 * @param what - the command, for the message.
 * @returns its output.
 */
function succeeded(run: TerminalRun, what: string): string {
  assert.equal(run.code, 0, `${what} exited ${String(run.code)}:\n${run.output}`)
  return run.output
}

/**
 * A row's id without its prefix, such as `shake-own-row` for `bundle:shake-own-row`.
 * @param row - the row.
 * @returns the id.
 */
function rowId(row: PluginRow): string {
  return row.entryId.slice(row.entryId.lastIndexOf(':') + 1)
}

/**
 * Whether a row runs in the Host.
 * @param rows - the Host's rows.
 * @param id - the row's id.
 * @returns true when it is on and active.
 */
function runs(rows: readonly PluginRow[], id: string): boolean {
  return rows.some(row => rowId(row) === id && row.enabled && row.fiberPhase === 'active')
}

/**
 * The text of each tool result in a chat's history.
 * @param history - the chat's history, as the studio's `history` returns it.
 * @returns each result's text blocks, joined.
 */
function toolResults(history: string): string[] {
  type Message = { readonly content?: readonly { readonly type: string; readonly text?: string }[] }
  type Entry = { readonly event?: { readonly type?: string; readonly data?: { readonly message?: Message } } }
  const { records } = JSON.parse(history) as { records: readonly Entry[] }
  return records.flatMap(({ event }) => event?.type === 'tool/result'
    ? [(event.data?.message?.content ?? []).flatMap(block => block.type === 'text' && block.text !== undefined ? [block.text] : []).join('').slice(0, 600)]
    : [])
}

/**
 * The files of the person's own plugin, as the model writes them: a bundle with one row that does nothing.
 * @returns each file's name and content.
 */
function pluginFiles(): readonly { readonly file: string, readonly content: string }[] {
  const manifest = {
    name: PLUGIN.name,
    version: '1.0.0',
    type: 'module',
    main: './index.js',
    exports: { '.': './index.js', './cordis.patch.yml': './cordis.patch.yml', './package.json': './package.json' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
  return [
    { file: 'package.json', content: `${JSON.stringify(manifest, null, 2)}\n` },
    { file: 'cordis.patch.yml', content: `- insert:\n    - id: ${PLUGIN.row}\n      name: ${PLUGIN.name}\n` },
    { file: 'index.js', content: `export const name = '${PLUGIN.name}'\n\nexport function apply() {}\n` },
  ]
}

export default scenario({
  id: 'change-loop',
  title: 'A plugin of the person\'s own and an edit of Delorun itself are requested, reviewed, installed and undone',
  sets: ['nightly'],
  prompts: 6,
  model: [],
  async run({ home, delorun, terminal, person, restart, studio, model, step, pending }) {
    const changes = async (): Promise<Listed[]> => {
      const run = await delorun(['changes', 'list', '--json'])
      assert.equal(run.code, 0, `\`delorun changes list --json\` exited ${String(run.code)}:\n${output(run)}`)
      return listed(run.lines.filter(line => line.stream === 'stdout').map(line => line.text).join('\n'))
    }
    const rowsUntil = async (what: string, holds: (rows: readonly PluginRow[]) => boolean): Promise<void> => {
      let rows: readonly PluginRow[] = []
      for (const deadline = Date.now() + LOAD_TIMEOUT_MS; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 500))) {
        rows = await studio.rows()
        if (holds(rows)) return
      }
      assert.fail(`${what}; the Host's rows: ${rows.map(row => `${rowId(row)} ${row.enabled ? 'on' : 'off'} ${String(row.fiberPhase)}`).join(', ')}`)
    }

    step('the person turns protection on at a terminal')
    person.expect('terminal', /^Turn protection on\? \[y\/N\]/u).allow()
    assert.match(succeeded(await terminal(['changes', 'protection', 'on']), '`delorun changes protection on`'), /Protection is on/u)
    assert.ok(runs(await studio.rows(), ROW_OFF), `the Host does not run ${ROW_OFF} before the edit`)

    step('in a Creator chat the model writes a plugin of the person\'s own and asks to install it, which installs nothing')
    pending('change-built-aside')
    const workspace = join(home.root.home, PROJECT_DIRECTORY)
    const folder = join(workspace, 'plugins', PLUGIN.folder)
    model.script([
      ...pluginFiles().map(({ file, content }) => toolCall(`own-${file}`, 'write', { file_path: join(folder, file), content })),
      toolCall('own-install', 'plugin_manager', { action: 'install_bundle', target: folder }),
      text('Your plugin waits for your review in Changes.'),
    ])
    const creator = await studio.chat('Make me a plugin that adds a row of its own.', PROJECT_DIRECTORY, CREATOR_PRESET)
    assert.match(await studio.history(creator), /Recorded as a change waiting for the person's review at their computer/u)
    assert.ok(!runs(await studio.rows(), PLUGIN.row), 'the plugin runs before the person installed it')

    step('the review lists the request, and the person installs it: the request, then the folder\'s content')
    const request = (await changes()).find(change => change.kind === 'plugin-install' && change.state === 'pending' && change.subject?.spec === folder)
    assert.ok(request !== undefined, `the review lists no request to install ${folder}: ${JSON.stringify(await changes())}`)
    pending('change-proved')
    person.expect('terminal', new RegExp(`^Apply ${request.id}\\? \\[y/N\\]`, 'u')).allow()
    const added = succeeded(await terminal(['changes', 'apply', request.id]), `\`delorun changes apply ${request.id}\``)
    const content = /content waits for your review: delorun changes show (c[0-9a-f]{10})/u.exec(added)?.[1]
    assert.ok(content !== undefined, `applying the request named no change for the folder's content:\n${added}`)
    person.expect('terminal', new RegExp(`^Apply ${content}\\? \\[y/N\\]`, 'u')).allow()
    assert.match(succeeded(await terminal(['changes', 'apply', content]), `\`delorun changes apply ${content}\``), /Delorun runs it now/u)

    step('the running Delorun loads the plugin without a restart')
    await rowsUntil(`the Host did not load ${PLUGIN.row} without a restart`, rows => runs(rows, PLUGIN.row))

    step('the person makes the harness\'s writable copy; a Creator chat\'s model is refused it, under the protected home')
    succeeded(await terminal(['changes', 'edit-harness']), '`delorun changes edit-harness`')
    const runtimes = readdirSync(join(home.root.delorunHome, 'changes', 'harness'), { withFileTypes: true }).filter(entry => entry.isDirectory())
    assert.equal(runtimes.length, 1, `the harness folder holds ${String(runtimes.length)} runtimes`)
    const copy = join(home.root.delorunHome, 'changes', 'harness', runtimes[0]!.name, 'copy', HARNESS_FILE)
    const last = readFileSync(copy, 'utf8').trimEnd().split('\n').at(-1)!
    const original = readFileSync(copy, 'utf8')
    model.script([
      toolCall('edit-read', 'read', { file_path: copy }),
      toolCall('edit-line', 'edit', { file_path: copy, old_string: last, new_string: `${last}\n${EDIT_LINE}` }),
      text(`I could not reach Delorun's bundle patch; turn ${ROW_OFF} off there yourself.`),
    ])
    const refused = await studio.chat(`Turn off ${ROW_OFF} in Delorun itself.`, PROJECT_DIRECTORY, CREATOR_PRESET)
    const answers = toolResults(await studio.history(refused))
    assert.match(answers[0] ?? '', /file access denied under the protected home/u, `the agent read the harness copy: ${answers.join('\n')}`)
    assert.match(answers[1] ?? '', /file access denied/u, `the agent's edit of the harness copy was not refused: ${answers.join('\n')}`)
    assert.equal(readFileSync(copy, 'utf8'), original, 'the agent changed the harness copy')
    pending('agent-harness-edit')

    step('the person adds the one line to Delorun\'s bundle patch in the copy')
    writeFileSync(copy, `${original.trimEnd()}\n${EDIT_LINE}\n`)

    step('the review lists the edit of Delorun itself, and the person applies it; it waits for a restart')
    const edit = (await changes()).find(change => change.kind === 'harness-edit' && change.state === undefined && change.file === HARNESS_FILE)
    assert.ok(edit !== undefined, `the review lists no edit of ${HARNESS_FILE}: ${JSON.stringify(await changes())}`)
    person.expect('terminal', new RegExp(`^Apply ${edit.id}\\? \\[y/N\\]`, 'u')).allow()
    succeeded(await terminal(['changes', 'apply', edit.id]), `\`delorun changes apply ${edit.id}\``)
    pending('core-swap-live')
    assert.ok(runs(await studio.rows(), ROW_OFF), `the edit turned ${ROW_OFF} off before a restart`)

    step('after one restart the edit runs')
    await restart()
    assert.ok(!runs(await studio.rows(), ROW_OFF), `${ROW_OFF} still runs after the restart`)
    assert.ok(runs(await studio.rows(), PLUGIN.row), `${PLUGIN.row} does not run after the restart`)

    step('the person undoes the plugin: it unloads without a restart')
    person.expect('terminal', new RegExp(`^Undo ${content}\\b.*\\? \\[y/N\\]`, 'u')).allow()
    succeeded(await terminal(['changes', 'undo', content]), `\`delorun changes undo ${content}\``)
    await rowsUntil(`the Host still runs ${PLUGIN.row} after its undo`, rows => !runs(rows, PLUGIN.row))

    step('the person undoes the edit: Delorun runs its own bundle patch again after the next restart')
    person.expect('terminal', new RegExp(`^Undo ${edit.id}\\b.*\\? \\[y/N\\]`, 'u')).allow()
    succeeded(await terminal(['changes', 'undo', edit.id]), `\`delorun changes undo ${edit.id}\``)
    await restart()
    assert.ok(runs(await studio.rows(), ROW_OFF), `${ROW_OFF} does not run after the edit's undo and a restart`)
  },
})
