/**
 * Git merge driver for the translation pairing records (`*.i18n.yaml`). Git runs it as
 * `node_modules/.bin/tsx delorun/apps/tools/src/i18n-record-merge.ts %O %A %B %P` with the base, ours and theirs versions
 * and the record's path, and it writes the merge to ours.
 *
 * A record confirms, per heading section, the hashes of a pair's English and Chinese text. The driver merges the records
 * section by section, as the ledger driver merges entries: a section one side re-recorded takes that side's hashes, and
 * a section neither side re-recorded keeps the base's. It never computes a hash, so it never confirms a translation; it
 * only carries each side's own confirmations. A section that a branch changed in one language without re-recording
 * keeps its old hashes and stays out of sync after the merge. A section both sides re-recorded differently is wrapped in
 * conflict markers, and the driver names the command that re-records the pair once its Markdown is resolved, except in
 * the block format: there each side's block hashes merge as counts, base plus what each side added less what each side
 * removed, so two edits of different blocks of one section merge. The result matches the merged Markdown when its
 * merge was clean; when it was not, the resolved text differs from the record and the check fails until it is
 * re-recorded. A version
 * that is not a record falls back to git's line merge. Whenever the driver exits 1 the file holds conflict markers,
 * unless a version cannot be read or the result cannot be written. The rules are in the tools README.
 *
 * @module @delorun/tools/i18n-record-merge
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isBlockEntry,
  parseTranslationPairingRecord,
  renderTranslationPairingRecord,
  sameTranslationRecordEntry,
  translationPairPaths,
  translationRecordEntryLines,
  type TranslationBlockHashes,
  type TranslationPairingRecord,
  type TranslationRecordEntry,
} from '../../../../scripts/translation-pairing-record.ts'

/** What the driver writes to the ours file, its exit status and its messages. */
export interface RecordMerge {
  readonly text: string
  /** 0 for a clean merge, and 1 otherwise; with 1 the text always holds conflict markers. */
  readonly status: 0 | 1
  readonly messages: readonly string[]
}

/** The outcome of git's line merge of three texts. */
export interface TextMerge {
  /** The merged text, with git's conflict markers around each region the sides changed differently. */
  readonly text: string
  /** Whether the text holds conflict markers or the line merge failed. */
  readonly conflicted: boolean
}

/** One merged section: its hashes, or a conflict that keeps each side's hashes, undefined for a side that removed it. */
type MergedSection =
  | { readonly kind: 'value'; readonly key: string; readonly hashes: TranslationRecordEntry }
  | {
    readonly kind: 'conflict'
    readonly key: string
    readonly ours: TranslationRecordEntry | undefined
    readonly theirs: TranslationRecordEntry | undefined
  }

/** Room for git's output well above any record's size, so a merged text is never cut short. */
const LINE_MERGE_BUFFER_BYTES = 16 * 1024 * 1024

/** A line that opens a conflict region, as git and this driver write it. */
const MARKER = /^<<<<<<< /mu

/**
 * The command that re-records a pair, as the conflict message names it.
 * @param source - the pair's English document path.
 * @returns the command line.
 */
export function rerecordCommand(source: string): string {
  return `node_modules/.bin/tsx scripts/verify-translation-pairing.ts --write ${source}`
}

/**
 * The English document of the pair a record belongs to.
 * @param recordPath - the record's repository path, such as `README.i18n.yaml`.
 * @returns the English document's path, such as `README.md`.
 * @throws Error when the path is not a `.i18n.yaml` record.
 */
export function pairSource(recordPath: string): string {
  if (!recordPath.endsWith('.i18n.yaml')) throw new Error(`expected a .i18n.yaml record path, received ${JSON.stringify(recordPath)}`)
  return recordPath.replace(/\.i18n\.yaml$/u, '.md')
}

