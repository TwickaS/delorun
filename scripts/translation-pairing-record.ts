/**
 * Canonical paths, section computation, parsing, and rendering for bilingual
 * pairing records. A record holds one entry per heading section with
 * translated content, so independent edits to different sections change
 * separate record lines and merge with Git's default text merge.
 *
 * A record has one of two formats. The section format keeps one hash per side
 * for each section, so two edits of one section always change the same lines.
 * The block format keeps, per section and side, a sorted list of one hash per
 * block: a paragraph, a heading, each item of a list and each row of a table.
 * An edit then changes only the lines of the blocks it touched, at positions
 * the hash order scatters, so two edits of different blocks of one section
 * merge with Git's text merge too, GitHub's included. A record is checked in
 * its own format; reordering the blocks of a section alone leaves a block
 * record unchanged.
 */

import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import type { Nodes, RootContent } from 'mdast'
import {
  normalizeTranslationMarkdownLinkEdits,
  type TranslationLinkContext,
  type TranslationLinkDestinationEdit,
  type TranslationLinkNormalization,
} from './translation-links.ts'
import { generatedRegions, parseTranslationMarkdown } from './translation-pairing.ts'

/** The three repository-relative paths that form one bilingual pair. */
export interface TranslationPairPaths {
  /** English document path. */
  source: string
  /** Simplified Chinese document path. */
  zh: string
  /** Consistency-record path. */
  meta: string
}

/** Content hashes of one section's translated blocks. */
export interface TranslationSectionHashes {
  en: string
  zh: string
}

/** Content hashes of one section's translated blocks in the block format: one per block, sorted, on each side. */
export interface TranslationBlockHashes {
  en: readonly string[]
  zh: readonly string[]
}

/** One section's entry, in either format. */
export type TranslationRecordEntry = TranslationSectionHashes | TranslationBlockHashes

/** The format of a record: one hash per section and side, or one per block. */
export type TranslationPairingRecordFormat = 'sections' | 'blocks'

/** Section key (English heading-slug path) → hashes, in document order. */
export type TranslationPairingRecord = ReadonlyMap<string, TranslationRecordEntry>

/** Link-resolution inputs shared by both sides of one pair. */
export type TranslationPairingRecordContext = Omit<TranslationLinkContext, 'sourcePath'>

const KEY_LINE = /^(\/[^\s:#]*):$/
const HASH_LINE = /^ {2}(en|zh): ([0-9a-f]{16})$/
const SIDE_LINE = /^ {2}(en|zh):( \[\])?$/
const ITEM_LINE = /^ {4}- ([0-9a-f]{16})$/

/**
 * Whether an entry is in the block format.
 * @param entry - the entry.
 * @returns true for one hash per block.
 */
export function isBlockEntry(entry: TranslationRecordEntry): entry is TranslationBlockHashes {
  return typeof entry.en !== 'string'
}

/**
 * The format of a record: blocks when any entry is in the block format.
 * @param record - the record.
 * @returns its format; an empty record reads as the section format.
 */
export function translationPairingRecordFormat(record: TranslationPairingRecord): TranslationPairingRecordFormat {
  return [...record.values()].some(isBlockEntry) ? 'blocks' : 'sections'
}

/**
 * Derive the counterpart and consistency-record paths from an English document.
 *
 * @param source - Repository-relative English Markdown path.
 * @returns The complete three-path pair.
 */
export function translationPairPaths(source: string): TranslationPairPaths {
  if (!source.endsWith('.md') || source.endsWith('.zh.md')) {
    throw new Error(`expected an English Markdown path, received ${JSON.stringify(source)}`)
  }
  return {
    source,
    zh: source.replace(/\.md$/, '.zh.md'),
    meta: source.replace(/\.md$/, '.i18n.yaml'),
  }
}

interface Section {
  heading?: Extract<Nodes, { type: 'heading' }>
  blocks: string[]
  /** The blocks with each list split into its items and each table into its rows, for the block format. */
  parts: string[]
}

/** One top-level Markdown node, located in the text that {@link sections} slices. */
export interface TopLevelBlock {
  node: RootContent
  start: number | undefined
  end: number | undefined
  line: number
}

function headingText(node: Nodes): string {
  if ('value' in node && (node.type === 'text' || node.type === 'inlineCode')) return node.value
  return 'children' in node ? node.children.map(headingText).join('') : ''
}

function topLevelBlocks(tree: Nodes): TopLevelBlock[] {
  if (tree.type !== 'root') throw new Error('Markdown parser returned a non-root tree')
  return tree.children.map(node => ({
    node,
    start: node.position?.start.offset,
    end: node.position?.end.offset,
    line: node.position?.start.line ?? 0,
  }))
}

/** Characters that read only as destination text in every raw or angle-bracket destination slot. */
const PARSE_NEUTRAL_DESTINATION = /^[A-Za-z0-9._/:#%-]+$/

/**
 * Whether one edit replaces a complete, title-free destination that starts on its opener's line,
 * where both the authored and the replacement text match {@link PARSE_NEUTRAL_DESTINATION}.
 */
function isParseNeutralEdit(markdown: string, edit: TranslationLinkDestinationEdit): boolean {
  const authored = markdown.slice(edit.start, edit.end)
  const nodeStart = edit.node.position?.start.offset
  const nodeEnd = edit.node.position?.end.offset
  if (nodeStart === undefined || nodeEnd === undefined || edit.node.url !== authored) return false
  if (!PARSE_NEUTRAL_DESTINATION.test(authored) || !PARSE_NEUTRAL_DESTINATION.test(edit.value)) return false
  const before = markdown.slice(nodeStart, edit.start)
  const after = markdown.slice(edit.end, nodeEnd)
  const angle = before.endsWith('<')
  return edit.node.type === 'link'
    ? /\]\([ \t]*<?$/.test(before) && (angle ? /^>[ \t]*\)$/ : /^[ \t]*\)$/).test(after)
    : /\]:[ \t]*<?$/.test(before) && (angle ? /^>[ \t]*$/ : /^[ \t]*$/).test(after)
}

