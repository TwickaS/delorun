/**
 * The Host half of the "How Delorun runs" section: how much Delorun asks, running in the background, the studio's port
 * and phone access, served as routes under `/api/delorunRun.*` over the writes of `@delorun/setup-apply`, the ones
 * `delorun setup` makes. Every change takes the profile's write lock, so it does not interleave with a plugin
 * installation or another change.
 *
 * Who may ask, by route (the table is `PLUGIN_ROUTE_ACCESS` in `@delorun/home-auth`):
 * - `state` answers any signed-in studio.
 * - `prompts` to `safer` answers any signed-in studio, because it only tightens; to `stock` and `background` they
 *   answer a device that confirms the call with Face ID or its PIN, which a device without a PIN cannot do.
 * - Every other route answers only the home's own computer: the request must arrive on the loopback listener under a
 *   loopback `Host`, and a paired device is refused `403 LOOPBACK_REQUIRED` whatever it has unlocked, in dangerous mode
 *   too. Turning dangerous mode on takes two requests, which the home checks itself: `dangerousBegin` answers the
 *   warning and a single-use code, `dangerousConfirm` takes the code, a yes and the typed phrase, and writes nothing
 *   unless all three match. Turning phone access on takes a ticket that `reachPreview` issued for the Tailscale name
 *   it read, because turning it on changes Tailscale.
 *
 * - `restartNeeded` answers any signed-in studio: what hot reload could not swap since the Host started. The row keeps
 *   it in memory from hot reload's `hmr/restart-needed` event, so the next start clears it; nothing here restarts.
 *
 * Every state-changing request must come from the studio's own page ({@link fromStudioPage}). A profile whose setup has
 * not run has no answers record, and every change is refused `409 NOT_SET_UP`.
 *
 * @module @delorun/bundle-local/run-settings
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
// Type-only: the ctx.connection merge and its `connection/request` event.
import type {} from '@deepseek-ai/dsh-client-connection'
// Type-only: the `ctx.hmr` service, whose presence says the profile's patch file is watched and reloaded, and the
// `hmr/restart-needed` event.
import type { RestartNeeded } from '@deepseek-ai/dsh-hmr'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { DEFAULT_SERVE_PORT } from '@delorun/contract-reach-providers'
import { DANGEROUS_PHRASE, SETUP_DEFAULT_PORT } from '@delorun/contract-setup-answers'
import { admitApprovedDevice, gateByClass, requireComputer, requireComputerOrDevice, routedPathname } from '@delorun/home-auth'
import { dangerousGrantPath, readDangerousGrant, removeDangerousGrant, writeDangerousGrant } from '@delorun/plugin-permission-defaults/store'
import {
  checkServeAccess, isPortFree, ReachError, readTailscale, removeServe, serveTarget, systemTailscale, tailscaleAddress,
  type ReachStatus, type TailscaleRunner,
} from '@delorun/reach'
import {
  backgroundOf, DANGEROUS_WARNING_LINES, listenerPortFor, promptsOf, readAnswersRecord, readPatchRow, readReachRowAt, reachRowsOf, runsAsRoot, SetupApplyError,
  setPatchRow, STUDIO_ROW_ID, studioPortProblem, studioRow, TRUST_STATEMENT, updateAnswersRecord, writeMayAskAt, writePromptRows, writeReachRowAt,
  type AnswersRecord, type TailscalePrivateRow,
} from '@delorun/setup-apply'
import { z } from 'zod'
import {
  MAX_RUN_REQUEST_BYTES, RUN_ROUTES,
  type BackgroundWritten, type DangerousBegun, type DangerousConfirmed, type DangerousKind, type PortWritten, type PromptsWritten, type ReachPreview, type ReachWritten, type RunState,
  type RestartNeededAnswer, type RestartNeededState, type SettablePrompts,
} from './client/run-settings-api.ts'
import { fromStudioPage } from './studio-page.ts'

/** The plugin's name in the loader's diagnostics. */
export const name = 'delorun-run-settings'

/** The refusals the routes add to the home's own. */
export type RunRefusal =
  | 'BAD_REQUEST' | 'NOT_SET_UP' | 'NO_PROFILE' | 'FOREIGN_ORIGIN' | 'ROOT_REFUSED' | 'NOT_CONFIRMED' | 'PHRASE_WRONG' | 'CODE_EXPIRED'
  | 'PORT_BUSY' | 'PORT_UNCHANGED' | 'TICKET_INVALID' | 'TAILSCALE_UNAVAILABLE'

/** The HTTP status of each refusal. */
export const RUN_REFUSAL_STATUS: Readonly<Record<RunRefusal, number>> = {
  BAD_REQUEST: 400,
  NOT_SET_UP: 409,
  NO_PROFILE: 404,
  FOREIGN_ORIGIN: 403,
  ROOT_REFUSED: 422,
  NOT_CONFIRMED: 422,
  PHRASE_WRONG: 422,
  CODE_EXPIRED: 409,
  PORT_BUSY: 409,
  PORT_UNCHANGED: 409,
  TICKET_INVALID: 409,
  TAILSCALE_UNAVAILABLE: 422,
}

/** How long the code of `dangerousBegin` and the ticket of `reachPreview` stay valid, in milliseconds. */
export const CONFIRMATION_MS = 5 * 60_000

