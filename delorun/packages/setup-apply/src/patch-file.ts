/**
 * A profile's `cordis.patch.yml`: reading the config of one row and merging rows into the list. Every write merges
 * into what is there, so a row or key a caller does not own stays as the person left it: the file is edited as a YAML
 * document, so the rows and values a write leaves alone keep their text, their comments and upstream's `!!js` tags.
 *
 * @module @delorun/setup-apply/patch-file
 */
import { randomBytes } from 'node:crypto'
import { closeSync, constants, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { isMap, isScalar, isSeq, parse, parseDocument, type Document, type Node, type Scalar, type YAMLMap, type YAMLSeq } from 'yaml'
import { stringifyString } from 'yaml/util'
import { SetupApplyError } from './errors.ts'

/** Upstream's `!!js` tag, read as its source text by a caller that only reads the patch. */
export const JS_TAG = { tag: 'tag:yaml.org,2002:js', resolve: (source: string) => source }

/** An upstream `!!js` expression in a patch that is written back: its source, which the write tags again. */
class JsExpression {
  /** The expression's source text. */
  readonly source: string
  /** @param source - the expression's source text. */
  constructor(source: string) {
    this.source = source
  }
}

/**
 * The `!!js` tag of a patch read to be written back. An expression reads as a {@link JsExpression}, so a caller that
 * hands it back unchanged keeps it, and it writes as the same tagged scalar: a rewrite never turns an expression into a
 * plain string, which upstream would take literally.
 */
const JS_KEPT = {
  tag: 'tag:yaml.org,2002:js',
  identify: (value: unknown) => value instanceof JsExpression,
  resolve: (source: string) => new JsExpression(source),
  stringify: (item: Scalar, ...rest: Parameters<typeof stringifyString> extends [unknown, ...infer Tail] ? Tail : never) =>
    stringifyString({ ...item, value: (item.value as JsExpression).source } as Scalar, ...rest),
}

/** One scalar value of a patch row's config. */
export type PatchValue = boolean | number | string

/** One row of a profile patch: an upstream row's id and the config keys setup sets on it. */
export interface PatchRow {
  /** The row's entry id. */
  readonly id: string
  /** The config keys to set; other keys already on the row stay. A nested record replaces that key's whole value. */
  readonly config: Readonly<Record<string, PatchValue | Readonly<Record<string, PatchValue>>>>
}

/**
 * @param value - a parsed YAML value.
 * @returns whether it is a mapping.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * @param value - a value a caller writes.
 * @returns whether it is a plain mapping, which is merged key by key, unlike an expression or a list.
 */
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)

/**
 * Read a profile's patch list to be read only; an absent file is an empty list.
 * @param path - the profile's `cordis.patch.yml`.
 * @param command - the command that starts a refusal's message.
 * @returns the rows, each `!!js` expression as its source text.
 * @throws {SetupApplyError} when the file is not a YAML patch list.
 */
function readPatchList(path: string, command: string): unknown[] {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  let list: unknown
  try {
    list = parse(text, { customTags: [JS_TAG] }) ?? []
  } catch {
    // parse rejects a document whose text is not YAML.
    throw new SetupApplyError(`${command}: ${path} is not a YAML patch list delorun can read`)
  }
  if (!Array.isArray(list)) throw new SetupApplyError(`${command}: ${path} is not a patch list`)
  return list
}

/** A profile's patch read to be written back: the document and its list of rows. */
interface PatchDocument {
  readonly document: Document
  readonly rows: YAMLSeq
}

/**
 * Read a profile's patch as a document to edit; an absent or empty file is an empty list.
 * @param path - the profile's `cordis.patch.yml`.
 * @returns the document and its rows.
 * @throws {SetupApplyError} when the file is not a YAML patch list; it is left unchanged.
 */
