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

/** The agent preset id of Creator mode, which a chat names to run as Creator. */
export const CREATOR_PRESET = 'cordis'

/** The studio a scenario drives. */
export interface ShakeStudio {
  /**
   * Create a chat, send its first message and wait for the turn's end.
   * @param message - the message.
   * @param folder - the folder the chat works in, under the root's home; `project/` by default. It is created when missing.
   * @param preset - the agent preset the chat runs, such as {@link CREATOR_PRESET}; the configured default when omitted.
   * @returns the chat's id.
   */
  chat(message: string, folder?: string, preset?: string): Promise<string>
  /**
   * Send a message to a chat and wait for the turn's end.
   * @param sessionId - the chat.
   * @param message - the message.
   */
  send(sessionId: string, message: string): Promise<void>
  /**
   * Create a chat and send its first message without waiting for the turn's end, for a scenario that acts while the
   * turn runs.
   * @param message - the message.
   * @returns the chat's id.
   */
  begin(message: string): Promise<string>
  /**
   * Send a message to a chat without waiting for the turn's end.
   * @param sessionId - the chat.
   * @param message - the message.
   */
  prompt(sessionId: string, message: string): Promise<void>
  /**
   * POST a JSON body to one of the studio's own routes, as the studio page sends it from the computer.
   * @param path - the route, such as `/delorun/changes/restart`.
   * @param body - the body.
   * @returns the HTTP status and the parsed answer.
   */
  post(path: string, body: Readonly<Record<string, unknown>>): Promise<{ readonly status: number, readonly body: unknown }>
  /**
   * The chats the studio lists.
   * @returns their ids.
   */
  chats(): Promise<readonly string[]>
  /**
   * A chat's stored history as text, for a scenario to look for what it said and was answered.
   * @param sessionId - the chat.
   * @param parent - the chat that started it, for a subagent's chat, which is read only through its parent.
   * @returns the history's records, as JSON text.
   */
  history(sessionId: string, parent?: string): Promise<string>
  /**
   * Every Loader row of the running Host, as the studio's plugin inventory lists them (`pluginInventory/list`).
   * @returns the rows.
   */
  rows(): Promise<readonly PluginRow[]>
  /**
   * Call one of the studio's Web API methods as the studio's own pages do, for a step no other method covers, such as
   * registering a workspace (`workspace/create`) or changing a setting (`settings/update`).
   * @param method - the endpoint.
   * @param args - the arguments by the method's parameter names.
   * @returns the result's value.
   */
  remote(method: string, args: Readonly<Record<string, unknown>>): Promise<unknown>
}

/** One Loader row of the running Host. */
export interface PluginRow {
  /** The row's id, such as `preset-cordis`. */
  readonly entryId: string
  /** The module it loads. */
  readonly moduleName: string
  /** Whether the profile enables it. */
  readonly enabled: boolean
  /** Its fiber's phase, such as `active`; `null` when it has none. */
  readonly fiberPhase: string | null
  /** Why it is not active, when it is not. */
  readonly diagnostic?: string
}

/**
 * The rows of a `pluginInventory/list` value.
 * @param value - the value.
 * @returns the rows.
 * @throws {Error} when the value lists no rows, or a row lacks its id, module, enablement or phase.
 */
export function inventoryRows(value: unknown): readonly PluginRow[] {
  const entries = typeof value === 'object' && value !== null && 'entries' in value ? value.entries : undefined
  if (!Array.isArray(entries)) throw new Error(`pluginInventory/list answered no entries: ${JSON.stringify(value)}`)
  return entries.map((entry: unknown): PluginRow => {
    const row: Readonly<Record<string, unknown>> = typeof entry === 'object' && entry !== null ? Object.fromEntries(Object.entries(entry)) : {}
    const { entryId, moduleName, enabled, fiberPhase, diagnostic } = row
    if (typeof entryId !== 'string' || typeof moduleName !== 'string' || typeof enabled !== 'boolean' || (fiberPhase !== null && typeof fiberPhase !== 'string')) {
      throw new Error(`pluginInventory/list answered a row without its id, module, enablement or phase: ${JSON.stringify(entry)}`)
    }
    return { entryId, moduleName, enabled, fiberPhase, ...typeof diagnostic === 'string' ? { diagnostic } : {} }
  })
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
    async chat(message, folder, preset) {
      const directory = folder === undefined ? cwd : join(home, folder)
      mkdirSync(directory, { recursive: true })
      const sessionId = sessionIdOf(await client.call('session/create', { cwd: directory, ...preset === undefined ? {} : { agentPreset: preset } }))
      await turn(sessionId, message)
      return sessionId
    },
    send: turn,
    async begin(message) {
      const sessionId = sessionIdOf(await client.call('session/create', { cwd }))
      await client.follow(sessionId)
      await client.prompt(sessionId, message)
      return sessionId
    },
    async prompt(sessionId, message) {
      await client.follow(sessionId)
      await client.prompt(sessionId, message)
    },
    async post(path, body) {
      return client.post(path, body)
    },
    async chats() {
      return listedChats(await client.call('session/list', {}, '_request'))
    },
    async history(sessionId, parent) {
      const address = parent === undefined
        ? { kind: 'session', sessionId }
        : { kind: 'subagent', parentSessionId: parent, childSessionId: sessionId, mode: 'unknown' }
      return JSON.stringify(await client.call('session/events', { address }))
    },
    async rows() {
      return inventoryRows(await client.call('pluginInventory/list', undefined))
    },
    remote: (method, args) => client.callArgs(method, args),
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