/** How long a change waits for the profile's write lock, in milliseconds. */
const LOCK_WAIT_MS = 10_000
/** How long a change waits for the plugins to reload before it answers that a restart is needed. */
export const RELOAD_WAIT_MS = 30_000

/**
 * Whether each change applies only after Delorun restarts, for the changes that do not depend on the running home. The
 * background answer is read by the next start and the port is bound at start; phone access is applied to the running
 * home. The prompts rows are read by plugins that the hot-reload service restarts when the patch file changes, so they
 * need a restart unless that reload has run and settled without a failure: see {@link RunDependencies.reloaded}.
 */
export const RESTART_NEEDED = { background: false, port: true, reach: false } as const

/** The sentence a request that is not the computer's own is told. */
const ACTION = 'Changing how Delorun runs'

/** A refusal the routes answer with its code. */
export class RunError extends Error {
  readonly code: RunRefusal

  /**
   * @param code - the refusal.
   * @param message - the sentence the person reads.
   * @param options - the cause, when one exists.
   */
  constructor(code: RunRefusal, message: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
    this.name = 'RunError'
  }
}

/** Where the profile lives. */
export interface RunWhere {
  /** The profile's name. */
  readonly profile: string
  /** The profile directory, which holds `cordis.patch.yml`, `package.json` and `setup-answers.json`. */
  readonly profileDir: string
  /** The Delorun home. */
  readonly homeDir: string
}

/** The reach service as the routes use it. */
export interface RunReach {
  /** Whether the service holds the phone listener. */
  readonly mounted: boolean
  /** Restarts every option from rows. @param rows - the rows. @returns the options' states, or undefined when the service cannot apply. */
  apply(rows: ReturnType<typeof reachRowsOf>): Promise<readonly ReachStatus[] | undefined>
}

/** What the service reads from the home and changes in it; a spec supplies fakes. */
export interface RunDependencies {
  /** @returns where the profile is, or undefined while the Host has no profile. */
  where(): RunWhere | undefined
  /** @returns the port the studio listens on now, if the web server reports one. */
  runningPort(): number | undefined
  /** @returns the reach service, or undefined when the profile does not load it. */
  reach(): RunReach | undefined
  /** Signs every paired device out, keeping the device list. @returns how many sessions ended; none when the home has no device sign-in. */
  signOutDevices(): Promise<number>
  /**
   * Make the running plugins read the profile's patch file now, and wait until that has settled.
   * @returns true when the hot-reload service is mounted and the reload ended without a failure or a restart reason; false otherwise, so the change reaches plugins only at the next start.
   */
  reloaded(): Promise<boolean>
  /** How long a change waits for `reloaded`, in milliseconds; `RELOAD_WAIT_MS` when absent. A spec shortens it. */
  readonly reloadWaitMs?: number
  /** Whether a port is free on this computer. @param port - the port. @returns whether nothing listens on it. */
  isPortFree(port: number): Promise<boolean>
  /** Runs `tailscale`. */
  readonly tailscale: TailscaleRunner
  /** @returns the time in milliseconds since the epoch. */
  now(): number
  /** @returns a fresh random code that cannot be guessed. */
  newCode(): string
  /** Whether this process runs as root. @returns whether it does. */
  runsAsRoot(): boolean
  /** Runs a change under the profile's write lock. @param profileDir - the profile directory. @param run - the change. @returns what it returned. */
  locked<T>(profileDir: string, run: () => Promise<T>): Promise<T>
}

/** The dependencies of a running Host. */
export function systemDependencies(ctx: Pick<Context, 'get'>): RunDependencies {
  return {
    where: () => {
      const profile = ctx.get('profileContext')
      return profile === undefined ? undefined : { profile: profile.name, profileDir: profile.dir, homeDir: profile.home }
    },
    runningPort: () => ctx.get('webServer')?.port,
    reach: () => ctx.get('reach'),
    signOutDevices: async () => (await ctx.get('homeAuth')?.signAllDevicesOut()) ?? 0,
    reloaded: async () => {
      const hmr = ctx.get('hmr')
      if (hmr === undefined) return false
      try {
        // The same recomposition `changes.reload` runs. A failed replacement leaves the plugin inactive, and the watcher's own reload would only log it.
        const { restartReason } = await hmr.runExclusive(() => hmr.reconcileProfile())
        return restartReason === undefined
      } catch {
        return false
      }
    },
    isPortFree,
    tailscale: systemTailscale(),
    now: () => Date.now(),
    newCode: () => randomBytes(24).toString('base64url'),
    runsAsRoot,
    locked: (profileDir, run) => withFileLock(join(profileDir, 'package.json'), run, { waitMs: LOCK_WAIT_MS }),
  }
}

/** One pending confirmation: when it expires and, for a ticket, the Tailscale name it names. */
interface Pending {
  readonly expiresAt: number
  readonly dnsName?: string
}

/** The service the routes call. */
export class RunSettings {
  private readonly dependencies: RunDependencies
  /** The code of the latest `dangerousBegin`; a new one replaces it. */
  private begun: { readonly code: string, readonly pending: Pending } | undefined
  /** The ticket of the latest `reachPreview`; a new one replaces it. */
  private ticket: { readonly code: string, readonly pending: Pending } | undefined

  /**
   * @param dependencies - what the service reads and changes.
   */
  constructor(dependencies: RunDependencies) {
    this.dependencies = dependencies
  }

