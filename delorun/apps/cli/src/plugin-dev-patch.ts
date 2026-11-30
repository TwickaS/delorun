/**
 * The part of the profile patch `delorun plugin dev` owns: its entry of upstream's HMR row, which lists the folders it
 * watches, and the rule for which changes of a folder it builds. `plugin dev` edits the entry; the unreviewed watcher of
 * the home process reads it, so that a folder `plugin dev` builds loads once per edit, with the build's output.
 */
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { PROFILE_PATCH_FILENAME } from '@deepseek-ai/dsh-app-boot'
import { isMap, isScalar, isSeq, parseDocument, type Document, type YAMLMap, type YAMLSeq } from 'yaml'

/** The id of upstream's HMR row, which `@deepseek-ai/dsh-base` inserts with `root: []`. */
export const HMR_ROW = 'hmr'

/** The comment that marks the profile patch's entry `plugin dev` owns. */
export const DEV_MARKER = ' delorun plugin dev: the folders it watches; it removes this entry when it ends'

/**
 * Whether a patch entry is the one `plugin dev` owns.
 * @param item - a top-level entry of the profile patch.
 * @returns true for a mapping with the HMR row's id and the marker comment.
 */
export function isDevEntry(item: unknown): item is YAMLMap {
  return isMap(item) && item.get('id') === HMR_ROW && (item.commentBefore ?? '').includes(DEV_MARKER.trim())
}

/**
 * Parse the profile patch as a YAML document whose contents are a sequence.
 * @param text - the patch file's text.
 * @param path - the file, for the refusal.
 * @returns the document and its list of patches.
 * @throws {Error} when the text is not YAML or its contents are not a sequence.
 */
export function patchList(text: string, path: string): { readonly document: Document, readonly list: YAMLSeq } {
  const parsed = parseDocument(text)
  // A file of comments alone holds no list yet; the comments stay above the one added.
  const document = parsed.contents === null && parsed.errors.length === 0 ? parseDocument(`${text}${text.endsWith('\n') || text === '' ? '' : '\n'}[]\n`) : parsed
  if (document.errors[0] !== undefined) throw new Error(`${path} is not YAML: ${document.errors[0].message}`)
  const list = document.contents
  if (!isSeq(list)) throw new Error(`${path} is not a YAML list of patches`)
  return { document, list }
}

/**
 * The folders the owned entry's `root` lists.
 * @param entry - the owned entry.
 * @returns the folders.
 */
export function rootsOf(entry: YAMLMap): string[] {
  const root = entry.getIn(['config', 'root'])
  return isSeq(root) ? root.items.flatMap(item => isScalar(item) && typeof item.value === 'string' ? [item.value] : []) : []
}

/**
 * Whether a changed path, relative to the folder, is a source change that needs a build.
 * @param name - the path a watch event names, relative to the folder.
 * @returns true for a path under `src/`.
 */
export function isSourceChange(name: string | null): boolean {
  return name !== null && name.split(/[\\/]/)[0] === 'src'
}

/**
 * Whether a package's manifest has a build script, which `plugin dev` runs after each change under `src/`.
 * @param manifest - the parsed `package.json`.
 * @returns true when `scripts.build` is a string.
 */
export function hasBuildScript(manifest: unknown): boolean {
  const scripts = typeof manifest === 'object' && manifest !== null ? (manifest as Record<string, unknown>)['scripts'] : undefined
  return typeof scripts === 'object' && scripts !== null && typeof (scripts as Record<string, unknown>)['build'] === 'string'
}

/**
 * Whether `plugin dev` builds a folder's changes under `src/` for a profile: it runs for the folder, so its entry of the
 * profile patch lists the folder, and the folder's package has a build script. Such a change alone changes nothing the
 * plugin loads; the build that follows writes what does.
 * @param profileDir - the profile's directory.
 * @param folder - the plugin's folder.
 * @returns true when both hold; false when either does not, or the patch or the package cannot be read.
 */
export function devBuildsSource(profileDir: string, folder: string): boolean {
  try {
    const owned = patchList(readFileSync(join(profileDir, PROFILE_PATCH_FILENAME), 'utf8'), PROFILE_PATCH_FILENAME).list.items.find(isDevEntry)
    // `plugin dev` lists the folder by its real path.
    const real = realpathSync(folder)
    if (owned === undefined || !rootsOf(owned).includes(real)) return false
    return hasBuildScript(JSON.parse(readFileSync(join(real, 'package.json'), 'utf8')))
  } catch {
    // A patch or a package that cannot be read leaves every change to load, as without `plugin dev`.
    return false
  }
}