/**
 * Merge three versions of one pair's record as the driver does.
 *
 * Sections merge by key: a section one side changed takes that side's hashes, an identical change on both sides merges
 * once, and a section one side removed while the other left it alone stays removed. A section both sides changed
 * differently, or one side removed while the other changed it, is a conflict. Sections keep our order; a section only
 * their side has follows the nearest section before it on their side. An empty base is an empty record. When a version
 * is not a record, git's line merge runs and its markers stay; when it leaves none, fails or throws, both sides are
 * written whole between markers.
 * @param recordPath - the record's repository path, which names the pair.
 * @param baseText - the ancestor's text, empty when both sides added the file.
 * @param oursText - our side's text.
 * @param theirsText - their side's text.
 * @param lineMerge - git's line merge of base, ours and theirs.
 * @returns the text for the ours file, the exit status and the messages.
 */
export function mergeRecordTexts(
  recordPath: string,
  baseText: string,
  oursText: string,
  theirsText: string,
  lineMerge: (base: string, ours: string, theirs: string) => TextMerge,
): RecordMerge {
  const source = pairSource(recordPath)
  const paths = translationPairPaths(source)
  const base = baseText.trim() === '' ? new Map<string, TranslationRecordEntry>() : parseTranslationPairingRecord(baseText)
  const ours = parseTranslationPairingRecord(oursText)
  const theirs = parseTranslationPairingRecord(theirsText)
  const sides: readonly { readonly side: string, readonly record: ReadonlyMap<string, TranslationRecordEntry> | undefined }[] = [{ side: 'base', record: base }, { side: 'ours', record: ours }, { side: 'theirs', record: theirs }]
  const unreadable = sides.flatMap(({ side, record }) => record === undefined ? [side] : [])
  if (base === undefined || ours === undefined || theirs === undefined) {
    return fallback(baseText, oursText, theirsText, lineMerge, [`${recordPath}: ${unreadable.join(', ')} is not a pairing record`])
  }
  const merged = mergeSections(base, ours, theirs)
  const conflicts = merged.filter(section => section.kind === 'conflict')
  if (conflicts.length === 0) {
    const record = new Map(merged.flatMap(section => section.kind === 'value' ? [[section.key, section.hashes] as const] : []))
    return { text: renderTranslationPairingRecord(paths, record), status: 0, messages: [] }
  }
  return {
    text: renderConflicted(renderTranslationPairingRecord(paths, new Map()), merged),
    status: 1,
    messages: [
      ...conflicts.map(section => `${recordPath}: section ${section.key} was re-recorded differently on both sides`),
      `resolve ${paths.source} and ${paths.zh}, then run: ${rerecordCommand(paths.source)}`,
    ],
  }
}

/**
 * The fallback for a version that is not a record: keep git's markers, or write both sides whole between markers when
 * the line merge leaves none, fails or throws. A clean line merge is never kept, since nothing checks it as a record.
 * @param base - the ancestor's text.
 * @param ours - our side's text.
 * @param theirs - their side's text.
 * @param lineMerge - git's line merge of base, ours and theirs.
 * @param reasons - why the record merge could not run.
 * @returns the marked text, status 1 and the messages.
 */
function fallback(
  base: string,
  ours: string,
  theirs: string,
  lineMerge: (base: string, ours: string, theirs: string) => TextMerge,
  reasons: readonly string[],
): RecordMerge {
  let line: TextMerge
  try {
    line = lineMerge(base, ours, theirs)
  } catch (error) {
    reasons = [...reasons, `git's line merge failed: ${errorText(error)}`]
    line = { text: '', conflicted: true }
  }
  if (line.conflicted && MARKER.test(line.text)) {
    return { text: line.text, status: 1, messages: [...reasons, 'merged by git\'s line merge instead; resolve its conflict markers'] }
  }
  return { text: wholeConflict(ours, theirs), status: 1, messages: [...reasons, 'both sides are written whole between conflict markers; resolve them'] }
}

/**
 * Merge the sections of three records.
 * @param base - the ancestor's sections.
 * @param ours - our side's sections.
 * @param theirs - their side's sections.
 * @returns the merged sections in order, without the sections the merge keeps neither of.
 */