  /**
   * What the profile answered and what runs now.
   * @returns the state.
   * @throws {RunError} `NO_PROFILE` while the Host has no profile.
   */
  async state(): Promise<RunState> {
    const where = this.located()
    const record = readAnswersRecord(where.profileDir)
    const prompts = promptsOf(record)
    return {
      profile: where.profile,
      recorded: record !== undefined,
      prompts,
      dangerous: await this.dangerousKind(where, prompts),
      background: backgroundOf(record),
      port: { chosen: chosenPort(where), running: this.dependencies.runningPort() ?? null },
      reach: reachOf(readReachRowAt(patchOf(where))),
    }
  }

  /**
   * Set how much Delorun asks, in the order `delorun setup prompts` writes: the rows, the dangerous-mode grant file, then the record.
   * @param answer - `safer` or `stock`; either one removes the dangerous-mode grant.
   * @returns the answer and whether a restart is needed.
   * @throws {RunError} `NOT_SET_UP` for a profile with no answers record.
   */
  async prompts(answer: SettablePrompts): Promise<PromptsWritten> {
    const where = this.located()
    await this.dependencies.locked(where.profileDir, async () => {
      this.recorded(where)
      writePromptRows(patchOf(where), answer)
      await removeDangerousGrant(where.homeDir)
      await updateAnswersRecord(where.profileDir, record => ({ ...record, prompts: answer }))
    })
    // The lock is released first: a reload that hangs must not hold it, or turning phone access off would wait on it.
    return { prompts: answer, restartNeeded: !(await this.reloadedWithinLimit()) }
  }