function readPatchDocument(path: string): PatchDocument {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const document: Document = parseDocument(text, { customTags: [JS_KEPT], logLevel: 'silent' })
  if (document.errors.length > 0) throw new SetupApplyError(`delorun setup: ${path} is not a YAML patch list delorun can read; it was not changed`)
  if (document.contents === null) document.contents = document.createNode([])
  if (!isSeq(document.contents)) throw new SetupApplyError(`delorun setup: ${path} is not a patch list; it was not changed`)
  // The list is written one row per block item, as upstream's configuration editor writes it, so a row appended to the
  // file by hand or by a tool still continues it; a `[]` left flow would take the rows inside its brackets.
  document.contents.flow = false
  return { document, rows: document.contents }
}

/**
 * @param node - a node of the patch.
 * @param document - its document.
 * @returns its value, each expression a {@link JsExpression}.
 */
const valueOf = (node: unknown, document: Document): unknown =>
  isScalar(node) || isMap(node) || isSeq(node) ? (node as Node).toJS(document) : node

/**
 * @param map - a mapping node.
 * @returns its keys, as their values.
 */
const keysOf = (map: YAMLMap): unknown[] => map.items.map(pair => isScalar(pair.key) ? pair.key.value : pair.key)

/**
 * Give a mapping's key a value, keeping every node whose value does not change, with its text, comments and tag. A
 * plain mapping over a mapping node is merged key by key, its keys the value lacks removed; any other value replaces
 * the node.
 * @param document - the patch.
 * @param map - the mapping.
 * @param key - the key.
 * @param value - its value.
 */
function putValue(document: Document, map: YAMLMap, key: string, value: unknown): void {
  const existing = map.get(key, true)
  if (existing !== undefined && isDeepStrictEqual(valueOf(existing, document), value)) return
  if (isMap(existing) && isPlainRecord(value)) {
    for (const old of keysOf(existing)) if (typeof old !== 'string' || !Object.hasOwn(value, old)) existing.delete(old)
    for (const [inner, next] of Object.entries(value)) putValue(document, existing, inner, next)
    return
  }
  map.set(key, document.createNode(value))
}

/**
 * Read the config of one row of a profile's patch list, as {@link setPatchRow} writes it.
 * @param path - the profile's `cordis.patch.yml`.
 * @param id - the row's entry id.
 * @param command - the command that starts a refusal's message.
 * @returns the row's config, or `undefined` when the file, the row or its config is absent.
 * @throws {SetupApplyError} when the file is not a YAML patch list.
 */
export function readPatchRow(path: string, id: string, command: string): Readonly<Record<string, unknown>> | undefined {
  const row = readPatchList(path, command).find(entry => isRecord(entry) && entry['id'] === id)
  return isRecord(row) && isRecord(row['config']) ? row['config'] : undefined
}

/**
 * Replace a profile's patch list atomically at mode 0600. The text goes to a temporary file with a name no earlier run
 * used, created exclusively and without following a link, then reaches the disk before it replaces the patch, so a
 * link already at a guessable name is never written through and a crash leaves the old patch or the new one.
 * @param path - the profile's `cordis.patch.yml`.
 * @param document - the edited patch.
 */
function writePatchDocument(path: string, document: Document): void {
  const temporary = `${path}.${String(process.pid)}.${randomBytes(8).toString('hex')}.tmp`
  const descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
  try {
    writeFileSync(descriptor, document.toString())
    fsyncSync(descriptor)
  } catch (error) {
    closeSync(descriptor)
    unlinkSync(temporary)
    throw error
  }
  closeSync(descriptor)
  try {
    renameSync(temporary, path)
  } catch (error) {
    unlinkSync(temporary)
    throw error
  }
}

/**
 * Merge one row into a profile's patch list, creating the file when it is absent. Setup owns the rows it sets, and a
 * row or key it does not name keeps its text, comments and tags.
 * @param path - the profile's `cordis.patch.yml`.
 * @param row - the row to set.
 * @throws {SetupApplyError} when the file is not a YAML patch list; it is left unchanged.
 */
