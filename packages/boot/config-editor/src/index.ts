/** Profile-owned configuration edits, serialized with Loader hot reload. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Context, FiberState, Service } from '@deepseek-ai/cordis'
import { entryListSchema, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import yaml from 'js-yaml'
import type { Entry, EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-hmr'
import { composeEntries, loadProfileDirectory, readProfilePatches, reconcileProfilePatches } from '@deepseek-ai/dsh-app-boot'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isMap, isSeq, parseDocument, Scalar, visit } from 'yaml'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Persistent edits to the active profile's plugin configuration. */
    configEditor: ConfigEditor
  }
  interface Events {
    /**
     * An edit was saved to the profile patch and applied: emitted after the profile's lock is released, in the
     * caller's asynchronous context, so a listener can name who made it.
     * @mode emit
     * @param edit - the profile patch id of the entry whose configuration changed.
     */
    'config-editor/edited'(edit: ConfigEdit): void
    /**
     * Admit an edit before it is saved: called under the profile's lock, after the candidate config passed the
     * plugin's schema and before the profile patch is written. A returned reason refuses the edit, which then throws
     * {@link ConfigEditRefusedError} with that reason and leaves the file unchanged.
     * @mode bail
     * @param save - the entry and the complete config the profile patch would hold for it.
     */
    'config-editor/before-save'(save: ConfigSave): string | undefined
  }
}

/** What {@link ConfigEditor.edit} is about to save. */
export interface ConfigSave {
  /** The Loader entry whose configuration changes; its fiber's runtime carries the plugin's Config schema. */
  readonly entry: Entry
  /** The complete config the profile patch would hold for the entry. */
  readonly config: Readonly<Record<string, unknown>>
}

/** An edit a `config-editor/before-save` listener refused; the profile patch is unchanged. */
export class ConfigEditRefusedError extends Error {
  /** @param reason - the listener's reason, which is the message. */
  constructor(reason: string) {
    super(reason)
    this.name = 'ConfigEditRefusedError'
  }
}

/** What {@link ConfigEditor.edit} saved. */
export interface ConfigEdit {
  /** The profile patch id of the entry whose configuration changed. */
  readonly entryId: string
}

function flatten(rows: EntryOptions[]): EntryOptions[] {
  return rows.flatMap(row => [row, ...row.group && Array.isArray(row.config) ? flatten(row.config as EntryOptions[]) : []])
}

/** Persist complete raw configs and apply them through the normal Loader path. */
export class ConfigEditor extends Service {
  static inject = ['loader', 'profileContext']

  constructor(private readonly ownerContext: Context) {
    super(ownerContext, 'configEditor')
  }

  /** The profile patch edited by this service. */
  get documentPath(): string { return this.ownerContext.profileContext.patchPath }

  /** Addressable profile rows; nested Includes have independent configuration ownership.
   * @returns Active entries with unique profile patch ids.
   */
  entries(): Entry[] {
    const candidates = [...this.ownerContext.loader.entries()].filter(entry => entry.parent.tree.ctx.fiber.entry?.id === 'include')
    const counts = new Map<string, number>()
    for (const entry of candidates) counts.set(entry.options.id, (counts.get(entry.options.id) ?? 0) + 1)
    return candidates.filter(entry => counts.get(entry.options.id) === 1)
  }

  /** Read inherited and explicit profile values for the active entries.
   * @returns Detached layer values alongside their Loader entries.
   */
  configuration(): Array<{ entry: Entry; inherited: Record<string, unknown>; override: Record<string, unknown> }> {
    const profile = this.ownerContext.profileContext
    const loaded = loadProfileDirectory('dsh', profile.dir, profile.installAnchor)
    const entries = this.entries()
    // An own config key can replace inherited config even when its value is undefined.
    const overridden = new Set(loaded.patches.filter(patch => patch.insert === undefined && Object.hasOwn(patch, 'config')).map(patch => patch.id))
    const composed = new Map<string, EntryOptions>()
    if (entries.some(entry => !overridden.has(entry.options.id))) {
      for (const row of flatten(composeEntries([...loaded.layers.map(layer => layer.patches), loaded.patches]))) {
        if (!composed.has(row.id)) composed.set(row.id, row)
      }
    }
    return entries.map(entry => ({
      entry,
      inherited: overridden.has(entry.options.id)
        ? this.inherited(entry, loaded)
        : structuredClone((composed.get(entry.options.id)?.config ?? {}) as Record<string, unknown>),
      override: structuredClone((loaded.patches.findLast(
        row => row.id === entry.options.id && row.config !== undefined,
      )?.config ?? {}) as Record<string, unknown>),
    }))
  }

  private inherited(entry: Entry, loaded: ReturnType<typeof loadProfileDirectory>): Record<string, unknown> {
    const patches = loaded.patches.map((patch) => {
      if (patch.id !== entry.options.id || patch.insert !== undefined) return patch
      const rest = { ...patch }; Reflect.deleteProperty(rest, 'config')
      return rest
    })
    const row = flatten(composeEntries([...loaded.layers.map(layer => layer.patches), patches])).find(row => row.id === entry.options.id)
    return structuredClone((row?.config ?? {}) as Record<string, unknown>)
  }

  /** Whether the editor is stopping: its own fiber is unloading or disposed, or the root is unloading for a restart.
   * @returns true while a stop is under way.
   */
  private stopping(): boolean {
    return [this.ownerContext.fiber, this.ownerContext.root.fiber]
      .some(fiber => fiber.state === FiberState.UNLOADING || fiber.state === FiberState.DISPOSED)
  }

