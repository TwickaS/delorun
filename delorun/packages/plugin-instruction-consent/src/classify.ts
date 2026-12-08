/**
 * The instruction-layer classifier of `@delorun/plugin-instruction-consent`, free
 * of Cordis: it decides whether one write target is an instruction-layer file
 * — a skill, a preset or an instruction file (`AGENTS.md`, `CLAUDE.md` and the
 * loader's other default names), the glossary's definition — and builds the
 * note that names the effect and carries the diff. A target that classifies as
 * none of the three is no instruction-layer file, and the review that consults
 * this module answers `undefined`, so the mutation runs exactly as upstream
 * runs it.
 *
 * The classifier compares the target against the locations the harness reads
 * instructions from — the instruction loader's own file names, the skill
 * provider's own roots and directory names, and the composition files the
 * profile launcher reads — never a restatement of them. Every path, target and
 * root alike, resolves to the nearest existing ancestor's real path plus the
 * missing tail, the resolution `@deepseek-ai/dsh-fs-local` uses for its target
 * key. A target lies at or below a root when one of the target's existing
 * ancestors is the root's existing part by device and inode and the remaining
 * names begin with the root's missing tail, so links, letter case, Unicode
 * normalization, short names and hard links resolve to one identity. Only a
 * missing tail and the name rules compare text, folding letter case when the
 * directory holding the name sits on a case-insensitive volume, which a probe
 * of that directory decides; the platform decides nothing.
 *
 * The classification reads the filesystem when the review runs. A link
 * created or swapped between the review and the write is outside what one
 * review can see.
 *
 * @module @delorun/plugin-instruction-consent/classify
 */