  /** @returns whether the plugins reloaded the changed rows; false when the reload failed, was not possible or took longer than `RELOAD_WAIT_MS`. */
  private async reloadedWithinLimit(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    const limit = new Promise<false>((resolve) => { timer = setTimeout(() => { resolve(false) }, this.dependencies.reloadWaitMs ?? RELOAD_WAIT_MS) })
    try {
      return await Promise.race([this.dependencies.reloaded().catch(() => false), limit])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Start turning dangerous mode on. Changes nothing; a later `dangerousConfirm` with the code does.
   * @returns the warning, a single-use code, and when it expires.
   * @throws {RunError} `ROOT_REFUSED` for a root user, `NOT_SET_UP` for a profile with no answers record.
   */
  dangerousBegin(): DangerousBegun {
    const where = this.located()
    this.refuseRoot()
    this.recorded(where)
    const code = this.dependencies.newCode()
    const expiresAt = this.dependencies.now() + CONFIRMATION_MS
    this.begun = { code, pending: { expiresAt } }
    return { warning: DANGEROUS_WARNING_LINES, nonce: code, expiresAt, phrase: DANGEROUS_PHRASE }
  }

  /**
   * Finish turning dangerous mode on. Checks the root user, the yes, the code and the phrase, all before it writes. The
   * code is spent first, so it works once whatever the outcome, and a call refused for another reason still uses it
   * up. Staying on dangerous mode with a valid grant file changes nothing.
   * @param request - the code, whether the person answered yes to the first question, and what they typed.
   * @returns whether dangerous mode now holds.
   * @throws {RunError} `ROOT_REFUSED`, `NOT_CONFIRMED`, `CODE_EXPIRED` for a code that is wrong, spent or past its time, `PHRASE_WRONG`, `NOT_SET_UP`.
   */
  async dangerousConfirm(request: { readonly nonce: string, readonly understood: boolean, readonly phrase: string }): Promise<DangerousConfirmed> {
    // The code is spent before any check that can throw, so no outcome leaves it for another try, and a second call that
    // starts before the first one finishes finds none.
    const issued = this.begun
    this.begun = undefined
    const where = this.located()
    this.refuseRoot()
    if (!request.understood) throw new RunError('NOT_CONFIRMED', 'Dangerous mode stays off: the first question was not answered yes.')
    this.redeem(issued, request.nonce, 'Start again: the code for turning dangerous mode on was not issued, was used already or has run out.')
    if (request.phrase !== DANGEROUS_PHRASE) throw new RunError('PHRASE_WRONG', `Dangerous mode stays off: the phrase was not typed exactly as ${DANGEROUS_PHRASE}.`)
    const unchanged = await this.dependencies.locked(where.profileDir, async () => {
      const record = this.recorded(where)
      if (promptsOf(record) === 'dangerous' && (await readDangerousGrant(dangerousGrantPath(where.homeDir))).kind === 'valid') return true
      writePromptRows(patchOf(where), 'dangerous')
      await writeDangerousGrant(where.homeDir, new Date(this.dependencies.now()))
      await updateAnswersRecord(where.profileDir, current => ({ ...current, prompts: 'dangerous' }))
      return false
    })
    if (unchanged) return { dangerous: 'on', restartNeeded: false }
    // After the lock: see `prompts`.
    return { dangerous: 'on', restartNeeded: !(await this.reloadedWithinLimit()) }
  }

  /**
   * Choose whether Delorun keeps running after the terminal that started it closes.
   * @param on - the answer.
   * @returns the answer now recorded.
   * @throws {RunError} `NOT_SET_UP` for a profile with no answers record.
   */
  async background(on: boolean): Promise<BackgroundWritten> {
    const where = this.located()
    return this.dependencies.locked(where.profileDir, async () => {
      this.recorded(where)
      await updateAnswersRecord(where.profileDir, record => ({ ...record, background: on }))
      return { background: on, restartNeeded: RESTART_NEEDED.background }
    })
  }

  /**
   * Choose the studio's port for the next start.
   * @param port - the port, from 1024 to 65535.
   * @returns the port and the studio's address after the restart.
   * @throws {RunError} `NOT_SET_UP`, `BAD_REQUEST` for a port web browsers block or the one phone access listens on, `PORT_UNCHANGED` for the port the studio uses now or has chosen, `PORT_BUSY` for a port another program holds.
   */
  async port(port: number): Promise<PortWritten> {
    const where = this.located()
    return this.dependencies.locked(where.profileDir, async () => {
      this.recorded(where)
      const problem = studioPortProblem(port, readReachRowAt(patchOf(where)).listenerPort)
      if (problem !== undefined) throw new RunError('BAD_REQUEST', problem)
      if (port === chosenPort(where) || port === this.dependencies.runningPort()) throw new RunError('PORT_UNCHANGED', `The studio already uses port ${String(port)}.`)
      if (!await this.dependencies.isPortFree(port)) throw new RunError('PORT_BUSY', `Port ${String(port)} is in use on this computer. Choose another.`)
      setPatchRow(patchOf(where), studioRow(port))
      await updateAnswersRecord(where.profileDir, record => ({ ...record, profile: { ...isRecord(record['profile']) ? record['profile'] : {}, port: port === SETUP_DEFAULT_PORT ? null : port } }))
      return { port, origin: `http://127.0.0.1:${String(port)}`, restartNeeded: RESTART_NEEDED.port }
    })
  }

  /**
   * Read what turning phone access on would do, and issue the ticket that confirms it. Changes nothing.
   * @returns the private address, the trust statement and the ticket.
   * @throws {RunError} `NOT_SET_UP`, `TAILSCALE_UNAVAILABLE` with what to fix.
   */
  async reachPreview(): Promise<ReachPreview> {
    this.recorded(this.located())
    const { dnsName } = await this.tailscaleFacts()
    const code = this.dependencies.newCode()
    const expiresAt = this.dependencies.now() + CONFIRMATION_MS
    this.ticket = { code, pending: { expiresAt, dnsName } }
    return { address: tailscaleAddress(dnsName, DEFAULT_SERVE_PORT), trust: TRUST_STATEMENT, ticket: code, expiresAt }
  }

  /**
   * Turn phone access on with the ticket of a preview, or off. Turning it on changes Tailscale, as `delorun reach on
   * tailscale` does: the serve access check runs first, and a failed check writes nothing. Turning it off signs every
   * paired device out (sessions and Face ID passes end, so turning it on again restores none) and resets who may ask to
   * pair without an approval window; the paired list stays.
   * @param request - `{ on: false }`, or `{ on: true, ticket }`.
   * @returns the state of the phone listener.
   * @throws {RunError} `NOT_SET_UP`, `TICKET_INVALID` for a missing, wrong, spent or expired ticket or one for another Tailscale name, `TAILSCALE_UNAVAILABLE`.
   */
  async reach(request: { readonly on: false } | { readonly on: true, readonly ticket: string }): Promise<ReachWritten> {
    const where = this.located()
    this.recorded(where)
    return request.on ? this.reachOn(where, request.ticket) : this.reachOff(where)
  }

  private async reachOn(where: RunWhere, ticket: string): Promise<ReachWritten> {
    const issued = this.ticket
    this.ticket = undefined
    const { dnsName } = this.redeem(issued, ticket, 'Check phone access again: the ticket was not issued, was used already or has run out.', 'TICKET_INVALID')
    if (dnsName === undefined) throw new RunError('TICKET_INVALID', 'Check phone access again: the ticket names no Tailscale name.')
    const row = readReachRowAt(patchOf(where))
    const reach = this.dependencies.reach()
    const holds = row.enabled && reach?.mounted === true
    let listenerPort: number
    try {
      const facts = await readTailscale(this.dependencies.tailscale)
      if (facts.dnsName !== dnsName) throw new RunError('TICKET_INVALID', 'Check phone access again: this computer\'s Tailscale name changed since the check.')
      listenerPort = await listenerPortFor(row.listenerPort, holds)
      await checkServeAccess(this.dependencies.tailscale, { host: facts.dnsName, servePort: DEFAULT_SERVE_PORT, listenerPort, keepOwn: holds, next: 'then try again' })
    } catch (error) {
      throw unavailable(error)
    }
    const address = tailscaleAddress(dnsName, DEFAULT_SERVE_PORT)
    // The row is read again under the lock, so a change made through the command while the checks ran is kept, not overwritten.
    const next = await this.dependencies.locked(where.profileDir, () => {
      const current: TailscalePrivateRow = { ...readReachRowAt(patchOf(where)), enabled: true, address, servePort: DEFAULT_SERVE_PORT, listenerPort }
      writeReachRowAt(patchOf(where), current)
      // Who may ask to pair without an approval window goes back to the safe default; only a terminal widens it.
      writeMayAskAt(patchOf(where), 'own-user')
      return Promise.resolve(current)
    })
    return this.applied(reach, next, true)
  }

  private async reachOff(where: RunWhere): Promise<ReachWritten> {
    // The row is read under the lock, so a change made through the command meanwhile is kept; `row` is what was served.
    const { row, next } = await this.dependencies.locked(where.profileDir, () => {
      const row = readReachRowAt(patchOf(where))
      const next: TailscalePrivateRow = { ...row, enabled: false }
      writeReachRowAt(patchOf(where), next)
      // A pairing widened to answer without an approval window goes back to the safe default, as turning access on resets it.
      writeMayAskAt(patchOf(where), 'own-user')
      return Promise.resolve({ row, next })
    })
    let stillServed: string | undefined
    let answer: ReachWritten
    try {
      try {
        const host = URL.parse(row.address)?.hostname ?? (await readTailscale(this.dependencies.tailscale)).dnsName
        await removeServe(this.dependencies.tailscale, host, row.servePort, serveTarget(row.listenerPort))
      } catch (error) {
        // Tailscale that is not installed serves nothing; any other failure leaves a rule the person must remove.
        if (!(error instanceof ReachError)) throw error
        if (error.code !== 'TAILSCALE_NOT_INSTALLED') stillServed = error.detail
      }
      answer = await this.applied(this.dependencies.reach(), next, false)
    } finally {
      // Every paired device signs in again after access is turned on: the list stays, no session or pass does. This runs
      // after the listener has stopped, so a device that reconnected meanwhile and signed in again is signed out too, and
      // whatever Tailscale answered, so a failed serve removal or apply cannot leave a device signed in.
      await this.dependencies.signOutDevices()
    }
    return stillServed === undefined ? answer : { ...answer, stillServed }
  }

  private async applied(reach: RunReach | undefined, row: TailscalePrivateRow, on: boolean): Promise<ReachWritten> {
    const states = await reach?.apply(reachRowsOf(row))
    const ready = on && states?.some(state => state.option === 'tailscale-private' && state.state === 'ready') === true
    return { on, address: on ? row.address : '', ready, restartNeeded: states === undefined || RESTART_NEEDED.reach }
  }

  private async tailscaleFacts(): Promise<{ readonly dnsName: string }> {
    try {
      return await readTailscale(this.dependencies.tailscale)
    } catch (error) {
      throw unavailable(error)
    }
  }

  private async dangerousKind(where: RunWhere, prompts: string): Promise<DangerousKind> {
    if (prompts !== 'dangerous') return 'off'
    return (await readDangerousGrant(dangerousGrantPath(where.homeDir))).kind === 'valid' ? 'on' : 'inactive'
  }

  private refuseRoot(): void {
    if (this.dependencies.runsAsRoot()) throw new RunError('ROOT_REFUSED', 'Dangerous mode is refused when Delorun runs as root, because full access then reaches the whole computer, not one user\'s account. Run Delorun as an ordinary user.')
  }

  /**
   * Check a code against the one issued, and its time.
   * @param issued - the code issued last, if any.
   * @param code - the code the request names.
   * @param message - the sentence when it does not hold.
   * @param refusal - the refusal's code.
   * @returns what the issued code stands for.
   * @throws {RunError} when no code was issued, it differs, or it has run out.
   */
  private redeem(issued: { readonly code: string, readonly pending: Pending } | undefined, code: string, message: string, refusal: 'CODE_EXPIRED' | 'TICKET_INVALID' = 'CODE_EXPIRED'): Pending {
    if (issued === undefined || !sameCode(issued.code, code) || this.dependencies.now() > issued.pending.expiresAt) throw new RunError(refusal, message)
    return issued.pending
  }

  private located(): RunWhere {
    const where = this.dependencies.where()
    if (where === undefined) throw new RunError('NO_PROFILE', 'This studio runs without a profile, so it has no setup choices.')
    return where
  }

  private recorded(where: RunWhere): AnswersRecord {
    const record = readAnswersRecord(where.profileDir)
    if (record === undefined) throw new RunError('NOT_SET_UP', 'This profile has not been through setup, so there is no answer to change. Run delorun setup in a terminal first.')
    return record
  }
}

/**
 * Compare two codes in time that does not depend on where they differ: both are hashed to one length first.
 * @param issued - the code the home issued.
 * @param offered - the code a request names.
 * @returns whether they are the same text.
 */
function sameCode(issued: string, offered: string): boolean {
  return timingSafeEqual(createHash('sha256').update(issued).digest(), createHash('sha256').update(offered).digest())
}

/**
 * @param where - where the profile is.
 * @returns the profile's patch file.
 */
function patchOf(where: RunWhere): string {
  return join(where.profileDir, 'cordis.patch.yml')
}

/**
 * @param where - where the profile is.
 * @returns the port the profile's patch chooses for the studio, or setup's default when it sets none the studio can read.
 */
function chosenPort(where: RunWhere): number {
  let port: unknown
  try {
    port = readPatchRow(patchOf(where), STUDIO_ROW_ID, 'delorun')?.['port']
  } catch (error) {
    // A patch the studio cannot read leaves the default shown; the section's other rows report the same file.
    if (!(error instanceof SetupApplyError)) throw error
    return SETUP_DEFAULT_PORT
  }
  return typeof port === 'number' && Number.isInteger(port) && port >= 0 && port <= 65_535 ? port : SETUP_DEFAULT_PORT
}

/**
 * @param row - the Tailscale private option.
 * @returns whether phone access is on and its address.
 */
function reachOf(row: TailscalePrivateRow): RunState['reach'] {
  return { on: row.enabled, address: row.enabled ? row.address : '' }
}

/**
 * @param value - a parsed value.
 * @returns whether it is a record.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The refusal of a Tailscale check that did not pass.
 * @param error - what the check threw.
 * @returns the refusal for a {@link ReachError} or a refusal already made; any other error is thrown.
 * @throws whatever else the check threw.
 */
function unavailable(error: unknown): RunError {
  if (error instanceof RunError) return error
  if (error instanceof ReachError) return new RunError('TAILSCALE_UNAVAILABLE', `${error.detail} Phone access stays off.`, { cause: error })
  throw error
}

const PromptsBody = z.strictObject({ answer: z.enum(['safer', 'stock']) })
const EmptyBody = z.strictObject({})
const ConfirmBody = z.strictObject({ nonce: z.string().min(1).max(256), understood: z.boolean(), phrase: z.string().max(256) })
const BackgroundBody = z.strictObject({ on: z.boolean() })
const PortBody = z.strictObject({ port: z.number().int().min(1024).max(65_535) })
const ReachBody = z.discriminatedUnion('on', [z.strictObject({ on: z.literal(false) }), z.strictObject({ on: z.literal(true), ticket: z.string().min(1).max(256) })])

/**
 * The JSON response of a status and a body, never cached.
 * @param status - the HTTP status.
 * @param body - the body.
 * @returns the response.
 */
function json(status: number, body: object): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

/**
 * Read a request body, stopping at {@link MAX_RUN_REQUEST_BYTES}: a declared length over the cap is refused before a byte
 * is read, and a body with no declared length is read chunk by chunk and abandoned when it passes the cap.
 * @param request - the request.
 * @returns the bytes, or undefined for a body over the cap.
 */
async function boundedBytes(request: Request): Promise<Uint8Array | undefined> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_RUN_REQUEST_BYTES) return undefined
  const reader = request.body?.getReader()
  if (reader === undefined) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_RUN_REQUEST_BYTES) {
      // Not cancelled: cancelling one branch of a cloned request's body stalls the other branch the gate still reads.
      reader.releaseLock()
      return undefined
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

/**
 * Parse a bounded JSON body against a schema.
 * @param request - the request.
 * @param schema - the message.
 * @returns the message, or undefined for a body over {@link MAX_RUN_REQUEST_BYTES}, not JSON or not the message.
 */
async function bodyOf<T>(request: Request, schema: z.ZodType<T>): Promise<T | undefined> {
  const bytes = await boundedBytes(request)
  if (bytes === undefined) return undefined
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(bytes))
  } catch (_notJson) {
    // The parser's message quotes the body; the request is only refused.
    return undefined
  }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}

