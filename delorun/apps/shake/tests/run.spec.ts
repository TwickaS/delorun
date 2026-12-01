import { describe, expect, it } from 'vitest'
import type { Finished } from '../src/harness/processes.ts'
import type { BenchRoot } from '../src/harness/roots.ts'
import { createInterrupt } from '../src/interrupt.ts'
import { exitCode } from '../src/report.ts'
import { checkScript, runScenario, shake, type Prepared, type RunContext, type ShakeDriver } from '../src/run.ts'
import { scenario, text, type Scenario } from '../src/scenario.ts'
import type { ModelStub, StubExchange } from '../src/standins/model.ts'

/** What the fake machine did, in order. */
type Events = string[]

const root = (name: string, events: Events, refuse = false): BenchRoot => ({
  path: `/fake/${name}`,
  home: `/fake/${name}/home`,
  delorunHome: `/fake/${name}/home/.delorun`,
  tmp: `/fake/${name}/tmp`,
  dispose() {
    events.push(`dispose ${name}`)
    if (refuse) throw new Error(`${name} would not go`)
  },
})

const finished = (lines: readonly string[]): Finished => ({ code: 0, signal: null, startedAt: 0, firstOutputAt: undefined, endedAt: 0, lines: lines.map(line => ({ at: 0, stream: 'stdout', text: line })), timedOut: false })

/** A stand-in model whose turn requests a scenario adds with `answer()`. */
function fakeModel(events: Events): ModelStub & { answer(): void } {
  const exchanges: StubExchange[] = []
  return {
    baseURL: 'http://127.0.0.1:1',
    exchanges,
    unscripted: 0,
    script() {},
    answer() { exchanges.push({ turn: true } as StubExchange) },
    async close() { events.push('close model') },
  }
}

interface Fake {
  readonly events: Events
  readonly run: RunContext
  readonly model: ModelStub & { answer(): void }
}

/**
 * A run on a fake machine.
 * @param options - what fails.
 * @returns the run and what it did.
 */
function fake(options: { readonly modelFails?: boolean, readonly rootRefuses?: boolean } = {}): Fake {
  const events: Events = []
  const model = fakeModel(events)
  let roots = 0
  const driver: ShakeDriver = {
    newRoot: () => root(`scenario-${String(++roots)}`, events, options.rootRefuses),
    startModel: async () => {
      if (options.modelFails) throw new Error('port in use')
      return model
    },
    copyHome: () => { events.push('copy home') },
    start: async () => {
      events.push('start')
      return 'http://127.0.0.1:2/?token=t'
    },
    link: async () => 'http://127.0.0.1:2/?token=u',
    connect: async () => ({
      studio: { chat: async () => 's1', send: async () => {}, chats: async () => ['s1'], history: async () => '', rows: async () => [] },
      reconnect: async () => {},
      close: () => { events.push('close studio') },
    }),
    delorun: async (_home, args) => {
      if (args[0] === 'stop') events.push('delorun stop')
      return finished(args[0] === 'logs' ? ['home log line'] : [])
    },
    freshInstall: async (_home, delorunHome) => {
      events.push(`fresh install ${delorunHome}`)
      return finished([])
    },
    stop: async () => { events.push('stop') },
    openPage: async () => { throw new Error('no browser in specs') },
  }
  return { events, model, run: { driver, interrupt: createInterrupt(), warnings: [], log: () => {} } }
}

const prepared = (events: Events): Prepared => ({
  template: root('template', events),
  launcher: '/fake/launcher.js',
  trust: {
    logMode: (mode) => { events.push(`log ${mode}`) },
    serveTampered: async () => {
      events.push('serve tampered')
      return '0.4.0'
    },
    reset: () => { events.push('reset trust') },
  },
})

const declared = (run: Scenario['run'], model: Scenario['model'] = []): Scenario => scenario({ id: 'fake', title: 'A fake scenario', sets: ['pr'], prompts: 0, model, run })

const FACTS = { commit: 'c0ffee', sets: ['fake'], keep: false }