import { type BigIntStats, lstatSync, opendirSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import { DEFAULT_INSTRUCTION_FILE_NAMES } from '@deepseek-ai/dsh-agent-instructions/config'
import { resolveAgentsHome, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { HOME_SKILL_DIR, PROJECT_SKILL_DIRS } from '@deepseek-ai/dsh-skill-filesystem/skill-dirs'
import type { WriteConsentDiff } from '@deepseek-ai/dsh-tool-fs'

/**
 * The file names the workspace instruction loader reads as instructions by default: `AGENTS.md`, `CLAUDE.md` and
 * their local overlays. The loader's own exported list is the source, so a default the loader adds is a name this
 * classifier covers without another edit.
 */
export const INSTRUCTION_FILE_NAMES: readonly string[] = DEFAULT_INSTRUCTION_FILE_NAMES

/**
 * The project-scope skill directories the skill provider reads, below a project root. The provider's own exported
 * list is the source, so the classifier and the loader cannot disagree about where a project skill lives.
 */
export const PROJECT_SKILLS_DIRS: readonly string[] = PROJECT_SKILL_DIRS

/** The most directories one {@link createCaseProbe} remembers before it forgets them all and probes again. */
const CASE_PROBE_CACHE_LIMIT = 256

/**
 * The composition layer a patch file belongs to, in the order the profile launcher applies them: a selected bundle's
 * declared patch file, the profile's own `cordis.patch.yml`, or the home's `cordis.patch.yml`.
 */
export type CompositionLayer = 'bundle' | 'profile' | 'home'

/** One composition file the profile launcher reads: the presets, plugins and their instruction text it declares. */
export interface CompositionFile {
  /** The absolute path the launcher reads. */
  readonly path: string
  /** The layer the file supplies. */
  readonly layer: CompositionLayer
}

/** One classified instruction-layer target. */
export type InstructionLayerTarget =
  | { readonly kind: 'skill'; readonly root: 'home' | 'shared' | 'project' | 'custom' }
  | { readonly kind: 'preset'; readonly layer: CompositionLayer }
  | { readonly kind: 'instructions'; readonly scope: 'global' | 'folder' }

/**
 * Whether the volume holding one existing directory compares names case-insensitively.
 * @param directory - an existing directory, as a real path.
 * @returns true when two spellings that differ only in letter case name the same entry there.
 */
export type CaseProbe = (directory: string) => boolean

/** The harness home and the shared agent root of one resolution. */
export interface Homes {
  /** The harness home (`DSH_HOME`). */
  readonly dshHome: string
  /** The shared agent root (`DSH_AGENTS_HOME`). */
  readonly agentsHome: string
}

/** The environment the homes resolve from, the roots the mounted loaders name, and the case-sensitivity probe. */
export interface ClassifyOptions {
  /** The environment read for `DSH_HOME` and `DSH_AGENTS_HOME`; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /**
   * Homes the loaders resolved earlier — the instruction loader resolves its homes once, when it mounts — which count
   * beside the homes `env` resolves to now.
   */
  readonly homes?: readonly Homes[]
  /**
   * The skill roots the mounted providers resolve without a workspace (`ctx.skills.configuredRoots()`), so a
   * deployment's own skill directory — a `customSkillDirs` entry, say — classifies as a skill. Omitted, the default
   * stores and the project directories alone count.
   */
  readonly skillRoots?: readonly string[]
  /** The composition files the profile launcher reads; omitted, no file classifies as a preset. */
  readonly compositionFiles?: readonly CompositionFile[]
  /**
   * The case-sensitivity probe; defaults to {@link probeCaseInsensitive}, uncached. A long-lived caller passes one
   * {@link createCaseProbe} so each directory is probed once.
   */
  readonly caseInsensitive?: CaseProbe
}

/** One existing path component by real path and identity. */
interface Node {
  readonly path: string
  readonly dev: bigint
  readonly ino: bigint
}

/** One resolved path: its existing part, the names below it that do not exist, and whether those names fold case. */
interface Location {
  /** The existing real ancestors, the nearest first and the filesystem root last. */
  readonly chain: readonly [Node, ...Node[]]
  /** The missing names below `chain[0]`, outermost first. */
  readonly tail: readonly string[]
  /** Whether the directory that holds the first name below the existing part folds letter case. */
  readonly fold: boolean
}

/** One textual spelling of the target, for the name rules. */
interface Spelling {
  readonly path: string
  readonly fold: boolean
}

/** The resolved forms of one target. */
interface Target {
  /** The locations a write reaches: through a final link, and at the link itself when the last name is one. */
  readonly locations: readonly Location[]
  /** The spellings the name rules read: each location's path and the path as given. */
  readonly spellings: readonly Spelling[]
}

/**
 * Classify one write target as an instruction-layer file.
 * @param path - the target path, absolute as the consent seam resolves it; a path that is not absolute (a remote
 *   backend's display path) meets only the name rules, as spelled, without case folding.
 * @param options - the environment and earlier homes, the roots the mounted loaders name, and the case probe.
 * @returns the target's kind and scope, or undefined when the target is no
 *   instruction-layer file and its write needs no consent.
 * @throws the filesystem error when a path or root cannot be resolved for a reason other than absence (a link loop,
 *   a denied search permission); the consent seam then refuses the write, which the local backend cannot commit
 *   either.
 */
export function classifyTarget(path: string, options: ClassifyOptions = {}): InstructionLayerTarget | undefined {
  if (path === '') return undefined
  const env = options.env ?? process.env
  const probe = options.caseInsensitive ?? probeCaseInsensitive
  const locate = (candidate: string): Location => locatePath(candidate, probe)
  const target = resolveTarget(path, probe)
  const homes = [{ dshHome: resolveDshHome(undefined, env), agentsHome: resolveAgentsHome(undefined, env) }, ...options.homes ?? []]
  const skill = classifySkill(target, homes, options.skillRoots ?? [], locate)
  if (skill !== undefined) return skill
  const composition = (options.compositionFiles ?? []).find(file => matches(locate(file.path), target, 'same'))
  if (composition !== undefined) return { kind: 'preset', layer: composition.layer }
  return classifyInstructions(target, homes, locate)
}

/**
 * Classify a skill target: a file below the skill store of the harness home or of the shared agent root (the
 * provider's `HOME_SKILL_DIR` in each), below a project's `.dsh/skills` or `.agents/skills` directory, or below a
 * configured skill root — the roots the skill provider reads.
 * @param target - the resolved target.
 * @param homes - each resolution of the harness home and the shared agent root.
 * @param configuredRoots - the roots the mounted providers resolved from their configuration.
 * @param locate - resolves one root.
 * @returns the skill target with the root it sits in, or undefined.
 */
function classifySkill(
  target: Target,
  homes: readonly Homes[],
  configuredRoots: readonly string[],
  locate: (path: string) => Location,
): InstructionLayerTarget | undefined {
  if (homes.some(home => matches(locate(join(home.dshHome, HOME_SKILL_DIR)), target, 'inside'))) return { kind: 'skill', root: 'home' }
  if (homes.some(home => matches(locate(join(home.agentsHome, HOME_SKILL_DIR)), target, 'inside'))) return { kind: 'skill', root: 'shared' }
  const project = target.spellings.some(spelling => PROJECT_SKILLS_DIRS.some(directory => hasSegments(spelling, directory.split('/'))))
  if (project) return { kind: 'skill', root: 'project' }
  if (configuredRoots.some(root => matches(locate(root), target, 'inside'))) return { kind: 'skill', root: 'custom' }
  return undefined
}

/**
 * Classify an instruction file target. A file with a name the workspace instruction loader reads by default directly in
 * a home, or the file such a path resolves to wherever it lives, is the user-global instruction file whose text loads
 * in every future chat (the loader reads the home's `AGENTS.md`). Any other file with one of those names is a folder's
 * standing instructions, which load in every future chat that works in that folder.
 * @param target - the resolved target.
 * @param homes - each resolution of the harness home and the shared agent root.
 * @param locate - resolves one home file.
 * @returns the instructions target with its scope, or undefined.
 */
function classifyInstructions(
  target: Target,
  homes: readonly Homes[],
  locate: (path: string) => Location,
): InstructionLayerTarget | undefined {
  const homeFiles = homes.flatMap(home => [home.dshHome, home.agentsHome]).flatMap(home => INSTRUCTION_FILE_NAMES.map(name => join(home, name)))
  if (homeFiles.some(file => matches(locate(file), target, 'same'))) return { kind: 'instructions', scope: 'global' }
  const named = target.spellings.some(spelling => INSTRUCTION_FILE_NAMES.some(name => equal(name, basename(spelling.path), spelling.fold)))
  return named ? { kind: 'instructions', scope: 'folder' } : undefined
}

/**
 * Build the review note for one classified target: the sentence that names the
 * instruction-layer effect of that scope, and the tool's diff verbatim, so the
 * person sees exactly what would be written before they allow it.
 * @param target - the classification of the target.
 * @param diff - the tool's diff representation, omitted when the tool carries none.
 * @param places - for a composition file, where the edit lands ({@link editPlaces}).
 * @returns the note the approval ask shows.
 */
export function reviewNote(target: InstructionLayerTarget, diff?: WriteConsentDiff, places: readonly string[] = []): string {
  return `${effectText(target, places)} Nothing is written until you allow it. The diff, verbatim:\n${diffText(diff)}`
}

/**
 * The effect sentence of one target: what loads, and in which future chats.
 * @param target - the classification of the target.
 * @param places - for a composition file, where the edit lands ({@link editPlaces}); ignored for other targets.
 * @returns the sentence, ending with a full stop.
 */
export function effectText(target: InstructionLayerTarget, places: readonly string[] = []): string {
  switch (target.kind) {
    case 'skill':
      // A custom root is a directory a deployment configured for its skill provider, so its files load like any other
      // skill's: in every future chat, not in one project's.
      return target.root === 'project'
        ? 'A model-authored write to a skill of this project: its instructions load in every future chat in this project.'
        : 'A model-authored write to a skill: its instructions load in every future chat.'
    case 'preset':
      return presetEffectText(target.layer, places)
    case 'instructions':
      return target.scope === 'global'
        ? 'A model-authored write to the home AGENTS.md: these instructions load in every future chat.'
        : 'A model-authored write to AGENTS.md: these instructions load in every future chat that works in this folder.'
  }
}

/**
 * The effect sentence of a composition file, by the layer it supplies. A composition file declares which plugins load
 * and with what settings (a model provider, a permission preset, a plugin's options), so the sentence names the rows and
 * settings an edit changes when they can be read from the edit, and otherwise what the file holds.
 * @param layer - the composition layer.
 * @param places - where the edit lands ({@link editPlaces}); empty when that cannot be read.
 * @returns the sentence, ending with a full stop.
 */
function presetEffectText(layer: CompositionLayer, places: readonly string[]): string {
  const [file, chats] = COMPOSITION_FILE_WORDS[layer]
  if (places.length === 0) return `A model-authored write to ${file}, which declares the plugins that load and their settings: the change loads in every future chat ${chats}.`
  const named = places.slice(0, MAX_PLACES)
  const others = places.length - named.length
  // A dropped place may be the one that matters, so the sentence says how many it did not name.
  const rest = others === 0 ? '' : `; and ${String(others)} other ${others === 1 ? 'place' : 'places'}`
  return `A model-authored write to ${file} that changes ${named.join('; ')}${rest}: the change loads in every future chat ${chats}.`
}

/** Each composition layer's file, and the chats its rows load in. */
const COMPOSITION_FILE_WORDS: Readonly<Record<CompositionLayer, readonly [string, string]>> = {
  bundle: ['a bundle\'s composition file', 'of every profile that selects the bundle'],
  profile: ['this profile\'s settings (its cordis.patch.yml)', 'of this profile'],
  home: ['the home\'s settings (the home\'s cordis.patch.yml)', 'of every profile'],
}

/**
 * The text a composition file would hold after an edit, from the file's text before it and the tool's diff: a whole
 * new text as it is; an `edit`'s old and new texts where the old text occurs once; an `apply_patch`'s update hunks
 * where each one's old lines occur once.
 * @param before - the file's text before the edit; empty for a new file.
 * @param diff - the tool's diff representation.
 * @returns the text after the edit, or undefined when the diff cannot be placed in the file.
 */
export function editedText(before: string, diff: WriteConsentDiff | undefined): string | undefined {
  if (diff === undefined) return undefined
  if (typeof diff !== 'string') return diff.old === null ? diff.new : replaceOnce(before, diff.old, diff.new)
  let text: string | undefined = before
  for (const [old, next] of patchHunks(diff)) {
    text = replaceOnce(text, old, next)
    if (text === undefined) return undefined
  }
  return text === before ? undefined : text
}

function replaceOnce(text: string, old: string, next: string): string | undefined {
  if (old === '') return undefined
  const at = text.indexOf(old)
  if (at < 0 || text.indexOf(old, at + 1) >= 0) return undefined
  return `${text.slice(0, at)}${next}${text.slice(at + old.length)}`
}

/** The update hunks of an `apply_patch` input, each as its old and new text; added and deleted files have none. */
function patchHunks(patch: string): Array<readonly [string, string]> {
  const hunks: Array<readonly [string, string]> = []
  let old: string[] = []
  let next: string[] = []
  let updating = false
  const flush = (): void => {
    if (old.length > 0 || next.length > 0) hunks.push([old.join('\n'), next.join('\n')])
    old = []
    next = []
  }
  for (const line of patch.split('\n')) {
    if (line.startsWith('*** ')) {
      flush()
      if (line.startsWith('*** Update File: ')) updating = true
      else if (!line.startsWith('*** Move to: ') && !line.startsWith('*** End of File')) updating = false
      continue
    }
    if (!updating) continue
    if (line === '@@' || line.startsWith('@@ ')) { flush(); continue }
    if (line.startsWith('-') || line.startsWith(' ')) old.push(line.slice(1))
    if (line.startsWith('+') || line.startsWith(' ')) next.push(line.slice(1))
  }
  flush()
  return hunks
}

/** What well-known rows of a profile patch hold, in plain words, for the effect sentence. */
const ROW_WORDS: Readonly<Record<string, string>> = {
  'llm-pi-ai': 'the model providers',
  'llm-deepseek': 'the DeepSeek provider',
  'agent-default-model': 'the model new chats start on',
  permission: 'the permission presets',
  approval: 'the approval policy',
}

/**
 * Where in a composition file an edit lands, read from the file's text: for each line the edit adds, changes or
 * removes, the keys that enclose it, up to the row (`- id: <row>`) it belongs to. Text that is not an indented YAML patch list names
 * nothing, and the sentence then names the file's effect alone.
 * @param before - the file's text before the edit.
 * @param after - the file's text after it.
 * @returns one phrase per place, such as `the row llm-pi-ai (the model providers), at config › providers › example`,
 *   every distinct one (the sentence names three and counts the rest); empty when nothing can be named.
 */
export function editPlaces(before: string, after: string): string[] {
  const old = before.split('\n')
  const next = after.split('\n')
  const places: string[] = []
  // Added and changed lines are placed in the new text; a line only removed is placed in the old one.
  const { removed, added } = changedLines(old, next)
  const candidates = [...added.map(index => placeOf(next, index)), ...removed.map(index => placeOf(old, index))]
  for (const place of candidates) {
    if (place === undefined) continue
    // A place inside one already named adds nothing.
    if (places.some(known => place === known || place.startsWith(`${known}, at `) || place.startsWith(`${known} › `))) continue
    places.push(place)
  }
  return places
}

/** The most places a sentence names; an edit that changes more is named by its first ones and the count of the rest. */
const MAX_PLACES = 3

/** The longest text whose lines are compared one by one; a longer one is compared as one changed range. */
const MAX_DIFF_LINES = 4000

/**
 * The lines one text has and the other does not, by a longest common subsequence of lines.
 * @param old - the lines before.
 * @param next - the lines after.
 * @returns the indexes of lines removed from `old` and added in `next`, in order.
 */
function changedLines(old: readonly string[], next: readonly string[]): { removed: number[]; added: number[] } {
  let start = 0
  while (start < old.length && start < next.length && old[start] === next[start]) start += 1
  let oldEnd = old.length
  let nextEnd = next.length
  while (oldEnd > start && nextEnd > start && old[oldEnd - 1] === next[nextEnd - 1]) { oldEnd -= 1; nextEnd -= 1 }
  const a = old.slice(start, oldEnd)
  const b = next.slice(start, nextEnd)
  const range = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, at) => from + at)
  if (a.length + b.length > MAX_DIFF_LINES) return { removed: range(start, oldEnd), added: range(start, nextEnd) }
  // lengths[i][j]: the common subsequence of a[i..] and b[j..].
  const lengths = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i]![j] = a[i] === b[j] ? lengths[i + 1]![j + 1]! + 1 : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!)
    }
  }
  const removed: number[] = []
  const added: number[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { i += 1; j += 1 }
    else if (j < b.length && (i === a.length || lengths[i]![j + 1]! >= lengths[i + 1]![j]!)) { added.push(start + j); j += 1 }
    else { removed.push(start + i); i += 1 }
  }
  return { removed, added }
}

