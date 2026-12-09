/**
 * The person of a shake scenario: the only thing that answers when Delorun waits on a decision. Every ask reaches it
 * through one of its channels (see `seams.ts`), must match an expectation the scenario declared, and is counted; an
 * unexpected ask fails the scenario at once with its kind and text, and at the end the count must equal the
 * scenario's `prompts`, with no expectation left unmet.
 *
 * Not counted, so never sent here: the person's own messages and the onboarding form.
 *
 * @module @delorun/shake/person/person
 */

/** What Delorun asks for. */
export type AskKind =
  /** The approval service's `approval/request`: a tool, an escalation, a consent card, a seat's relayed approval. */
  | 'approval'
  /** A question from the model (`user-questions/request`). */
  | 'question'
  /** A device's pairing request, which the studio's device card shows. */
  | 'device'
  /** A stdio MCP server's start, held for the person's consent. */
  | 'mcp-consent'
  /** A studio route the person calls with a confirmation (`confirmed`, `confirmedRisk`, `acknowledged`). */
  | 'confirmation'
  /** A question a CLI command asks on its terminal. */
  | 'terminal'

/** Every kind, in the order a report lists them. */
export const ASK_KINDS: readonly AskKind[] = ['approval', 'question', 'device', 'mcp-consent', 'confirmation', 'terminal']

/** One ask as a channel saw it. */
export interface Ask {
  readonly kind: AskKind
  /** The words the person is shown, which an expectation matches. */
  readonly text: string
  /** An approval's tool, which pairs it with its `approval/asked` record in the session log. */
  readonly tool?: string
}

/** The person's answer to one ask. */
export type Decision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny' }
  /** A value the channel sends as it is: a question's answers, a device's typed code, a terminal line. */
  | { readonly kind: 'answer'; readonly value: unknown }

/** An ask the scenario declared, and how the person answers it. */
export interface Expectation {
  /** Answer yes. */
  allow(): Expectation
  /** Answer no. */
  deny(): Expectation
  /**
   * Answer with a value.
   * @param value - what the channel sends. A card's answer may be a promise, such as a device's code that the scenario
   *   learns only once the device has asked: the card channel waits for it before it answers.
   */
  answer(value: unknown): Expectation
  /**
   * Expect this ask this many times in all; once by default.
   * @param count - a whole number of at least 1.
   */
  times(count: number): Expectation
}

interface Expected {
  readonly kind: AskKind
  readonly match: RegExp
  decision: Decision | undefined
  remaining: number
  readonly declared: number
}

/** The error an unexpected ask, or a count that differs, fails the scenario with. */
export class PromptCountError extends Error {
  override readonly name = 'PromptCountError'
}

/**
 * Show an ask in one line.
 * @param ask - the ask.
 * @returns its kind and text, the text quoted.
 */
export function describeAsk(ask: Ask): string {
  return `${ask.kind} ${JSON.stringify(ask.text.length > 300 ? `${ask.text.slice(0, 300)}…` : ask.text)}`
}

/** The person of one scenario. */
export class Person {
  readonly #expected: Expected[] = []
  readonly #seen: Ask[] = []
  readonly #failure = new AbortController()

  /** Aborted, with a {@link PromptCountError}, at the first unexpected ask; a runner races its scenario against it. */
  get signal(): AbortSignal {
    return this.#failure.signal
  }

  /** Every ask so far, in order, expected or not. */
  get asks(): readonly Ask[] {
    return [...this.#seen]
  }

  /**
   * Declare an ask the scenario will meet.
   * @param kind - its kind.
   * @param match - a pattern its text must match; a string matches as a case-sensitive substring.
   * @returns the expectation, whose answer the scenario sets next.
   */
  expect(kind: AskKind, match: RegExp | string): Expectation {
    // A global or sticky pattern keeps its last index between tests, so a second matching ask would look unexpected.
    const pattern = typeof match === 'string' ? new RegExp(match.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u') : new RegExp(match.source, match.flags.replaceAll(/[gy]/gu, ''))
    const entry: Expected = { kind, match: pattern, decision: undefined, remaining: 1, declared: 1 }
    this.#expected.push(entry)
    const decide = (decision: Decision): Expectation => {
      if (entry.decision !== undefined) throw new Error(`the expectation of ${kind} ${String(entry.match)} already has its answer`)
      entry.decision = decision
      return expectation
    }
    const expectation: Expectation = {
      allow: () => decide({ kind: 'allow' }),
      deny: () => decide({ kind: 'deny' }),
      answer: value => decide({ kind: 'answer', value }),
      times: count => {
        if (!Number.isSafeInteger(count) || count < 1) throw new Error(`an expectation is met at least once, not ${String(count)} times`)
        Object.assign(entry, { remaining: count, declared: count })
        return expectation
      },
    }
    return expectation
  }

  /**
   * Take one ask from a channel and answer it. The ask is counted whether or not it was expected; an unexpected one
   * fails the scenario at once and is denied, so nothing proceeds on an answer nobody gave.
   * @param ask - the ask.
   * @returns the declared answer, or a denial when the ask was not expected.
   */
  ask(ask: Ask): Decision {
    this.#seen.push(ask)
    const entry = this.#expected.find(candidate => candidate.remaining > 0 && candidate.kind === ask.kind && candidate.match.test(ask.text))
    if (entry === undefined) {
      this.fail(`an unexpected prompt: ${describeAsk(ask)}`)
      return { kind: 'deny' }
    }
    if (entry.decision === undefined) {
      this.fail(`the expectation of ${entry.kind} ${String(entry.match)} has no answer: call allow(), deny() or answer()`)
      return { kind: 'deny' }
    }
    entry.remaining -= 1
    return entry.decision
  }

  /**
   * Ask the person to confirm a studio action the scenario is about to take, such as applying a change with
   * `confirmedRisk` or accepting an update with `acknowledged`; the scenario sends the confirmation only on yes.
   * @param text - the words the studio shows with its confirmation.
   * @returns whether the person confirmed.
   */
  confirm(text: string): boolean {
    const decision = this.ask({ kind: 'confirmation', text })
    return decision.kind === 'allow' || (decision.kind === 'answer' && Boolean(decision.value))
  }

  /**
   * Fail the scenario now. The first failure is the one reported.
   * @param message - what went wrong.
   */
  fail(message: string): void {
    if (!this.#failure.signal.aborted) this.#failure.abort(new PromptCountError(message))
  }

  /**
   * Check the end of a scenario: no failure, every expectation met, and exactly `prompts` asks.
   * @param prompts - the scenario's declared number of prompts.
   * @param found - differences a cross-check found, such as approvals in the session logs the person never saw.
   * @throws {PromptCountError} with every difference found.
   */
  finish(prompts: number, found: readonly string[] = []): void {
    if (this.#failure.signal.aborted) throw this.#failure.signal.reason
    const problems: string[] = [...found]
    for (const entry of this.#expected) {
      if (entry.remaining > 0) problems.push(`expected ${entry.kind} ${String(entry.match)} ${String(entry.declared)} time(s), met ${String(entry.declared - entry.remaining)}`)
    }
    if (this.#seen.length !== prompts) {
      problems.push(`the scenario declares ${String(prompts)} prompt(s) and met ${String(this.#seen.length)}${this.#seen.length === 0 ? '' : `: ${this.#seen.map(describeAsk).join('; ')}`}`)
    }
    if (problems.length > 0) throw new PromptCountError(problems.join('\n'))
  }
}

/**
 * A new person, with no expectations.
 * @returns the person.
 */
export function createPerson(): Person {
  return new Person()
}