function mergeSections(base: TranslationPairingRecord, ours: TranslationPairingRecord, theirs: TranslationPairingRecord): MergedSection[] {
  const order = [...ours.keys()]
  let previous: string | undefined
  for (const key of theirs.keys()) {
    if (!ours.has(key)) {
      const at = previous === undefined ? 0 : order.indexOf(previous) + 1
      order.splice(at, 0, key)
    }
    previous = key
  }
  return order.flatMap((key): MergedSection[] => {
    const [ancestor, mine, yours] = [base.get(key), ours.get(key), theirs.get(key)]
    if (same(yours, ancestor) || same(mine, yours)) return mine === undefined ? [] : [{ kind: 'value', key, hashes: mine }]
    if (same(mine, ancestor)) return yours === undefined ? [] : [{ kind: 'value', key, hashes: yours }]
    if (mine !== undefined && yours !== undefined && isBlockEntry(mine) && isBlockEntry(yours) && (ancestor === undefined || isBlockEntry(ancestor))) {
      return [{ kind: 'value', key, hashes: mergeBlocks(ancestor ?? { en: [], zh: [] }, mine, yours) }]
    }
    return [{ kind: 'conflict', key, ours: mine, theirs: yours }]
  })
}

/**
 * Compare two section hashes that may be absent.
 * @param a - the first, or undefined.
 * @param b - the second, or undefined.
 * @returns true when both are absent, or both are present with equal hashes.
 */
function same(a: TranslationRecordEntry | undefined, b: TranslationRecordEntry | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return sameTranslationRecordEntry(a, b)
}

/**
 * Merge one section's block hashes on both sides as counts: each hash the base held as many times as the base held it,
 * plus what each side added, less what each side removed.
 * @param base - the ancestor's hashes, empty when both sides added the section.
 * @param ours - our side's hashes.
 * @param theirs - their side's hashes.
 * @returns the merged hashes, sorted.
 */
export function mergeBlocks(base: TranslationBlockHashes, ours: TranslationBlockHashes, theirs: TranslationBlockHashes): TranslationBlockHashes {
  const counts = (hashes: readonly string[]): Map<string, number> => {
    const map = new Map<string, number>()
    for (const hash of hashes) map.set(hash, (map.get(hash) ?? 0) + 1)
    return map
  }
  const side = (b: readonly string[], o: readonly string[], t: readonly string[]): string[] => {
    const [cb, co, ct] = [counts(b), counts(o), counts(t)]
    return [...new Set([...co.keys(), ...ct.keys()])].sort().flatMap(hash => {
      const kept = (co.get(hash) ?? 0) + (ct.get(hash) ?? 0) - (cb.get(hash) ?? 0)
      return Array.from({ length: Math.max(0, kept) }, () => hash)
    })
  }
  return { en: side(base.en, ours.en, theirs.en), zh: side(base.zh, ours.zh, theirs.zh) }
}

/**
 * The lines of one section's entry.
 * @param key - the section's key.
 * @param hashes - its hashes.
 * @returns the record lines.
 */
function entryLines(key: string, hashes: TranslationRecordEntry): string[] {
  return translationRecordEntryLines(key, hashes)
}

/**
 * Render merged sections with each conflict between git's conflict markers.
 * @param header - the record's comment header, with its trailing newline.
 * @param merged - the merged sections.
 * @returns the record text.
 */
function renderConflicted(header: string, merged: readonly MergedSection[]): string {
  const lines = merged.flatMap(section => section.kind === 'value'
    ? entryLines(section.key, section.hashes)
    : [
      '<<<<<<< ours',
      ...(section.ours === undefined ? [] : entryLines(section.key, section.ours)),
      '=======',
      ...(section.theirs === undefined ? [] : entryLines(section.key, section.theirs)),
      '>>>>>>> theirs',
    ])
  return `${header}${lines.join('\n')}\n`
}

/**
 * Both sides of a merge, whole, between git's conflict markers.
 * @param ours - our side's text.
 * @param theirs - their side's text.
 * @returns the marked text.
 */
function wholeConflict(ours: string, theirs: string): string {
  const line = (text: string): string => text.endsWith('\n') || text === '' ? text : `${text}\n`
  return `<<<<<<< ours\n${line(ours)}=======\n${line(theirs)}>>>>>>> theirs\n`
}