describe('one scenario', () => {
  it('reports a failing step with its text and the home log, and still cleans up', async () => {
    const { events, run } = fake()
    const outcome = await runScenario(declared(async ({ step }) => {
      step('the chats are listed')
      throw new Error('the studio lists []')
    }), prepared(events), false, run)
    expect(outcome).toMatchObject({ outcome: 'failed', failure: { step: 'the chats are listed', message: 'the studio lists []' }, logTail: ['home log line'] })
    expect(events).toEqual(['copy home', 'start', 'reset trust', 'close studio', 'stop', 'close model', 'dispose scenario-1'])
  })

  it('gives a scenario fresh installs in its own root and the trust handle, and puts the channel and log back after a failure', async () => {
    const { events, run } = fake()
    const homes: string[] = []
    const outcome = await runScenario(declared(async ({ trust, freshInstall }) => {
      trust.logMode('silent')
      expect(await trust.serveTampered()).toBe('0.4.0')
      homes.push((await freshInstall('silent-home')).home)
      throw new Error('the install did not warn')
    }), prepared(events), false, run)
    expect(outcome.failure?.message).toBe('the install did not warn')
    expect(homes).toEqual(['/fake/scenario-1/home/silent-home'])
    expect(events).toEqual(['copy home', 'start', 'log silent', 'serve tampered', 'fresh install /fake/scenario-1/home/silent-home', 'reset trust', 'close studio', 'stop', 'close model', 'dispose scenario-1'])
  })

  it('refuses a fresh install whose folder is not one plain name inside the scenario\'s home', async () => {
    const { events, run } = fake()
    for (const name of ['../escape', 'a/b', '', '.hidden']) {
      const outcome = await runScenario(declared(async ({ freshInstall }) => { await freshInstall(name) }), prepared(events), false, run)
      expect(outcome.failure?.message).toBe(`a fresh install's folder is one plain name, not ${JSON.stringify(name)}`)
    }
    expect(events.filter(event => event.startsWith('fresh install'))).toEqual([])
  })

  it('makes the changes a restart is given while Delorun is stopped, before it starts again', async () => {
    const { events, run } = fake()
    const outcome = await runScenario(declared(async ({ restart }) => {
      await restart(() => { events.push('edit the profile') })
    }), prepared(events), false, run)
    expect(outcome.outcome).toBe('passed')
    expect(events.slice(0, 5)).toEqual(['copy home', 'start', 'delorun stop', 'edit the profile', 'start'])
  })

  it('fails when the model has replies left that no turn took', async () => {
    const { events, run, model } = fake()
    const outcome = await runScenario(declared(async () => { model.answer() }, [text('one'), text('two')]), prepared(events), false, run)
    expect(outcome.failure).toEqual({ step: 'the model\'s script', message: 'the model\'s script has 1 reply(ies) left unused: the scenario ran fewer turns than it scripted' })
  })

  it('passes when every reply was taken', async () => {
    const { events, run, model } = fake()
    const outcome = await runScenario(declared(async () => { model.answer() }, [text('one')]), prepared(events), false, run)
    expect(outcome.outcome).toBe('passed')
  })

  it('records a cleanup step that fails as a warning, without failing the scenario', async () => {
    const { events, run } = fake({ rootRefuses: true })
    const outcome = await runScenario(declared(async () => {}), prepared(events), false, run)
    expect(outcome.outcome).toBe('passed')
    expect(run.warnings).toEqual(['removing the root of fake failed: scenario-1 would not go'])
  })
})

describe('the model script check', () => {
  it('names turn requests beyond the script', () => {
    const { model } = fake()
    expect(() => { checkScript(declared(async () => {}), { ...model, unscripted: 2 }) }).toThrow('the model got 2 turn request(s) beyond its script')
  })
})

describe('a run', () => {
  it('exits 1 with a completed report when a scenario fails', async () => {
    const { events, run } = fake()
    const report = await shake([declared(async () => { throw new Error('boom') })], FACTS, async () => prepared(events), run)
    expect(report.status).toBe('completed')
    expect(exitCode(report)).toBe(1)
  })

  it('writes an error report naming the harness step, runs the deferred cleanups and exits 2', async () => {
    const { events, run } = fake()
    const report = await shake([declared(async () => {})], FACTS, async (defer, step) => {
      defer(() => { events.push('close channel') })
      step('install the template home')
      throw new Error('the launcher install failed')
    }, run)
    expect(report).toMatchObject({ status: 'error', error: { step: 'install the template home', message: 'the launcher install failed' }, scenarios: [] })
    expect(events).toEqual(['close channel'])
    expect(exitCode(report)).toBe(2)
  })

  it('writes an error report when a scenario\'s stand-in model does not start, keeping the scenarios before it', async () => {
    const { events, run } = fake({ modelFails: true })
    const report = await shake([declared(async () => {})], FACTS, async () => prepared(events), run)
    expect(report).toMatchObject({ status: 'error', error: { step: 'start the stand-in model', message: 'port in use' } })
    expect(events).toEqual(['dispose scenario-1'])
    expect(exitCode(report)).toBe(2)
  })

  it('on an interrupt, cleans up the scenario in flight, reports it and exits 130', async () => {
    const { events, run } = fake()
    const report = await shake([declared(async ({ step }) => {
      step('wait for a turn that never ends')
      run.interrupt.trigger('SIGINT')
      await new Promise(() => {})
    })], FACTS, async (defer) => {
      defer(() => { events.push('close channel') })
      return prepared(events)
    }, run)
    expect(report.status).toBe('interrupted')
    expect(report.scenarios).toMatchObject([{ outcome: 'failed', failure: { step: 'wait for a turn that never ends', message: 'the run was interrupted by SIGINT' } }])
    expect(events).toEqual(['copy home', 'start', 'reset trust', 'close studio', 'stop', 'close model', 'dispose scenario-1', 'close channel'])
    expect(exitCode(report)).toBe(130)
  })

  it('on an interrupt during the preparation, runs no scenario', async () => {
    const { run } = fake()
    const report = await shake([declared(async () => {})], FACTS, async () => {
      run.interrupt.trigger('SIGTERM')
      return new Promise<never>(() => {})
    }, run)
    expect(report).toMatchObject({ status: 'interrupted', scenarios: [] })
    expect(exitCode(report)).toBe(130)
  })
})
