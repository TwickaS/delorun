/**
 * The checks of a release's packs once a home installed them: whether the installs ended, from the studio's install
 * list, and whether each pack's bundle and the rows its patch inserts are loaded, from the plugin manager. The shake
 * test's `packs` scenario runs them.
 *
 * @module @delorun/release/installed-smoke/packs
 */
import type { BundleView, PluginView, QueueItem } from './wire.ts'

/** Install list states of an item that is still working; the Host drops a finished item from the list at its reload. */
const WORKING_STATES = new Set(['queued', 'downloading', 'verifying', 'installing', 'needs-reload'])

/**
 * Whether the installs of the packs have ended, from the install list: none of them is still working.
 * @param packs - the pack names.
 * @param queue - the list's items.
 * @returns `working` with the items still working, or `ended` with the items that failed or were cancelled.
 */
export function installsState(packs: readonly string[], queue: readonly QueueItem[]): { readonly kind: 'working' | 'ended', readonly items: readonly QueueItem[] } {
  const ours = queue.filter(item => packs.includes(item.key))
  const working = ours.filter(item => WORKING_STATES.has(item.state))
  if (working.length > 0) return { kind: 'working', items: working }
  return { kind: 'ended', items: ours.filter(item => item.state !== 'ready') }
}

/**
 * The problems of the packs' bundles and loader entries after the installs: each pack must be an installed, enabled
 * bundle without an error, every row its patch inserts must have a live loader entry, and every enabled entry among
 * them must be active with no diagnostic.
 * @param packs - the pack names.
 * @param bundles - `pluginManager/listBundles`'s answer.
 * @param plugins - `pluginManager/listPlugins`'s answer.
 * @returns one line per problem; empty when every pack is loaded.
 */
export function loadProblems(packs: readonly string[], bundles: readonly BundleView[], plugins: readonly PluginView[]): string[] {
  const problems: string[] = []
  for (const name of packs) {
    const bundle = bundles.find(candidate => candidate.name === name)
    if (bundle === undefined) {
      problems.push(`${name}: the plugin manager lists no such bundle`)
      continue
    }
    if (!bundle.installed || !bundle.enabled) problems.push(`${name}: installed ${String(bundle.installed)}, enabled ${String(bundle.enabled)}`)
    if (bundle.error !== undefined) problems.push(`${name}: ${JSON.stringify(bundle.error)}`)
    if (bundle.rows.length === 0) problems.push(`${name}: its patch inserts no rows`)
    for (const row of bundle.rows) {
      const entry = row.entryId === undefined ? undefined : plugins.find(plugin => plugin.entryId === row.entryId)
      if (entry === undefined) problems.push(`${name}: row ${row.rowId} (${row.moduleName}) has no live loader entry`)
      else if (entry.enabled && (entry.fiberPhase !== 'active' || entry.diagnostic !== undefined)) problems.push(`${name}: row ${row.rowId} (${row.moduleName}) is ${String(entry.fiberPhase)}${entry.diagnostic === undefined ? '' : `: ${entry.diagnostic}`}`)
    }
  }
  return problems
}