/**
 * Parse the body and run the call, answering a {@link RunError} as its refusal.
 * @param request - the request.
 * @param schema - the route's message.
 * @param call - the call, given the message.
 * @returns the response.
 * @throws whatever else the call throws, which upstream's connection answers as a failure.
 */
async function answered<T>(request: Request, schema: z.ZodType<T>, call: (body: T) => object | Promise<object>): Promise<Response> {
  const body = await bodyOf(request, schema)
  if (body === undefined) return refusal('BAD_REQUEST', 'The request must be JSON in the form the route takes, and at most 2048 bytes.')
  return run(() => call(body))
}

/**
 * @param code - the refusal.
 * @param message - the sentence.
 * @returns the response.
 */
function refusal(code: RunRefusal, message: string): Response {
  return json(RUN_REFUSAL_STATUS[code], { error: code, message })
}

/**
 * Run a call and answer it, turning a {@link RunError} into its refusal.
 * @param call - the call.
 * @returns the response.
 * @throws whatever else the call throws.
 */
async function run(call: () => object | Promise<object>): Promise<Response> {
  try {
    return json(200, await call())
  } catch (error) {
    if (error instanceof RunError) return refusal(error.code, error.message)
    throw error
  }
}

/**
 * Wrap a class gate so a request the home reads as `free` skips it: the gate decides every other request, and hashes
 * the same bytes, so a free call cannot carry what the gate would have asked about.
 * @param gate - the class gate.
 * @param free - decides, from a copy of the request, whether the call only tightens.
 * @param handler - the route's own handler.
 * @returns the `admitPeer` and `fetch` of the route.
 */
