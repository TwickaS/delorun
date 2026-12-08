/**
 * Folder moves of `delorun import-home --folder <old>=<new>`: a home copied from another computer names its project
 * folders by their old paths, and the workspaces and chats land under the new ones. The denial cases come first: a move
 * never takes a workspace or a chat past the sensitive-folder rule or out of its workspace, a malformed or overlapping
 * move is refused before anything is read, and a generation whose header is not the one the plan read is refused at
 * copy time. Each fails when the check it covers is removed.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { projectKey as upstreamProjectKey } from '@deepseek-ai/dsh-session-persistence-jsonl/src/format.ts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyDshHomeImport } from '../src/dsh-import/index.ts'
import { checkFolderMoves, movedFolder, moveGeneration, parseFolderMove, projectKey } from '../src/dsh-import/folders.ts'
import { chatLog, makeHomes, plan, read, registry, type Homes } from './dsh-import-support.ts'

let homes: Homes

beforeEach(() => {
  homes = makeHomes()
})

afterEach(() => {
  homes.remove()
})

/**
 * The records of a chat generation's plaintext.
 * @param bytes - the generation.
 * @returns its records.
 */
function records(bytes: Buffer): readonly Record<string, unknown>[] {
  return zstdDecompressSync(bytes).toString('utf8').split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Record<string, unknown>)
}

describe('a folder move never takes a workspace or a chat past a check', () => {
  it('holds back a workspace and its chats moved into a sensitive folder, judged by the folder it lands in', async () => {
    const person = join(homes.root, 'person')
    homes.write('storages/workspace.json', registry({ w1: { path: '/old/proj', sessionIds: ['c1'] } }))
    homes.write('sessions/--old-proj--/c1/session.v4.jsonl.zstd', chatLog('c1', '/old/proj'))
    const planned = await plan(homes, { personHome: person, folders: [{ from: '/old/proj', to: join(person, '.ssh') }] })
    expect(planned.registry?.listed.map(workspace => [workspace.id, workspace.path, workspace.held])).toEqual([['w1', join(person, '.ssh'), 'a hidden folder of your home folder, where settings and keys live']])
    expect(planned.chats).toEqual([])
    expect(planned.skipped.find(skip => skip.path === 'sessions/--old-proj--/c1')?.reason).toBe('sensitive-folder')
  })

  it('holds back a loose chat moved into a sensitive folder', async () => {
    const person = join(homes.root, 'person')
    homes.write('sessions/--old-loose--/c2/session.v4.jsonl.zstd', chatLog('c2', '/old/loose'))
    const planned = await plan(homes, { personHome: person, folders: [{ from: '/old/loose', to: person }] })
    expect(planned.chats).toEqual([])
    expect(planned.skipped.find(skip => skip.path === 'sessions/--old-loose--/c2')?.reason).toBe('sensitive-folder')
  })

  it('leaves behind a chat whose move takes it out of its workspace\'s folder', async () => {
    homes.write('storages/workspace.json', registry({ w1: { path: '/old/proj', sessionIds: ['c3'] } }))
    homes.write('sessions/--old-proj-sub--/c3/session.v4.jsonl.zstd', chatLog('c3', '/old/proj/sub'))
    const planned = await plan(homes, { folders: [{ from: '/old/proj/sub', to: '/elsewhere/sub' }, { from: '/old/other', to: '/new/other' }] })
    expect(planned.chats).toEqual([])
    expect(planned.skipped.find(skip => skip.path === 'sessions/--old-proj-sub--/c3')?.reason).toBe('outside-workspace')
  })

  it('refuses a malformed, root or empty move and two moves that overlap, before anything is read', async () => {
    for (const text of ['relative=/new', '/old=relative', '/old', '=/new', '/=/new', '/old=/', '/same=/same/']) {
      expect(() => parseFolderMove(text), text).toThrow(expect.objectContaining({ code: 'DSH_IMPORT_FOLDER_MOVE' }))
    }
    expect(() => checkFolderMoves([{ from: '/a', to: '/x' }, { from: '/a/b', to: '/y' }])).toThrow(expect.objectContaining({ code: 'DSH_IMPORT_FOLDER_MOVE' }))
    await expect(plan(homes, { folders: [{ from: '/a', to: '/x' }, { from: '/a', to: '/y' }] })).rejects.toMatchObject({ code: 'DSH_IMPORT_FOLDER_MOVE' })
  })

  it('refuses at copy time a generation whose header does not name the chat and the folder the plan read', () => {
    const log = chatLog('c4', '/old/proj', [{ type: 'note' }])
    expect(() => moveGeneration(log, { id: 'other', from: '/old/proj', to: '/new/proj', maxBytes: 1 << 20 })).toThrow(expect.objectContaining({ code: 'DSH_IMPORT_SOURCE_CHANGED' }))
    expect(() => moveGeneration(log, { id: 'c4', from: '/old/elsewhere', to: '/new/proj', maxBytes: 1 << 20 })).toThrow(expect.objectContaining({ code: 'DSH_IMPORT_SOURCE_CHANGED' }))
    expect(() => moveGeneration(zstdCompressSync(Buffer.from('not json\n')), { id: 'c4', from: '/old/proj', to: '/new/proj', maxBytes: 1 << 20 })).toThrow(expect.objectContaining({ code: 'DSH_IMPORT_SOURCE_CHANGED' }))
    // A generation that decompresses past its bound is refused, not read whole.
    expect(() => moveGeneration(chatLog('c4', '/old/proj', [{ type: 'note', text: 'x'.repeat(4096) }]), { id: 'c4', from: '/old/proj', to: '/new/proj', maxBytes: 1024 })).toThrow(expect.objectContaining({ code: 'DSH_IMPORT_SOURCE_CHANGED' }))
  })
})

