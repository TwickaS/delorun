import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyHarnessChange, applyUnreviewedHarnessChanges, createHarnessCopy, findHarnessChange, harnessChanges, harnessCopyOmits, HARNESS_PENDING_SCHEMA, showHarnessChange, type HarnessContext } from '../src/harness.ts'
import { changeId } from '../src/ids.ts'
import { harnessCopyDirectory, harnessPendingPath } from '../src/paths.ts'
import { readHarnessLog, readHarnessRecord } from '../src/records.ts'
import { versionOf } from '../src/tree.ts'
import type { ObjectDigest } from '../src/types.ts'
import { harnessFixture, RUNTIME, SIGNED_FILES, terminal } from './harness-fixture.ts'
import { rejection } from './support.ts'

/** A declaration the specs edit, one of the build outputs the copy omits. */
const DECLARATION = 'app/node_modules/@delorun/cli/src/start.d.ts'

/** One build output of each kind the copy omits. */
const OMITTED: Readonly<Record<string, string>> = {
  'app/node_modules/@delorun/cli/src/start.js.map': '{"version":3,"sources":["start.ts"],"mappings":"AAAA"}\n',
  [DECLARATION]: 'export declare const start: number\n',
  'app/node_modules/office/types/index.d.mts': 'export {}\n',
  'app/node_modules/office/assets/office.wasm': '\0asm\x01\0\0\0',
  'app/node_modules/office/lib/libvips-cpp.so.8.18.7': '\x7fELF shared library',
  'app/node_modules/office/lib/libvips.dylib': 'Mach-O library',
  'app/node_modules/office/win/office.dll': 'MZ library',
  'app/node_modules/office/win/OpenConsole.exe': 'MZ program',
}

/** Files whose names come close to the omitted kinds, which the copy holds. */
const HELD: Readonly<Record<string, string>> = {
  'app/node_modules/office/build/office.node': 'a Node addon',
  'app/node_modules/office/bin/rg': '\x7fELF program',
  'app/node_modules/office/src/map.js': 'export const map = new Map()\n',
  'app/node_modules/office/src/types.ts': 'export type Office = 1\n',
  'app/node_modules/office/src/so.js': 'export const so = 1\n',
}

/** The installation of these specs: the fixture's files, the omitted ones and the held ones. */
const FILES: Readonly<Record<string, string>> = { ...SIGNED_FILES, ...OMITTED, ...HELD }

/**
 * A path of the runtime's copy.
 * @param ctx - the runtime.
 * @param path - the file, relative to the runtime.
 * @returns the path in the copy.
 */
function inCopy(ctx: HarnessContext, path: string): string {
  return join(harnessCopyDirectory(ctx.home, ctx.runtime), ...path.split('/'))
}

/**
 * Put a file in the copy as a person would, with its directories.
 * @param ctx - the runtime.
 * @param path - the file, relative to the runtime.
 * @param text - its content.
 */
function putInCopy(ctx: HarnessContext, path: string, text: string): void {
  mkdirSync(dirname(inCopy(ctx, path)), { recursive: true })
  writeFileSync(inCopy(ctx, path), text)
}

/**
 * The entries and bytes the copy's scan counts for files under `app/`: the files, their directories, `app/` and the
 * copy itself.
 * @param files - the files and their content.
 * @returns the counts.
 */
function countsOf(files: ReadonlyArray<readonly [string, string]>): { readonly entries: number, readonly bytes: number } {
  const directories = new Set(['', 'app'])
  for (const [path] of files) for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) directories.add(parent)
  return { entries: directories.size + files.length, bytes: files.reduce((total, [, text]) => total + Buffer.byteLength(text), 0) }
}

