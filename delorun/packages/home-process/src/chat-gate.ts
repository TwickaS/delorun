/**
 * A {@link ChatGate} fed by the Host: each turn or background job registers when it begins and ends, with the
 * function that cancels it. While the gate is held, a new registration is refused with `UPDATE_PENDING`. The Host's
 * update plugin feeds it from upstream's turns and jobs; specs feed it directly.
 *
 * @module @delorun/home-process/chat-gate
 */
import { HomeProcessError } from './errors.ts'
import type { ChatWaits, RestartChat, SuspendedChat } from './restart.ts'
import type { ChatGate } from './seams.ts'

/** A top-level chat as the Host's turn suspender reports it. */
export interface SuspenderChat extends RestartChat {
  /** Whether its turn still runs, and so is among the chats the gate counts; a suspended turn does not. */
  readonly live: boolean
}

/** The Host's turn suspender, as the gate reaches it. */
export interface TurnSuspension {
  /**
   * Pause every running top-level turn at its next safe point ({@link ChatGate.suspendAll}).
   * @param signal - stops the wait.
   * @returns the suspended chats.
   */
  suspend(signal: AbortSignal): Promise<readonly SuspendedChat[]>
  /**
   * Continue suspended chats in this Host ({@link ChatGate.resumeSuspended}).
   * @param ids - the chats.
   * @returns when each has continued.
   */
  resume(ids: readonly string[]): Promise<void>
  /**
   * Every running top-level chat, and each one the last suspension stopped until it continues.
   * @returns the chats, with what a restart waits for.
   */
  chats?(): readonly SuspenderChat[]
  /** Cancel each top-level turn not at a safe point, each helper and each background job ({@link ChatGate.stopUnpaused}). */
  stopUnpaused?(): void
}

/** A {@link ChatGate} that counts registered chats. */
export class CountingChatGate implements ChatGate {
  private readonly chats = new Set<() => void>()
  private holds = 0
  private readonly waiters = new Set<() => void>()

  /**
   * Register a chat that begins now.
   * @param cancel - cancels it through upstream's cancellation.
   * @returns the function the chat calls when it ends; a second call does nothing.
   * @throws {HomeProcessError} `UPDATE_PENDING` while an update or a stop waits for running chats.
   */
  begin(cancel: () => void): () => void {
    if (this.holds > 0) throw new HomeProcessError('UPDATE_PENDING', 'an update is waiting for running chats to end')
    return this.track(cancel)
  }

  /**
   * Count a chat that is already running, whether or not the gate is held: the Host reports an agent's work once it
   * has begun, and refuses the new turn itself while {@link held}.
   * @param cancel - cancels it through upstream's cancellation.
   * @returns the function the chat calls when it ends; a second call does nothing.
   */
  track(cancel: () => void): () => void {
    const entry = (): void => { cancel() }
    this.chats.add(entry)
    return () => {
      if (!this.chats.delete(entry)) return
      if (this.chats.size === 0) for (const wake of [...this.waiters]) wake()
    }
  }

  /** Whether new turns are refused: an update or a stop waits for running chats. */
  get held(): boolean {
    return this.holds > 0
  }

  /** @inheritdoc */
  running(): number {
    return this.chats.size
  }

  /** @inheritdoc */
  hold(): () => void {
    this.holds += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.holds -= 1
    }
  }

  /** @inheritdoc */
  idle(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason as Error)
    if (this.chats.size === 0) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const done = (): void => {
        this.waiters.delete(done)
        signal.removeEventListener('abort', aborted)
        resolve()
      }
      const aborted = (): void => {
        this.waiters.delete(done)
        reject(signal.reason as Error)
      }
      this.waiters.add(done)
      signal.addEventListener('abort', aborted, { once: true })
    })
  }

  private suspender: TurnSuspension | undefined

  /**
   * Attach the Host's turn suspender, which {@link suspendAll} and {@link resumeSuspended} use; without one, a
   * suspension suspends nothing and the restart waits for running chats as it does without `resumeChats`.
   * @param suspender - pauses turns at safe points, and continues them.
   * @returns the detach function.
   */
  attachSuspender(suspender: TurnSuspension): () => void {
    this.suspender = suspender
    return () => { if (this.suspender === suspender) this.suspender = undefined }
  }

  /** @inheritdoc */
  async suspendAll(signal: AbortSignal): Promise<readonly SuspendedChat[] | undefined> {
    return this.suspender?.suspend(signal)
  }

  /** @inheritdoc */
  async resumeSuspended(ids: readonly string[]): Promise<void> {
    await this.suspender?.resume(ids)
  }

  /** @inheritdoc */
  waits(): ChatWaits | undefined {
    const chats = this.suspender?.chats?.()
    if (chats === undefined) return undefined
    // Every other entry the gate counts is a helper's turn or a background job.
    const live = chats.filter(chat => chat.live).length
    return {
      chats: chats.map(chat => ({ id: chat.id, ...chat.title === undefined ? {} : { title: chat.title }, state: chat.state })),
      others: Math.max(0, this.chats.size - live),
    }
  }

  /** @inheritdoc */
  stopUnpaused(): Promise<void> {
    this.suspender?.stopUnpaused?.()
    return Promise.resolve()
  }

  /** @inheritdoc */
  cancelAll(): Promise<void> {
    for (const cancel of [...this.chats]) cancel()
    return Promise.resolve()
  }
}