/**
 * Locate the authored tree's top-level nodes in normalized text without reparsing it.
 *
 * An accepted edit only exchanges letters, digits, and `._/:#%-` for others of
 * the same set inside one destination that neither starts a line nor carries a
 * title. Those characters cannot end the destination, start or end a code span,
 * HTML, autolink, autolink literal, emphasis, table cell, title, escape, or
 * character reference, or change how a line starts, so the normalized text
 * parses to the same nodes with offsets moved by the preceding edits.
 *
 * @param markdown - Exact authored text that `tree` parses.
 * @param tree - GFM parse of `markdown`.
 * @param edits - Normalization edits of `markdown` in ascending source order.
 * @returns The moved blocks, or `undefined` when an edit is not provably parse-neutral or lies outside every top-level node.
 */
export function normalizedTopLevelBlocks(
  markdown: string,
  tree: Nodes,
  edits: readonly TranslationLinkDestinationEdit[],
): TopLevelBlock[] | undefined {
  if (!edits.every(edit => isParseNeutralEdit(markdown, edit))) return undefined
  let next = 0
  let shift = 0
  const moved: TopLevelBlock[] = []
  for (const block of topLevelBlocks(tree)) {
    if (block.start === undefined || block.end === undefined) return undefined
    const start = block.start + shift
    for (let edit = edits[next]; edit !== undefined && edit.start < block.end; edit = edits[next]) {
      if (edit.start < block.start || edit.end > block.end) return undefined
      shift += edit.value.length - (edit.end - edit.start)
      next += 1
    }
    moved.push({ ...block, start, end: block.end + shift })
  }
  return next === edits.length ? moved : undefined
}

/**
 * Split normalized Markdown into the preamble plus one section per heading.
 * Fenced code blocks and generated regions, which the pairing gate requires to
 * be identical on both sides, are left out of each section's blocks.
 */
function sections(markdown: string, blocks: readonly TopLevelBlock[]): Section[] {
  const frontmatter = /^---\n[\s\S]*?\n---(?:\n|$)/.exec(markdown)?.[0].length ?? 0
  const head = frontmatter > 0 ? [markdown.slice(0, frontmatter)] : []
  const result: Section[] = [{ blocks: head, parts: [...head] }]
  const regionLines = generatedRegions(markdown).map(region => [region.begin + 1, region.end + 1] as const)
  for (const { node, start, end, line } of blocks) {
    if ((start ?? 0) < frontmatter) continue
    if (node.type === 'heading') result.push({ heading: node, blocks: [], parts: [] })
    if (node.type === 'code' || regionLines.some(([begin, regionEnd]) => line >= begin && line <= regionEnd)) continue
    result.at(-1)?.blocks.push(markdown.slice(start, end))
    result.at(-1)?.parts.push(...blockParts(markdown, node, start, end))
  }
  return result
}