describe('a folder move', () => {
  it('maps a folder and everything below it, by whole path segments', () => {
    const moves = [{ from: '/home/ubuntu/work', to: '/home/ana/work' }]
    expect(movedFolder('/home/ubuntu/work', moves)).toBe('/home/ana/work')
    expect(movedFolder('/home/ubuntu/work/app/src', moves)).toBe('/home/ana/work/app/src')
    expect(movedFolder('/home/ubuntu/workshop', moves)).toBe('/home/ubuntu/workshop')
    expect(movedFolder('/srv/other', moves)).toBe('/srv/other')
    expect(parseFolderMove('/home/ubuntu/work/=/home/ana/a=b')).toEqual({ from: '/home/ubuntu/work', to: '/home/ana/a=b' })
  })

  it('names a project directory exactly as upstream\'s JSONL backend does', () => {
    for (const cwd of ['/home/ana/work', '/', 'C:\\Users\\ana\\work', '/a//b/./c', '/home/ana/naïve dir', `/${'x'.repeat(400)}`, '/~tilde/-dash']) {
      expect(projectKey(cwd), cwd).toBe(upstreamProjectKey(cwd))
    }
  })

  it('lands the workspaces and chats under their new folders, with only the header changed in each generation', async () => {
    const tail = [{ type: 'turn/start' }, { type: 'message', text: 'in /home/ubuntu/work/app' }, { type: 'turn/end' }]
    homes.write('storages/workspace.json', registry({ w1: { path: '/home/ubuntu/work/app', sessionIds: ['c5'] }, w2: { path: '/srv/kept', sessionIds: ['c6'] } }))
    homes.write('sessions/--home-ubuntu-work-app--/c5/session.v4.jsonl.zstd', chatLog('c5', '/home/ubuntu/work/app', tail))
    homes.write('sessions/--home-ubuntu-work-app--/c5/session.v3.jsonl.zstd', chatLog('c5', '/home/ubuntu/work/app', tail.slice(0, 1).concat(tail.slice(2))))
    homes.write('sessions/--srv-kept--/c6/session.v4.jsonl.zstd', chatLog('c6', '/srv/kept'))
    const planned = await plan(homes, { folders: [{ from: '/home/ubuntu/work', to: '/home/ana/work' }] })
    expect(planned.folders).toEqual([{ from: '/home/ubuntu/work', to: '/home/ana/work', workspaces: 1, chats: 1 }])
    expect(planned.chats.map(chat => [chat.id, chat.target, chat.cwd, chat.movedFrom])).toEqual([
      ['c5', 'sessions/--home-ana-work-app--/c5', '/home/ana/work/app', '/home/ubuntu/work/app'],
      ['c6', 'sessions/--srv-kept--/c6', '/srv/kept', undefined],
    ])
    await applyDshHomeImport(planned, { include: {} })
    expect(readdirSync(join(homes.target, 'sessions')).sort()).toEqual(['--home-ana-work-app--', '--srv-kept--'])
    for (const generation of ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd']) {
      const before = records(readFileSync(join(homes.source, 'sessions/--home-ubuntu-work-app--/c5', generation)))
      const after = records(readFileSync(join(homes.target, 'sessions/--home-ana-work-app--/c5', generation)))
      expect(after[0]).toEqual({ ...before[0], cwd: '/home/ana/work/app' })
      // Every other record is carried as it was, a path inside a message included.
      expect(after.slice(1)).toEqual(before.slice(1))
    }
    // A chat no move covers is carried byte for byte.
    expect(readFileSync(join(homes.target, 'sessions/--srv-kept--/c6/session.v4.jsonl.zstd'))).toEqual(readFileSync(join(homes.source, 'sessions/--srv-kept--/c6/session.v4.jsonl.zstd')))
    const landed = JSON.parse(read(homes.target, 'storages/workspace.json')) as { tables: { workspaces: Record<string, { path: string, sessionIds: string[] }> } }
    expect(Object.fromEntries(Object.entries(landed.tables.workspaces).map(([id, record]) => [id, [record.path, record.sessionIds]]))).toEqual({ w1: ['/home/ana/work/app', ['c5']], w2: ['/srv/kept', ['c6']] })
  })

  it('reports a move that covers nothing', async () => {
    homes.write('sessions/--srv-kept--/c7/session.v4.jsonl.zstd', chatLog('c7', '/srv/kept'))
    const planned = await plan(homes, { folders: [{ from: '/nowhere', to: '/still/nowhere' }] })
    expect(planned.folders).toEqual([{ from: '/nowhere', to: '/still/nowhere', workspaces: 0, chats: 0 }])
    expect(planned.chats.map(chat => chat.target)).toEqual(['sessions/--srv-kept--/c7'])
  })
})