function tightenFree(gate: ReturnType<typeof gateByClass>, free: (request: Request) => Promise<boolean>, handler: (request: Request) => Promise<Response>): Pick<ReturnType<typeof gateByClass>, 'admitPeer' | 'fetch'> {
  return { admitPeer: gate.admitPeer, fetch: async request => ((await free(request.clone())) ? handler(request) : gate.fetch(request)) }
}

/** The routes only the home's own computer may call. */
const COMPUTER_PATHS: ReadonlySet<string> = new Set([RUN_ROUTES.dangerousBegin, RUN_ROUTES.dangerousConfirm, RUN_ROUTES.port, RUN_ROUTES.reachPreview, RUN_ROUTES.reach])

/** The routes a paired device may also call, behind the unlock of its own level. */
const DEVICE_PATHS: ReadonlySet<string> = new Set([RUN_ROUTES.state, RUN_ROUTES.prompts, RUN_ROUTES.background, RUN_ROUTES.restartNeeded])

/** The device routes that only read, so they need not come from the studio's own page. */
const READ_PATHS: ReadonlySet<string> = new Set([RUN_ROUTES.state, RUN_ROUTES.restartNeeded])

/** The deepest directory walk {@link moduleLabel} takes looking for a module's package. */
const MAX_PACKAGE_DEPTH = 32