/**
 * The parts of one top-level block for the block format: a list's items and a table's rows, each on its own, so adding
 * an item or a row leaves the others' hashes as they were; any other block whole.
 * @param markdown - the text the node's offsets index.
 * @param node - the block.
 * @param start - its start offset.
 * @param end - its end offset.
 * @returns the parts' text.
 */
function blockParts(markdown: string, node: RootContent, start: number | undefined, end: number | undefined): string[] {
  if (node.type === 'list' || node.type === 'table') {
    const children = node.children.map(child => [child.position?.start.offset, child.position?.end.offset] as const)
    if (children.length > 0 && children.every(([from, to]) => from !== undefined && to !== undefined)) {
      return children.map(([from, to]) => markdown.slice(from, to))
    }
  }
  return [markdown.slice(start, end)]
}

/**
 * Sections of one normalized side, reusing its authored parse whenever normalization provably keeps the node layout.
 * The block format reads the offsets of lists' items and tables' rows, which moving the top-level nodes does not move,
 * so it reuses a parse only of text that normalization left unchanged.
 */
function sideSections(
  markdown: string,
  normalized: TranslationLinkNormalization,
  tree: Nodes | undefined,
  format: TranslationPairingRecordFormat,
): Section[] {
  if (tree !== undefined && normalized.content === markdown) return sections(markdown, topLevelBlocks(tree))
  if (format === 'blocks') return sections(normalized.content, topLevelBlocks(parseTranslationMarkdown(normalized.content)))
  const moved = tree === undefined ? undefined : normalizedTopLevelBlocks(markdown, tree, normalized.edits)
  return sections(normalized.content, moved ?? topLevelBlocks(parseTranslationMarkdown(normalized.content)))
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section'
}

function sectionHash(blocks: string[]): string {
  return createHash('sha256').update(blocks.join('\n')).digest('hex').slice(0, 16)
}

/** One hash per block, sorted. */
function blockHashes(blocks: readonly string[]): string[] {
  return blocks.map(block => createHash('sha256').update(block).digest('hex').slice(0, 16)).sort()
}

/**
 * Compute the record for one pair's current contents.
 *
 * Both sides are split at every heading; section `i` of one side corresponds
 * to section `i` of the other. Each side's hash covers its top-level blocks
 * except fenced code blocks and generated regions, which the pairing gate
 * requires to be identical on both sides. A section with no remaining blocks
 * has no entry. Keys are the English heading-slug paths, with `~2`, `~3`, …
 * suffixes on repeats.
 *
 * @param paths - Pair paths used to resolve each side's relative links.
 * @param en - English document text.
 * @param zh - Chinese document text.
 * @param context - Link-resolution inputs for both sides.
 * @param trees - Optional GFM parses of the exact English and Chinese inputs; changed normalized text
 *   is parsed again only when {@link normalizedTopLevelBlocks} cannot place its nodes.
 * @param format - One hash per section and side, or one per block (a list's items and a table's rows each count as one).
 * @returns Entries in document order.
 * @throws Error when the two sides have different heading counts or malformed generated regions.
 */