  /** Whether a reload that failed may leave the written edit in place: the editor is stopping, the edited entry's plugin
   * was started with the new config, and it reported no failure before the stop. A fiber keeps a startup error after it
   * is disposed, but a failure raised after the stop began is not recorded on it, so that case cannot be told apart.
   * @param entry The edited Loader entry.
   * @param next The raw config the edit wrote.
   * @param effective The entry's effective config before the write.
   * @returns true when the edit should stay written.
   */
  private async keepsOnStop(entry: Entry, next: Record<string, unknown>, effective: unknown): Promise<boolean> {
    if (!this.stopping()) return false
    const fiber = entry.fiber
    // The fiber holds the new raw config, and a start or an accepted update since the write replaced its effective config.
    if (fiber === undefined || !isDeepStrictEqual(fiber.config, next) || fiber.effectiveConfig === effective) return false
    return fiber.await().then(() => true, () => false)
  }

  /** Validate, persist, and reconcile a plugin's next config; ordinary fields keep normal lifecycle rules. A
   * `config-editor/before-save` listener may refuse the edit before anything is written. A saved edit is announced as
   * `config-editor/edited`.
   * @param entry Current Loader entry, also used to detect replacement during the write.
   * @param change Derive a raw config from the current entry and its inherited layer.
   * @returns Fulfillment after Loader reconciliation completes.
   * @throws {ConfigEditRefusedError} when a `config-editor/before-save` listener refuses the edit.
   * @throws {Error} when the app stops before the reload confirms a saved edit; the profile patch keeps the edit.
   */
  async edit(
    entry: Entry,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    const run = async (): Promise<void> => {
      const path = this.documentPath
      await withFileLock(join(this.ownerContext.profileContext.dir, 'package.json'), async () => {
        if (!this.entries().includes(entry) || entry.fiber === undefined) throw new Error('Configuration entry is no longer available')
        const beforePatches = readProfilePatches('dsh', this.ownerContext.profileContext)
        await reconcileProfilePatches(this.ownerContext.root, beforePatches, 'dsh')
        if (!this.entries().includes(entry)) throw new Error('Configuration entry changed during reload')
        const current = structuredClone((entry.options.config ?? {}) as Record<string, unknown>)
        const inherited = this.inherited(entry, loadProfileDirectory('dsh', this.ownerContext.profileContext.dir, this.ownerContext.profileContext.installAnchor))
        const next = change(current, inherited)
        const fiber = entry.fiber
        if (fiber.state !== FiberState.ACTIVE) throw new Error('Configuration plugin is no longer active')
        fiber.resolveConfig(next)
        const refusal = this.ownerContext.bail('config-editor/before-save', { entry, config: next })
        if (refusal !== undefined) throw new ConfigEditRefusedError(refusal)
        let before: string
        try { before = await readFile(path, 'utf8') }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          before = '[]\n'
        }
        const document = parseDocument(before, {
          customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
        })
        if (document.errors[0] !== undefined) throw document.errors[0]
        if (!isSeq(document.contents)) throw new Error('Profile patch must be a YAML sequence')
        document.contents.flow = false
        const index = document.contents.items.findLastIndex((item, index) => isMap(item)
          && document.getIn([index, 'id']) === entry.options.id && !item.has('insert')
          && (!item.has('name') || document.getIn([index, 'name']) === entry.options.name))
        if (isDeepStrictEqual(next, inherited)) {
          for (let index = document.contents.items.length - 1; index >= 0; index--) {
            const row = document.contents.items[index]
            if (!isMap(row) || document.getIn([index, 'id']) !== entry.options.id || row.has('insert')) continue
            row.delete('config')
            if (row.items.length === Number(row.has('id')) + Number(row.has('name'))) document.delete(index)
          }
        } else if (index < 0) document.add(document.createNode({ id: entry.options.id, name: entry.options.name, config: next }))
        else document.setIn([index, 'config'], document.createNode(next))
        visit(document, { Map(_key, node) {
          if (node.items.length !== 1 || typeof node.get('__jsExpr') !== 'string') return
          const expression = new Scalar(node.get('__jsExpr'))
          expression.tag = 'tag:yaml.org,2002:js'
          return expression
        } })
        const profile = this.ownerContext.profileContext
        const loaded = loadProfileDirectory('dsh', profile.dir, profile.installAnchor)
        const patches = readProfilePatches('dsh', profile, { ...loaded, patches: yaml.load(String(document), { schema: entryListSchema }) as PatchOptions[] })
        const effective = flatten(composeEntries([patches])).find(row => row.id === entry.options.id)
        if (!isDeepStrictEqual(effective?.config ?? {}, next)) {
          throw new Error(`Configuration for "${entry.options.id}" is overridden by a home patch or command-line overlay`)
        }
        const effectiveBefore = fiber.effectiveConfig
        await writeFileAtomic(path, String(document), { mode: 0o600 })
        try {
          await reconcileProfilePatches(this.ownerContext.root, patches, 'dsh', [entry.options.id])
        } catch (error) {
          // When the app stops during the reload after the entry's plugin started with the new config, the failure says
          // nothing about the edit: the written file stands for the next start, and the edit still rejects, as nothing
          // confirmed it. Any other failure, a refused config included, is rolled back as on a running app.
          if (await this.keepsOnStop(entry, next, effectiveBefore)) {
            throw new Error(`Configuration for "${entry.options.id}" was saved, but the app stopped before the reload confirmed it`, { cause: error })
          }
          await writeFileAtomic(path, before, { mode: 0o600 })
          await reconcileProfilePatches(this.ownerContext.root, beforePatches, 'dsh')
          throw error
        }
      })
    }
    const hmr = this.ownerContext.get('hmr')
    await (hmr === undefined ? run() : hmr.runExclusive(run))
    this.ownerContext.emit('config-editor/edited', { entryId: entry.options.id })
  }
}

export default ConfigEditor