/**
 * Git's line merge of three texts, through `git merge-file` on temporary copies. A failure, including one that leaves
 * no temporary directory, comes back as a conflict with empty text, so the caller writes both sides whole.
 * @param base - the ancestor's text.
 * @param ours - our side's text.
 * @param theirs - their side's text.
 * @returns the merged text, conflicted when git found conflicts or failed; a failed merge has empty text.
 */
export function gitLineMerge(base: string, ours: string, theirs: string): TextMerge {
  let directory: string | undefined
  try {
    directory = mkdtempSync(join(tmpdir(), 'i18n-record-merge-'))
    const paths = { base: join(directory, 'base'), ours: join(directory, 'ours'), theirs: join(directory, 'theirs') }
    writeFileSync(paths.base, base)
    writeFileSync(paths.ours, ours)
    writeFileSync(paths.theirs, theirs)
    const result = spawnSync('git', ['merge-file', '-p', '-L', 'ours', '-L', 'base', '-L', 'theirs', '--', paths.ours, paths.base, paths.theirs], {
      encoding: 'utf8',
      maxBuffer: LINE_MERGE_BUFFER_BYTES,
    })
    // A spawn error, a signal (as when the output passes maxBuffer) or a status above 127 is a failed merge, whose output may be cut short.
    if (result.error !== undefined || result.status === null || result.status > 127) return { text: '', conflicted: true }
    return { text: result.stdout, conflicted: result.status !== 0 }
  } catch {
    return { text: '', conflicted: true }
  } finally {
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * The message of an error, whatever was thrown.
 * @param error - the caught value.
 * @returns the error's message, or its string form when it is not an Error.
 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Merge the three files that git names and write the merge to the ours file.
 * @param argv - the base, ours and theirs paths and the record's path, in the order `%O %A %B %P` expands them.
 * @returns the exit status: 0 for a clean merge, 1 when the ours file holds conflict markers or a file cannot be read or
 * written, 2 for a usage error.
 */
function main(argv: readonly string[]): number {
  const [basePath, oursPath, theirsPath, recordPath, ...extra] = argv
  if (basePath === undefined || oursPath === undefined || theirsPath === undefined || recordPath === undefined || extra.length > 0 || !recordPath.endsWith('.i18n.yaml')) {
    process.stderr.write('usage: i18n-record-merge.ts <base> <ours> <theirs> <path/to/record.i18n.yaml>\n')
    return 2
  }
  let texts: [string, string, string]
  try {
    texts = [readFileSync(basePath, 'utf8'), readFileSync(oursPath, 'utf8'), readFileSync(theirsPath, 'utf8')]
  } catch (error) {
    process.stderr.write(`i18n-record-merge: ${errorText(error)}\n`)
    return 1
  }
  let outcome: RecordMerge
  try {
    outcome = mergeRecordTexts(recordPath, ...texts, gitLineMerge)
  } catch (error) {
    // A path that names no pair, such as a record of a Chinese document, must still leave markers.
    outcome = { text: wholeConflict(texts[1], texts[2]), status: 1, messages: [`${recordPath}: ${errorText(error)}`, 'both sides are written whole between conflict markers; resolve them'] }
  }
  try {
    writeFileSync(oursPath, outcome.text)
  } catch (error) {
    process.stderr.write(`i18n-record-merge: the merge could not be written, so ${recordPath} is unmarked; resolve it by hand: ${errorText(error)}\n`)
    return 1
  }
  for (const message of outcome.messages) process.stderr.write(`i18n-record-merge: ${message}\n`)
  return outcome.status
}

/**
 * Whether a script path names this file. Both paths are resolved through symlinks, so a symlink to the driver runs the merge.
 * @param script - the script path from the command line, or undefined when there is none.
 * @returns true when the script is this module's file.
 */
function isEntryPoint(script: string | undefined): boolean {
  if (script === undefined || !existsSync(script)) return false
  return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url))
}

if (isEntryPoint(process.argv[1])) process.exitCode = main(process.argv.slice(2))