export function computeTranslationPairingRecord(
  paths: TranslationPairPaths,
  en: string,
  zh: string,
  context: TranslationPairingRecordContext,
  trees?: { readonly en: Nodes; readonly zh: Nodes },
  format: TranslationPairingRecordFormat = 'sections',
): TranslationPairingRecord {
  const normalizedEn = normalizeTranslationMarkdownLinkEdits(en, { ...context, sourcePath: paths.source }, [], trees?.en)
  const normalizedZh = normalizeTranslationMarkdownLinkEdits(zh, { ...context, sourcePath: paths.zh }, [], trees?.zh)
  const enSections = sideSections(en, normalizedEn, trees?.en, format)
  const zhSections = sideSections(zh, normalizedZh, trees?.zh, format)
  if (enSections.length !== zhSections.length) {
    throw new Error(`${paths.source} has ${enSections.length - 1} heading(s) but ${paths.zh} has ${zhSections.length - 1}`)
  }
  const record = new Map<string, TranslationRecordEntry>()
  const ancestors: { depth: number; slug: string }[] = []
  const keys = new Set<string>()
  for (const [index, enSection] of enSections.entries()) {
    const zhSection = zhSections[index]
    if (zhSection === undefined) throw new Error('section alignment lost its counterpart')
    let path = '/'
    if (enSection.heading !== undefined) {
      const depth = enSection.heading.depth
      while ((ancestors.at(-1)?.depth ?? 0) >= depth) ancestors.pop()
      ancestors.push({ depth, slug: slug(headingText(enSection.heading)) })
      path = `/${ancestors.map(ancestor => ancestor.slug).join('/')}`
    }
    let key = path
    for (let repeat = 2; keys.has(key); repeat++) key = `${path}~${repeat}`
    keys.add(key)
    if (enSection.blocks.length === 0 && zhSection.blocks.length === 0) continue
    record.set(key, format === 'blocks'
      ? { en: blockHashes(enSection.parts), zh: blockHashes(zhSection.parts) }
      : { en: sectionHash(enSection.blocks), zh: sectionHash(zhSection.blocks) })
  }
  return record
}

/**
 * Parse a consistency record, in either format; each entry is read in its own.
 *
 * @param content - Complete sidecar text.
 * @returns Entries in file order, or `undefined` for malformed or duplicate entries.
 */
export function parseTranslationPairingRecord(content: string): TranslationPairingRecord | undefined {
  const record = new Map<string, TranslationRecordEntry>()
  const lines = content.split('\n').filter(line => line !== '' && !line.startsWith('#'))
  let index = 0
  /**
   * Read one side of the entry at the cursor, and move past it.
   * @param side - the side expected.
   * @returns its hash, its block hashes, or undefined when the lines are not that side.
   */
  const readSide = (side: 'en' | 'zh'): string | string[] | undefined => {
    const line = lines[index] ?? ''
    const single = HASH_LINE.exec(line)
    if (single !== null) {
      index += 1
      return single[1] === side ? single[2] : undefined
    }
    const opened = SIDE_LINE.exec(line)
    if (opened === null || opened[1] !== side) return undefined
    index += 1
    const hashes: string[] = []
    if (opened[2] !== undefined) return hashes
    for (let item = ITEM_LINE.exec(lines[index] ?? ''); item !== null; item = ITEM_LINE.exec(lines[index] ?? '')) {
      hashes.push(item[1] ?? '')
      index += 1
    }
    // An open list holds at least one hash, and its hashes are sorted, as the renderer writes them.
    return hashes.length > 0 && hashes.every((hash, at) => at === 0 || (hashes[at - 1] ?? '') <= hash) ? hashes : undefined
  }
  while (index < lines.length) {
    const key = KEY_LINE.exec(lines[index] ?? '')?.[1]
    if (key === undefined || record.has(key)) return undefined
    index += 1
    const en = readSide('en')
    const zh = readSide('zh')
    if (en === undefined || zh === undefined || typeof en !== typeof zh) return undefined
    record.set(key, typeof en === 'string' && typeof zh === 'string' ? { en, zh } : { en: en as string[], zh: zh as string[] })
  }
  return record
}

/**
 * Render the canonical consistency record for a pair.
 *
 * @param paths - Pair paths written into the recovery command.
 * @param record - Confirmed section hashes.
 * @returns Canonical YAML text with exactly one trailing newline.
 */
export function renderTranslationPairingRecord(paths: TranslationPairPaths, record: TranslationPairingRecord): string {
  const header = translationPairingRecordFormat(record) === 'blocks'
    ? [
      `# Bilingual-pair consistency record for ${basename(paths.source)} (docs/i18n/README.md): per heading`,
      '# section, a hash of each English and Chinese block (a paragraph, a list item, a table row) outside',
      '# code blocks and generated regions, sorted, so that edits of different blocks merge line by line.',
    ]
    : [
      `# Bilingual-pair consistency record for ${basename(paths.source)} (docs/i18n/README.md): per heading`,
      '# section, a hash of its English and Chinese blocks outside code blocks and generated regions.',
    ]
  return [
    ...header,
    '# After editing either side, bring the other along and re-record with:',
    `#   pnpm run verify-translation-pairing --write ${paths.source}`,
    ...[...record].flatMap(([key, entry]) => translationRecordEntryLines(key, entry)),
    '',
  ].join('\n')
}