/** The most directories {@link PackageNames} remembers before it starts again. */
const MAX_CACHED_DIRECTORIES = 4096

/** The most characters of a URL that is not a file's kept after its scheme, so it carries no content or host name. */
export const MAX_URL_LABEL = 80

/** The most changed modules the record names for one reason; past it, it counts them. */
export const MAX_MODULES_PER_REASON = 200

/** Each directory's package name, or null when the directory holds no named manifest. */
export type PackageNames = Map<string, string | null>

/**
 * The name of the package whose manifest sits in one directory.
 * @param dir - the directory.
 * @param names - the cache, which this reads first and fills.
 * @returns the name, or null when the directory holds no readable manifest with a name.
 */
function packageNameAt(dir: string, names: PackageNames): string | null {
  const cached = names.get(dir)
  if (cached !== undefined) return cached
  let name: string | null = null
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    if (typeof parsed === 'object' && parsed !== null && 'name' in parsed && typeof parsed.name === 'string' && parsed.name !== '') name = parsed.name
  } catch {
    // No readable manifest here: the caller looks in the parent.
    name = null
  }
  if (names.size >= MAX_CACHED_DIRECTORIES) names.clear()
  names.set(dir, name)
  return name
}

/**
 * Name a changed module by its package and its path inside it, so the answer carries no home directory.
 * @param url - the module's URL, as hot reload reports it.
 * @param names - each directory's package name, read once per directory.
 * @returns `package-name/path/in/package`, the file name when no named package holds it, or, for a URL that is not a
 *   file's, its scheme and at most {@link MAX_URL_LABEL} characters after it.
 */
