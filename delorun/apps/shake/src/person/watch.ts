/**
 * The person watching one running studio: signed in with its own start link, it answers the `$events` stream and the
 * polled cards until closed. A restart closes it and opens a new one on the new link.
 *
 * @module @delorun/shake/person/watch
 */
import { authCookie } from '../studio-client.ts'
import { studioCardTransport, watchCards } from './cards.ts'
import { openPersonEvents } from './events.ts'
import type { Person } from './person.ts'

/** How often the person reads the studio's cards; the studio's own window reads every 2 s. */
export const CARD_POLL_MS = 1000

/** The person's watch on one studio. */
export interface PersonWatch {
  /** Stop answering: close the stream and the card reads. */
  close(): Promise<void>
}

/**
 * Sign in with a start link and watch the studio for the person.
 * @param person - the person.
 * @param link - a start link of its own, from `delorun open --print`.
 * @returns the watch, once the `$events` stream is ready.
 */
export async function watchStudio(person: Person, link: string): Promise<PersonWatch> {
  const origin = new URL(link).origin
  const opened = await fetch(link, { redirect: 'manual' })
  await opened.body?.cancel()
  const cookie = authCookie(opened.headers.getSetCookie())
  const events = await openPersonEvents(origin, cookie, person)
  const stopCards = watchCards(studioCardTransport(origin, cookie), person, CARD_POLL_MS)
  return {
    async close() {
      events.close()
      await stopCards()
      await events.done
    },
  }
}

/**
 * A promise that rejects when the person fails, so a scenario stops at its first unexpected ask.
 * @param person - the person.
 * @returns the promise; it never resolves.
 */
export function failed(person: Person): Promise<never> {
  return new Promise((_, reject) => {
    const reject_ = (): void => { reject(person.signal.reason) }
    if (person.signal.aborted) reject_()
    else person.signal.addEventListener('abort', reject_, { once: true })
  })
}