/** The enclosing keys of one line, as a phrase, or undefined when the line sits in no row. */
function placeOf(lines: readonly string[], index: number): string | undefined {
  const line = lines[index] ?? ''
  if (line.trim() === '' || line.trim().startsWith('#')) return undefined
  const keys: string[] = []
  let indent = indentOf(line)
  const own = keyOf(line)
  if (own !== undefined) keys.unshift(own)
  for (let at = index - 1; at >= 0 && indent > 0; at--) {
    const above = lines[at] ?? ''
    if (above.trim() === '' || above.trim().startsWith('#')) continue
    const level = indentOf(above)
    if (level >= indent) continue
    indent = level
    const row = /^-\s+id:\s*['"]?([^'"\s#]+)/u.exec(above.trimStart())
    if (level === 0 && row?.[1] !== undefined) return rowPhrase(row[1], keys)
    const key = keyOf(above)
    if (key !== undefined) keys.unshift(key)
  }
  const row = /^-\s+id:\s*['"]?([^'"\s#]+)/u.exec(line)
  return row?.[1] === undefined ? undefined : rowPhrase(row[1], [])
}

function rowPhrase(row: string, keys: readonly string[]): string {
  const words = ROW_WORDS[row]
  const named = `the row ${shortName(row)}${words === undefined ? '' : ` (${words})`}`
  // Row-level keys of the patch list itself are named by the row alone.
  const inside = keys.filter((key, position) => !(position === 0 && (key === 'id' || key === 'name')))
  return inside.length === 0 ? named : `${named}, at ${inside.slice(0, MAX_KEY_DEPTH).map(shortName).join(' › ')}`
}

/** The longest name a place quotes whole: the names come from the model's edit, and the diff below shows them in full. */
const MAX_NAME_LENGTH = 48

/** The deepest key path a place names. */
const MAX_KEY_DEPTH = 6

function shortName(name: string): string {
  return name.length <= MAX_NAME_LENGTH ? name : `${name.slice(0, MAX_NAME_LENGTH)}…`
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length
}

/** A line's key; a list item that names an `id` is keyed by that id, so a model or a row reads by its name. */
function keyOf(line: string): string | undefined {
  const text = line.trimStart()
  const item = /^-\s+id:\s*['"]?([^'"\s#]+)/u.exec(text)
  if (item?.[1] !== undefined) return item[1]
  const match = /^(?:-\s+)?(['"]?)([^'":#\s][^'":#]*?)\1\s*:(?:\s|$)/u.exec(text)
  return match?.[2]
}


/**
 * Render the tool's diff representation verbatim: an `apply_patch` patch as
 * the text it carries, an `edit` as its literal old and new texts, a `write`
 * as the full new content beside the note that the tool does not carry the
 * previous text.
 * @param diff - the tool's diff representation, omitted when the tool carries none.
 * @returns the diff text the note shows.
 */
export function diffText(diff: WriteConsentDiff | undefined): string {
  if (diff === undefined) return '(the tool carries no diff)'
  if (typeof diff === 'string') return diff
  const old = diff.old === null ? '(the write tool does not carry the previous text)' : diff.old
  return `--- old ---\n${old}\n--- new ---\n${diff.new}`
}

/**
 * Resolve one target: where a write reaches through a final link, where the link itself sits when the last name is
 * one, and the spellings the name rules read.
 * @param path - the target path.
 * @param probe - the case-sensitivity probe.
 * @returns the resolved target; a path that is not absolute has no locations and its one spelling compares exactly.
 */
function resolveTarget(path: string, probe: CaseProbe): Target {
  if (!isAbsolute(path)) return { locations: [], spellings: [{ path, fold: false }] }
  const reached = locatePath(path, probe)
  const locations = [reached]
  // A missing tail means the last name does not resolve; a write there replaces the name itself, which `reached` is.
  if (reached.tail.length === 0 && lstatSync(path).isSymbolicLink()) {
    const parent = locatePath(dirname(path), probe)
    locations.push({ ...parent, tail: [...parent.tail, basename(path)] })
  }
  const spellings = locations.map(location => ({ path: locationPath(location), fold: location.fold }))
  return { locations, spellings: [...spellings, { path, fold: reached.fold }] }
}

/**
 * Resolve one absolute path to its existing real ancestors and its missing tail.
 * @param path - an absolute path.
 * @param probe - the case-sensitivity probe, asked about the directory that holds the first missing name.
 * @returns the location.
 * @throws the filesystem error when a component fails to resolve for a reason other than absence.
 */
function locatePath(path: string, probe: CaseProbe): Location {
  const tail: string[] = []
  let current = path
  let real = existingRealPath(current)
  while (real === undefined) {
    /* v8 ignore next -- a POSIX filesystem root always resolves; only an absent Windows drive root does not. */
    if (dirname(current) === current) throw new Error(`no ancestor of "${path}" exists`)
    tail.unshift(basename(current))
    current = dirname(current)
    real = existingRealPath(current)
  }
  const first = lstatSync(real, { bigint: true })
  const chain: [Node, ...Node[]] = [{ path: real, dev: first.dev, ino: first.ino }]
  for (let node = real; dirname(node) !== node;) {
    node = dirname(node)
    const info = lstatSync(node, { bigint: true })
    chain.push({ path: node, dev: info.dev, ino: info.ino })
  }
  return { chain, tail, fold: probe(first.isDirectory() ? real : dirname(real)) }
}

/**
 * The path one location names.
 * @param location - the location.
 * @returns the existing real path joined with the missing tail.
 */
function locationPath(location: Location): string {
  return location.tail.length === 0 ? location.chain[0].path : join(location.chain[0].path, ...location.tail)
}

/**
 * The real path of one path, or undefined when the path or one of its directories does not exist.
 * @param path - an absolute path.
 * @returns the real path, or undefined on `ENOENT` and `ENOTDIR`.
 * @throws the filesystem error for any other failure.
 */
function existingRealPath(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined
    throw error
  }
}

/**
 * Whether one target is the same location as a root, or lies inside it. One of the target's existing ancestors must be
 * the root's existing part by device and inode; the names from there to the target must then begin with the root's
 * missing tail, compared as text that folds case when either side's directory folds.
 * @param root - the resolved root.
 * @param target - the resolved target.
 * @param relation - `'same'` for the root itself, `'inside'` for a path below it.
 * @returns whether one of the target's locations stands in that relation.
 */
function matches(root: Location, target: Target, relation: 'same' | 'inside'): boolean {
  const anchor = root.chain[0]
  return target.locations.some((location) => {
    const index = location.chain.findIndex(node => node.dev === anchor.dev && node.ino === anchor.ino)
    if (index < 0) return false
    const names = [...location.chain.slice(0, index).map(node => basename(node.path)).reverse(), ...location.tail]
    const fold = root.fold || location.fold
    if (!root.tail.every((name, offset) => equal(name, names[offset] ?? '', fold))) return false
    return relation === 'same' ? names.length === root.tail.length : names.length > root.tail.length
  })
}

/**
 * Probe whether the volume holding one existing directory compares names case-insensitively: the first entry of the
 * directory whose name holds an ASCII letter answers by whether its case-flipped spelling names the same inode. A
 * directory without such an entry answers case-insensitive, the answer that asks more often.
 * @param directory - an existing directory, as a real path.
 * @returns true when the case-flipped spelling names the same entry, or when no entry can tell.
 */
export function probeCaseInsensitive(directory: string): boolean {
  const entry = firstLetteredEntry(directory)
  return entry === undefined || flippedIsSame(directory, entry)
}

/**
 * A case-sensitivity probe that remembers each directory's answer, so a long-lived review probes a directory once.
 * It forgets every answer after {@link CASE_PROBE_CACHE_LIMIT} directories and probes again.
 * @returns the remembering probe.
 */
export function createCaseProbe(): CaseProbe {
  const answers = new Map<string, boolean>()
  return (directory) => {
    const known = answers.get(directory)
    if (known !== undefined) return known
    if (answers.size >= CASE_PROBE_CACHE_LIMIT) answers.clear()
    const answer = probeCaseInsensitive(directory)
    answers.set(directory, answer)
    return answer
  }
}

/**
 * The first entry of a directory whose name holds an ASCII letter.
 * @param directory - an existing directory.
 * @returns the entry name, or undefined when no entry has one.
 */
function firstLetteredEntry(directory: string): string | undefined {
  const handle = opendirSync(directory)
  try {
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      if (hasLetter(entry.name)) return entry.name
    }
    return undefined
  } finally {
    handle.closeSync()
  }
}

/**
 * Whether the case-flipped spelling of one entry names the same inode as the entry.
 * @param directory - the directory holding the entry.
 * @param name - the entry name, holding at least one ASCII letter.
 * @returns true when both spellings name one inode on one device.
 */
function flippedIsSame(directory: string, name: string): boolean {
  const original: BigIntStats = lstatSync(join(directory, name), { bigint: true })
  const flipped = lstatSync(join(directory, flipCase(name)), { bigint: true, throwIfNoEntry: false })
  return flipped !== undefined && flipped.dev === original.dev && flipped.ino === original.ino
}

/**
 * Whether a name holds an ASCII letter, the letters whose case every case-insensitive volume folds.
 * @param name - the name.
 * @returns whether flipping its case changes it.
 */
function hasLetter(name: string): boolean {
  return /[A-Za-z]/u.test(name)
}

/**
 * Flip the case of every ASCII letter of a name.
 * @param name - the name.
 * @returns the name with each ASCII letter in the other case.
 */
function flipCase(name: string): string {
  return name.replace(/[A-Za-z]/gu, letter => letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase())
}

/**
 * Whether two names or paths are equal.
 * @param left - one name.
 * @param right - the other name.
 * @param fold - whether the comparison folds letter case.
 * @returns whether they are equal, lower-cased first when folding.
 */
function equal(left: string, right: string, fold: boolean): boolean {
  return fold ? left.toLowerCase() === right.toLowerCase() : left === right
}

/**
 * Whether one spelling holds a run of directory names in order, so
 * `/w/.dsh/skills/x/SKILL.md` holds `['.dsh', 'skills']`.
 * @param spelling - the spelling.
 * @param names - the directory names in order.
 * @returns whether the names appear as consecutive directory segments.
 */
function hasSegments(spelling: Spelling, names: readonly string[]): boolean {
  const parts = spelling.path.split(sep)
  return parts.some((_, index) => names.every((name, offset) => equal(parts[index + offset] ?? '', name, spelling.fold)))
}
