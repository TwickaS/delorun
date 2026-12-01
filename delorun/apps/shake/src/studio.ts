/**
 * The studio as a shake scenario drives it: chats created, prompted and listed through the studio's Web API, with
 * the client signed in again after each restart. The chats' folder is `project/` in the root's home.
 *
 * @module @delorun/shake/studio
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { openStudio, sessionIdOf, type StudioClient } from './studio-client.ts'

/** The longest one turn may take. */
export const TURN_TIMEOUT_MS = 120_000

/** The folder, in the root's home, that the scenarios' chats work in. */
export const PROJECT_DIRECTORY = 'project'

/** The studio a scenario drives. */
export interface ShakeStudio {
  /**
   * Create a chat, send its first message and wait for the turn's end.
   * @param message - the message.
   * @returns the chat's id.
   */
  chat(message: string): Promise<string>
  /**
   * Send a message to a chat and wait for the turn's end.
   * @param sessionId - the chat.
   * @param message - the message.
   */
  send(sessionId: string, message: string): Promise<void>
  /**
   * The chats the studio lists.
   * @returns their ids.
   */
  chats(): Promise<readonly string[]>
  /**
   * A chat's stored history as text, for a scenario to look for what it said and was answered.
   * @param sessionId - the chat.
   * @returns the history's records, as JSON text.
   */
  history(sessionId: string): Promise<string>
  /**
   * The plugin rows the Host's loader holds, as the studio's plugin manager lists them (`pluginInventory/list`).
   * @returns each row's module, switch and phase.
   */
  plugins(): Promise<readonly PluginRow[]>
}

/** One plugin row the Host's loader holds. */
export interface PluginRow {
  /** The module the row loads, such as a package's name. */
  readonly moduleName: string
  /** Whether the row is switched on. */
  readonly enabled: boolean
  /** Its phase, such as `active` or `failed`; `null` when it never started. */
  readonly phase: string | null
  /** Why it failed, for a failed row. */
  readonly diagnostic?: string
}

/** The studio and the means to sign it in again. */
export interface ShakeStudioHandle {
  /** The studio. */
  readonly studio: ShakeStudio
  /**
   * Sign in again with a new start link, after a restart.
   * @param link - the link.
   */
  reconnect(link: string): Promise<void>
  /** Close the client. */
  close(): void
}

/**
 * The items of a `session/list` value.
 * @param value - the value.
 * @returns the chats' ids.
 * @throws {Error} when the value is not a list of chats.
 */
export function listedChats(value: unknown): readonly string[] {
  const items = typeof value === 'object' && value !== null && 'items' in value ? value.items : undefined
  if (!Array.isArray(items)) throw new Error(`session/list answered no items: ${JSON.stringify(value)}`)
  return items.map((item: unknown) => {
    const id = typeof item === 'object' && item !== null && 'sessionId' in item ? item.sessionId : undefined
    if (typeof id !== 'string' || id === '') throw new Error(`session/list answered an item with no session id: ${JSON.stringify(item)}`)
    return id
  })
}

/**
 * The rows of a `pluginInventory/list` value.
 * @param value - the value.
 * @returns the rows.
 * @throws {Error} when the value is not an inventory.
 */
export function listedPlugins(value: unknown): readonly PluginRow[] {
  const entries = typeof value === 'object' && value !== null && 'entries' in value ? value.entries : undefined
  if (!Array.isArray(entries)) throw new Error(`pluginInventory/list answered no entries: ${JSON.stringify(value)}`)
  return entries.map((entry: unknown) => {
    const row = (typeof entry === 'object' && entry !== null ? entry : {}) as Readonly<Record<string, unknown>>
    if (typeof row.moduleName !== 'string') throw new Error(`pluginInventory/list answered an entry with no module name: ${JSON.stringify(entry)}`)
    return {
      moduleName: row.moduleName,
      enabled: row.enabled === true,
      phase: typeof row.fiberPhase === 'string' ? row.fiberPhase : null,
      ...typeof row.diagnostic === 'string' ? { diagnostic: row.diagnostic } : {},
    }
  })
}

/**
 * Sign in to the studio and drive it.
 * @param link - the start link.
 * @param home - the root's home, where the chats' folder is.
 * @returns the studio and its handle.
 */
export async function connectStudio(link: string, home: string): Promise<ShakeStudioHandle> {
  const cwd = join(home, PROJECT_DIRECTORY)
  mkdirSync(cwd, { recursive: true })
  let client: StudioClient = await openStudio(link)
  const turn = async (sessionId: string, message: string): Promise<void> => {
    await client.follow(sessionId)
    const { times } = await client.turn(sessionId, message, TURN_TIMEOUT_MS)
    if (times.endReason !== 'completed') throw new Error(`the turn for "${message}" ended ${String(times.endReason)}`)
  }
  const studio: ShakeStudio = {
    async chat(message) {
      const sessionId = sessionIdOf(await client.call('session/create', { cwd }))
      await turn(sessionId, message)
      return sessionId
    },
    send: turn,
    async chats() {
      return listedChats(await client.call('session/list', {}, '_request'))
    },
    async history(sessionId) {
      return JSON.stringify(await client.call('session/events', { address: { kind: 'session', sessionId } }))
    },
    async plugins() {
      return listedPlugins(await client.call('pluginInventory/list', undefined))
    },
  }
  return {
    studio,
    async reconnect(next) {
      client.close()
      client = await openStudio(next)
    },
    close() {
      client.close()
    },
  }
}
