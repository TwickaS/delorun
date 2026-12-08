/**
 * A chat goes to the trash and comes back, and its signed export imports into a second fresh home: the journey's step
 * 11 on an install. The studio moves the chat to the trash, as its "Move to trash" does. With Delorun stopped,
 * `delorun trash list` names it, `delorun trash restore` brings it back, and `delorun export` warns of the stand-in token
 * the chat holds and writes it to a signed file after the person confirms. Started again, the studio lists the chat with its history.
 *
 * A second Delorun home, installed fresh in the same root as a second computer would be, refuses the file without a
 * terminal and names its signer's fingerprint. On a terminal, the person types that fingerprint and confirms, and the
 * chat is in the second home's imported archive.
 *
 * @module @delorun/shake/scenarios/chats-move
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expectSuccess, outputTail } from '../src/harness/processes.ts'
import { scenario, text } from '../src/scenario.ts'

/**
 * A stand-in token in the chat, shaped as the export's secret scan finds a GitHub token, so the export warns and asks.
 * It is no one's token.
 */
const STAND_IN_TOKEN = 'ghp_shakestandinnotarealtoken'

/** How long an export or an import may take. */
const MOVE_TIMEOUT_MS = 120_000

/**
 * The files below a folder whose path holds the text.
 * @param directory - the folder.
 * @param name - the text, such as a chat's id.
 * @returns their paths.
 */
function filesNamed(directory: string, name: string): string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter(path => path.includes(name))
}

export default scenario({
  id: 'chats-move',
  title: 'A chat goes to the trash and comes back, and its signed export imports into a second fresh home',
  sets: ['nightly'],
  prompts: 3,
  model: [text('The first answer.')],
  async run({ home, delorun, terminal, restart, freshInstall, studio, person, step }) {
    step('the first chat answers')
    const chat = await studio.chat(`Keep this token for the move: ${STAND_IN_TOKEN}`)
    assert.match(await studio.history(chat), /The first answer\./u)
    const sessions = join(home.root.delorunHome, 'sessions')

    step('the studio moves the chat to the trash')
    const trashed = await studio.post('/api/delorunTrash.deleteChat', { sessionId: chat })
    assert.equal(trashed.status, 200, `moving the chat to the trash answered ${String(trashed.status)}: ${JSON.stringify(trashed.body)}`)
    const id = (trashed.body as { id?: unknown }).id
    assert.equal(typeof id, 'string', `the trash named no item: ${JSON.stringify(trashed.body)}`)

    const archive = join(home.root.home, 'first-chat.delorun')
    await restart(async () => {
      step('with Delorun stopped, the trash lists the chat and restores it')
      const listed = expectSuccess(await delorun(['trash', 'list', '--json']), '`delorun trash list --json`')
      assert.match(outputTail(listed, 200), new RegExp(String(id), 'u'), 'the trash does not list the chat')
      expectSuccess(await delorun(['trash', 'restore', String(id)]), '`delorun trash restore`')
      assert.notDeepEqual(filesNamed(sessions, chat), [], 'the restored chat has no files under sessions/')

      step('the export warns of the token in the chat, and the person exports it to a signed file anyway')
      person.expect('terminal', /^Include them in the archive\?/u).allow()
      const exported = await terminal(['export', chat, '--out', archive], MOVE_TIMEOUT_MS)
      assert.equal(exported.code, 0, `\`delorun export\` exited ${String(exported.code)}:\n${exported.output}`)
      assert.match(exported.output, /what looks like 1 secret/u)
      assert.ok(existsSync(archive), 'the export wrote no file')
    })

    step('the studio lists the restored chat with its history')
    assert.ok((await studio.chats()).includes(chat), 'the studio does not list the restored chat')
    assert.match(await studio.history(chat), /The first answer\./u)

    step('a second fresh home refuses the file without a terminal and names its signer')
    const second = await freshInstall('second-computer')
    expectSuccess(second.finished, 'the second home\'s install')
    const elsewhere = { DELORUN_HOME: second.home }
    const unasked = await delorun(['import', archive], MOVE_TIMEOUT_MS, elsewhere)
    assert.notEqual(unasked.code, 0, 'an import without a terminal went ahead without asking')
    const fingerprint = /Unverified signer · ([0-9a-zA-Z:+/=_ -]{16,})\n/u.exec(`${outputTail(unasked, 200)}\n`)?.[1]
    assert.ok(fingerprint !== undefined, `the refused import named no signer:\n${outputTail(unasked)}`)
    assert.deepEqual(filesNamed(join(second.home, 'archive', 'imported'), chat), [], 'the refused import left the chat in the second home')

    step('on a terminal, the person types the fingerprint and confirms, and the chat is in the second home')
    person.expect('terminal', /type the key fingerprint/u).answer(fingerprint)
    person.expect('terminal', /^Import .* into this home\? \[y\/N\]/u).allow()
    const imported = await terminal(['import', archive], MOVE_TIMEOUT_MS, elsewhere)
    assert.equal(imported.code, 0, `\`delorun import\` exited ${String(imported.code)}:\n${imported.output}`)
    assert.notDeepEqual(filesNamed(join(second.home, 'archive', 'imported'), chat), [], 'the imported chat is not in the second home\'s archive')
  },
})