export function moduleLabel(url: string, names: PackageNames = new Map()): string {
  if (!url.startsWith('file:')) {
    const scheme = /^[a-z][a-z\d+.-]*:/iu.exec(url)?.[0] ?? ''
    return url.slice(0, scheme.length + MAX_URL_LABEL)
  }
  const file = fileURLToPath(url)
  let dir = dirname(file)
  for (let depth = 0; depth < MAX_PACKAGE_DEPTH; depth++) {
    const name = packageNameAt(dir, names)
    if (name !== null) return `${name}/${relative(dir, file).split(sep).join('/')}`
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return basename(file)
}

/**
 * Where the record lives: on the process, so a hot reload of this row or of its bundle keeps it, and the next start of
 * the Host begins with nothing recorded. The version names the stored shape, so a reloaded row of another shape starts a
 * record of its own.
 */
export const RESTART_RECORD_KEY = Symbol.for('delorun.run-settings.restart-record.v1')

/** What one reason has recorded. */
interface ReasonRecord {
  /** The changed modules' labels, at most {@link MAX_MODULES_PER_REASON}. */
  readonly modules: Set<string>
  /** The most changed modules one report named past the cap: at least this many more wait for a restart. */
  omitted: number
}

/** The record's stored state. */
interface RecordData {
  readonly reasons: Map<string, ReasonRecord>
  readonly names: PackageNames
}

/**
 * The process's record.
 * @returns the state stored under {@link RESTART_RECORD_KEY}, created on first use.
 */
function processRecord(): RecordData {
  const stored: unknown = Reflect.get(globalThis, RESTART_RECORD_KEY)
  if (typeof stored === 'object' && stored !== null && 'reasons' in stored && stored.reasons instanceof Map && 'names' in stored && stored.names instanceof Map) {
    return { reasons: stored.reasons as Map<string, ReasonRecord>, names: stored.names as PackageNames }
  }
  const created: RecordData = { reasons: new Map(), names: new Map() }
  Reflect.set(globalThis, RESTART_RECORD_KEY, created)
  return created
}

/**
 * What hot reload could not swap since the Host started: the union of every `hmr/restart-needed`, kept on the process
 * ({@link RESTART_RECORD_KEY}), so a reload of the row keeps it and the next start clears it.
 */
export class RestartRecord {
  readonly #data: RecordData

  /** @param data - the stored state; the process's own by default. */
  constructor(data: RecordData = processRecord()) {
    this.#data = data
  }

  /**
   * Add one report.
   * @param restart - hot reload's reason and the changed modules' URLs.
   */
  add(restart: RestartNeeded): void {
    let record = this.#data.reasons.get(restart.reason)
    if (record === undefined) {
      record = { modules: new Set(), omitted: 0 }
      this.#data.reasons.set(restart.reason, record)
    }
    let past = 0
    for (const url of restart.modules) {
      if (record.modules.size >= MAX_MODULES_PER_REASON) {
        // Only a full record reads a label, to know whether it is already named.
        if (!record.modules.has(moduleLabel(url, this.#data.names))) past++
        continue
      }
      record.modules.add(moduleLabel(url, this.#data.names))
    }
    record.omitted = Math.max(record.omitted, past)
  }

  /** @returns the sorted reasons and module labels and the count past the cap, or null while nothing waits for a restart. */
  state(): RestartNeededState | null {
    if (this.#data.reasons.size === 0) return null
    const modules = new Set<string>()
    let omitted = 0
    for (const record of this.#data.reasons.values()) {
      for (const module of record.modules) modules.add(module)
      omitted += record.omitted
    }
    return { reasons: [...this.#data.reasons.keys()].sort(), modules: [...modules].sort(), omitted }
  }
}

/**
 * Register the routes on a context that holds the Connection. The arrival and origin checks run on the Connection's
 * `connection/request` hook, before the route reads anything.
 * @param ctx - the context, whose disposal removes the routes and the hook.
 * @param service - the service the routes call.
 * @param restarts - what hot reload could not swap, which `restartNeeded` answers.
 */
export function registerRunRoutes(ctx: Context, service: RunSettings, restarts: RestartRecord = new RestartRecord()): void {
  ctx.on('connection/request', async (request, response, next) => {
    const path = routedPathname(request.url)
    const homeAuth = ctx.get('homeAuth')
    if (COMPUTER_PATHS.has(path) && !requireComputer(request, response, homeAuth, ACTION)) return
    if (DEVICE_PATHS.has(path)) {
      if (!requireComputerOrDevice(request, response, homeAuth, ACTION)) return
      if (!READ_PATHS.has(path) && !fromStudioPage(request, homeAuth?.arrivalOf(request).listener === 'loopback')) {
        response.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ error: 'FOREIGN_ORIGIN', message: `${ACTION} must come from the studio's own page.` }))
        return
      }
    } else if (COMPUTER_PATHS.has(path) && !fromStudioPage(request, true)) {
      response.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ error: 'FOREIGN_ORIGIN', message: `${ACTION} must come from the studio's own page.` }))
      return
    }
    await next()
  })
  const anyDevice = admitApprovedDevice()
  const setPrompts = (request: Request): Promise<Response> => answered(request, PromptsBody, body => service.prompts(body.answer))
  const saferOnly = async (request: Request): Promise<boolean> => (await bodyOf(request, PromptsBody))?.answer === 'safer'
  ctx.connection.fetch.register({
    path: RUN_ROUTES.state, methods: ['GET'], requestBody: 'buffered', admitPeer: anyDevice,
    fetch: () => run(() => service.state()),
  })
  ctx.connection.fetch.register({
    path: RUN_ROUTES.restartNeeded, methods: ['GET'], requestBody: 'buffered', admitPeer: anyDevice,
    fetch: () => run(() => ({ restartNeeded: restarts.state() }) satisfies RestartNeededAnswer),
  })
  // `safer` only tightens, so any approved device may; `stock` turns questions off, so a device confirms it with Face ID or its PIN.
  // The home reads the body to tell them apart: a body that is not `safer` takes the class gate, which hashes the same bytes.
  ctx.connection.fetch.register({
    path: RUN_ROUTES.prompts, methods: ['POST'], requestBody: 'buffered',
    ...tightenFree(gateByClass(() => ctx.get('homeAuth'), setPrompts, { row: 'route:bundle-local/src/run-settings.ts#RUN_ROUTES.prompts', action: 'bundle-local/run-prompts', legacy: { grace: false, renews: true } }), saferOnly, setPrompts),
  })
  ctx.connection.fetch.register({
    path: RUN_ROUTES.background, methods: ['POST'], requestBody: 'buffered',
    ...gateByClass(() => ctx.get('homeAuth'), request => answered(request, BackgroundBody, body => service.background(body.on)), { row: 'route:bundle-local/src/run-settings.ts#RUN_ROUTES.background', action: 'bundle-local/run-background', legacy: { grace: false, renews: true } }),
  })
  // The rest admit no paired device: the Connection refuses a device, and the hook above answers it `LOOPBACK_REQUIRED` first.
  ctx.connection.fetch.register({
    path: RUN_ROUTES.dangerousBegin, methods: ['POST'], requestBody: 'buffered',
    fetch: request => answered(request, EmptyBody, () => service.dangerousBegin()),
  })
  ctx.connection.fetch.register({
    path: RUN_ROUTES.dangerousConfirm, methods: ['POST'], requestBody: 'buffered',
    fetch: request => answered(request, ConfirmBody, body => service.dangerousConfirm(body)),
  })
  ctx.connection.fetch.register({
    path: RUN_ROUTES.port, methods: ['POST'], requestBody: 'buffered',
    fetch: request => answered(request, PortBody, body => service.port(body.port)),
  })
  ctx.connection.fetch.register({
    path: RUN_ROUTES.reachPreview, methods: ['POST'], requestBody: 'buffered',
    fetch: request => answered(request, EmptyBody, () => service.reachPreview()),
  })
  ctx.connection.fetch.register({
    path: RUN_ROUTES.reach, methods: ['POST'], requestBody: 'buffered',
    fetch: request => answered(request, ReachBody, body => service.reach(body)),
  })
}

/**
 * Mount the routes once the Connection is up. The writes are `@delorun/setup-apply`'s, so the row keeps no store.
 * @param ctx - the row's scope.
 */
export function apply(ctx: Context): void {
  // Listened for from the row's start, so a report made before the Connection is up is kept. The record is the
  // process's, so a reload of this row keeps what was reported before it.
  const restarts = new RestartRecord()
  ctx.on('hmr/restart-needed', (restart) => { restarts.add(restart) })
  ctx.inject(['connection'], (scope) => {
    registerRunRoutes(scope, new RunSettings(systemDependencies(scope)), restarts)
  })
}