/**
 * The lines of one section's entry, in its format.
 * @param key - the section's key.
 * @param entry - its hashes.
 * @returns the record lines.
 */
export function translationRecordEntryLines(key: string, entry: TranslationRecordEntry): string[] {
  if (!isBlockEntry(entry)) return [`${key}:`, `  en: ${entry.en}`, `  zh: ${entry.zh}`]
  const side = (name: 'en' | 'zh', hashes: readonly string[]): string[] => hashes.length === 0
    ? [`  ${name}: []`]
    : [`  ${name}:`, ...[...hashes].sort().map(hash => `    - ${hash}`)]
  return [`${key}:`, ...side('en', entry.en), ...side('zh', entry.zh)]
}

/**
 * Whether two entries hold the same hashes, in the same format.
 * @param a - the first entry.
 * @param b - the second entry.
 * @returns true when equal; a block entry's hashes compare as sorted lists.
 */
export function sameTranslationRecordEntry(a: TranslationRecordEntry, b: TranslationRecordEntry): boolean {
  return sameSide(a.en, b.en) && sameSide(a.zh, b.zh)
}

/**
 * Whether one side's hashes are the same: one section hash, or the same block hashes in any order.
 * @param a - the first side.
 * @param b - the second side.
 * @returns true when equal and of one format.
 */
function sameSide(a: string | readonly string[], b: string | readonly string[]): boolean {
  if (typeof a === 'string' || typeof b === 'string') return a === b
  const [x, y] = [[...a].sort(), [...b].sort()]
  return x.length === y.length && x.every((hash, at) => hash === y[at])
}

/** A record whose section-format entries that still verify are now in the block format. */
export interface TranslationBlockConversion {
  /** The record: converted sections as blocks, every other entry exactly as it was, in the recorded order. */
  readonly record: TranslationPairingRecord
  /** The section-format keys whose hashes match today's text, now in the block format. */
  readonly converted: readonly string[]
  /** The section-format keys whose hashes do not match today's text, or whose section is gone, left as they were. */
  readonly stale: readonly string[]
}

/**
 * Move a record's section-format entries to the block format, only where the recorded section hashes still match
 * today's text. Such a section was confirmed as it stands, so its block hashes confirm nothing new; a section that does
 * not match, or no longer exists, keeps its entry, and a section the record lacks is not added.
 * @param recorded - the confirmed record.
 * @param sectionsNow - today's text, computed in the section format.
 * @param blocksNow - today's text, computed in the block format.
 * @returns the converted record and which keys converted or stayed.
 */
export function convertVerifiedSectionsToBlocks(
  recorded: TranslationPairingRecord,
  sectionsNow: TranslationPairingRecord,
  blocksNow: TranslationPairingRecord,
): TranslationBlockConversion {
  const record = new Map<string, TranslationRecordEntry>()
  const converted: string[] = []
  const stale: string[] = []
  for (const [key, entry] of recorded) {
    const now = sectionsNow.get(key)
    const blocks = blocksNow.get(key)
    if (isBlockEntry(entry)) {
      record.set(key, entry)
    } else if (now !== undefined && blocks !== undefined && sameTranslationRecordEntry(entry, now)) {
      record.set(key, blocks)
      converted.push(key)
    } else {
      record.set(key, entry)
      stale.push(key)
    }
  }
  return { record, converted, stale }
}

/**
 * Describe how a current record differs from the confirmed one.
 *
 * @param recorded - Confirmed record.
 * @param current - Record computed from current contents.
 * @returns One message per changed, added, or removed section; empty when equal.
 */
export function translationPairingRecordDiff(
  recorded: TranslationPairingRecord,
  current: TranslationPairingRecord,
): string[] {
  const out: string[] = []
  for (const [key, hashes] of current) {
    const confirmed = recorded.get(key)
    if (confirmed === undefined) {
      out.push(`section ${key} has unconfirmed translated content`)
      continue
    }
    const sides = (['en', 'zh'] as const).filter(side => !sameSide(confirmed[side], hashes[side]))
    if (sides.length > 0) out.push(`section ${key} changed since confirmation (${sides.join(', ')})`)
  }
  for (const key of recorded.keys()) {
    if (!current.has(key)) out.push(`section ${key} is recorded but no longer has translated content`)
  }
  return out
}