describe('the build outputs the writable copy omits', () => {
  it('are source maps, declarations, WebAssembly, shared libraries and Windows executables, by name', () => {
    for (const path of Object.keys(OMITTED)) expect(harnessCopyOmits(path), path).toBe(true)
    for (const path of ['app/a.css.map', 'app/a.d.ts.map', 'app/a.d.cts', 'app/lib/libonnxruntime.so']) expect(harnessCopyOmits(path), path).toBe(true)
    for (const path of [...Object.keys(HELD), ...Object.keys(SIGNED_FILES), 'app/a.mapping.js', 'app/a.d.ts.txt', 'app/lib.so.js', 'app/LIB.DLL', 'app/a.D.TS']) expect(harnessCopyOmits(path), path).toBe(false)
  })

  it('edit-harness leaves them out of the copy, and the copy as written holds no change', async () => {
    const { ctx } = harnessFixture(undefined, FILES)
    expect((await createHarnessCopy(ctx, terminal())).created).toBe(true)
    for (const path of Object.keys(OMITTED)) expect(existsSync(inCopy(ctx, path)), path).toBe(false)
    for (const [path, text] of Object.entries(FILES).filter(([path]) => path.startsWith('app/') && !Object.hasOwn(OMITTED, path))) expect(readFileSync(inCopy(ctx, path), 'utf8'), path).toBe(text)
    expect((await harnessChanges(ctx, { cache: false })).changes).toEqual([])
  })

  it('a start with protection off applies nothing from a fresh copy: no omitted file is removed without review', async () => {
    const { ctx } = harnessFixture(undefined, FILES)
    await createHarnessCopy(ctx, terminal())
    expect(await applyUnreviewedHarnessChanges(ctx)).toEqual({ applied: [] })
    expect((await readHarnessRecord(ctx.home, RUNTIME)).files).toEqual({})
    expect((await readHarnessLog(ctx.home)).entries).toEqual([])
  })

  it('the limits count the copy edit-harness writes, not the installation', async () => {
    const app = Object.entries(FILES).filter(([path]) => path.startsWith('app/'))
    const copied = countsOf(app.filter(([path]) => !harnessCopyOmits(path)))
    const installed = countsOf(app)
    expect(installed.entries).toBeGreaterThan(copied.entries)
    expect(installed.bytes).toBeGreaterThan(copied.bytes)
    const heavy = harnessFixture(undefined, FILES)
    await rejection(createHarnessCopy({ ...heavy.ctx, limits: { entries: copied.entries, bytes: copied.bytes - 1 } }, terminal()), 'CONTENT_TOO_LARGE')
    const many = harnessFixture(undefined, FILES)
    await rejection(createHarnessCopy({ ...many.ctx, limits: { entries: copied.entries - 1, bytes: copied.bytes } }, terminal()), 'CONTENT_TOO_LARGE')
    const { ctx } = harnessFixture(undefined, FILES)
    const fits = { ...ctx, limits: copied }
    expect((await createHarnessCopy(fits, terminal())).created).toBe(true)
    expect((await harnessChanges(fits, { cache: false })).changes).toEqual([])
  })

  it('one the person puts in the copy is read as any other file: the signed content is no change, an edit or a new one is', async () => {
    const { ctx } = harnessFixture(undefined, FILES)
    await createHarnessCopy(ctx, terminal())
    putInCopy(ctx, 'app/node_modules/@delorun/cli/src/start.js.map', OMITTED['app/node_modules/@delorun/cli/src/start.js.map']!)
    expect((await harnessChanges(ctx, { cache: false })).changes).toEqual([])
    putInCopy(ctx, DECLARATION, 'export declare const start: 2\n')
    putInCopy(ctx, 'app/node_modules/@delorun/cli/src/added.d.ts', 'export {}\n')
    const changes = (await harnessChanges(ctx, { cache: false })).changes
    expect(changes.map(change => [change.file, change.status])).toEqual([['app/node_modules/@delorun/cli/src/added.d.ts', 'added'], [DECLARATION, 'modified']])
  })

  it('an applied one is written into a new copy, and removing it from the copy is a change, as for any approved file', async () => {
    const { ctx } = harnessFixture(undefined, FILES)
    await createHarnessCopy(ctx, terminal())
    putInCopy(ctx, DECLARATION, 'export declare const start: 2\n')
    const [edit] = (await harnessChanges(ctx)).changes
    await applyHarnessChange(ctx, edit!.id, terminal())
    expect(Object.keys((await readHarnessRecord(ctx.home, RUNTIME)).files)).toEqual([DECLARATION])
    rmSync(harnessCopyDirectory(ctx.home, RUNTIME), { recursive: true })
    expect((await createHarnessCopy(ctx, terminal())).created).toBe(true)
    expect(readFileSync(inCopy(ctx, DECLARATION), 'utf8')).toBe('export declare const start: 2\n')
    expect((await harnessChanges(ctx, { cache: false })).changes).toEqual([])
    rmSync(inCopy(ctx, DECLARATION))
    expect((await harnessChanges(ctx, { cache: false })).changes.map(change => [change.file, change.status])).toEqual([[DECLARATION, 'removed']])
  })

  it('the removal of one the copy lacks is no change, even by its id: it cannot be shown or applied', async () => {
    const { ctx, signed } = harnessFixture(undefined, FILES)
    await createHarnessCopy(ctx, terminal())
    const file = signed.files.find(candidate => candidate.path === DECLARATION)!
    const from = versionOf([{ type: 'file', path: DECLARATION, digest: file.sha256 as ObjectDigest, size: file.length, executable: file.executable }])
    const id = changeId('harness-edit', { file: DECLARATION, runtime: RUNTIME }, from, versionOf([]))
    // The pending file names the removal, as a stale or altered one could.
    writeFileSync(harnessPendingPath(ctx.home, RUNTIME), `${JSON.stringify({ schema: HARNESS_PENDING_SCHEMA, files: { [id]: DECLARATION } })}\n`, { mode: 0o600 })
    expect(await findHarnessChange(ctx, id)).toBeUndefined()
    expect(await showHarnessChange(ctx, id)).toBeUndefined()
    await rejection(applyHarnessChange(ctx, id, terminal()), 'UNKNOWN_CHANGE')
    expect((await readHarnessRecord(ctx.home, RUNTIME)).files).toEqual({})
  })
})