export function setPatchRow(path: string, row: PatchRow): void {
  setPatchRows(path, [row])
}

/**
 * Merge several rows into a profile's patch list in one replacement, as {@link setPatchRow} merges one: a failure
 * leaves the file as it was, never with some of the rows written.
 * @param path - the profile's `cordis.patch.yml`.
 * @param merged - the rows to set, in order.
 * @throws {SetupApplyError} when the file is not a YAML patch list; it is left unchanged.
 */
export function setPatchRows(path: string, merged: readonly PatchRow[]): void {
  const { document, rows } = readPatchDocument(path)
  for (const row of merged) {
    const existing = rows.items.find(item => isMap(item) && item.get('id') === row.id)
    if (!isMap(existing)) {
      rows.add(document.createNode({ id: row.id, config: { ...row.config } }))
      continue
    }
    const config = existing.get('config', true)
    if (!isMap(config)) {
      existing.set('config', document.createNode({ ...row.config }))
      continue
    }
    for (const [key, value] of Object.entries(row.config)) putValue(document, config, key, value)
  }
  writePatchDocument(path, document)
}

/** A row as a bundle's patch inserts it: what a profile patch row of it is measured against. */
export interface InheritedRow {
  /** The row's entry id. */
  readonly id: string
  /** The row's plugin name. */
  readonly name: string
  /** The row's config as the bundle writes it. */
  readonly config: Readonly<Record<string, unknown>>
}

/**
 * Replace the config of a bundle's row in a profile's patch list the way upstream's settings service saves a form: the
 * profile row restates the row's whole config with its id and plugin name, because a patch row's config replaces the
 * inherited one, and a config equal to the inherited one leaves no config on the row and drops a row left with only
 * its id and name. Other rows, and each value of the row that does not change, keep their text, comments and tags.
 * @param path - the profile's `cordis.patch.yml`.
 * @param inherited - the row as the bundle inserts it.
 * @param update - the row's next config, from its current one: the profile's, or the inherited one when the profile sets none.
 * @throws {SetupApplyError} when the file is not a YAML patch list; it is left unchanged.
 */
export function updateRowConfig(path: string, inherited: InheritedRow, update: (current: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>): void {
  const { document, rows } = readPatchDocument(path)
  const targets = (item: unknown): item is YAMLMap =>
    isMap(item) && item.get('id') === inherited.id && !item.has('insert') && (!item.has('name') || item.get('name') === inherited.name)
  const existing = rows.items.findLast(targets)
  const config = existing?.get('config', true)
  const current = isMap(config) ? config.toJS(document) as Record<string, unknown> : inherited.config
  const next = update(current)
  if (isDeepStrictEqual(next, inherited.config)) {
    for (const item of rows.items.filter(targets)) item.delete('config')
    rows.items = rows.items.filter(item => !targets(item) || keysOf(item).some(key => key !== 'id' && key !== 'name'))
    writePatchDocument(path, document)
    return
  }
  if (existing === undefined) rows.add(document.createNode({ id: inherited.id, name: inherited.name, config: next }))
  else putValue(document, existing, 'config', next)
  writePatchDocument(path, document)
}

/**
 * Set config fields of a bundle's row in a profile's patch list, as {@link updateRowConfig} saves a form field.
 * @param path - the profile's `cordis.patch.yml`.
 * @param inherited - the row as the bundle inserts it.
 * @param fields - the config fields to set.
 * @throws {SetupApplyError} when the file is not a YAML patch list; it is left unchanged.
 */
export function setRowFields(path: string, inherited: InheritedRow, fields: Readonly<Record<string, boolean | number | string>>): void {
  updateRowConfig(path, inherited, current => ({ ...Object.fromEntries(Object.entries(current).filter(([key]) => !Object.hasOwn(fields, key))), ...fields }))
}
