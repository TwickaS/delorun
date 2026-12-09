import { describe, expect, it } from 'vitest'
import type { Finished } from '../src/harness/processes.ts'
import type { BenchRoot } from '../src/harness/roots.ts'
import { createInterrupt } from '../src/interrupt.ts'
import type { Person } from '../src/person/person.ts'
import { exitCode } from '../src/report.ts'
import { checkScript, runScenario, shake, type Prepared, type RunContext, type ShakeDriver } from '../src/run.ts'
import { scenario, text, type Scenario } from '../src/scenario.ts'
import type { ModelStub, StubExchange } from '../src/standins/model.ts'
import { CREATOR_PRESET } from '../src/studio.ts'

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
    openAIBaseURL: 'http://127.0.0.1:1/v1',
    port: 1,
    exchanges,
    unscripted: 0,
    script() {},
    scriptFor() {},
    answer() { exchanges.push({ turn: true } as StubExchange) },
    async close() { events.push('close model') },
  }
}

interface Fake {
  readonly events: Events
  readonly run: RunContext
  readonly model: ModelStub & { answer(): void }
  /** Each call that reached the studio: its method's name, then every argument it got. */
  readonly calls: (readonly unknown[])[]
  /** Deliver an approval to the person, as the studio's `$events` stream does; the person's answer comes back. */
  approval(toolName: string): string
}

/**
 * A run on a fake machine.
 * @param options - what fails.
 * @returns the run and what it did.
 */
function fake(options: { readonly modelFails?: boolean, readonly rootRefuses?: boolean, readonly logged?: readonly string[] } = {}): Fake {
  const events: Events = []
  const model = fakeModel(events)
  const calls: (readonly unknown[])[] = []
  const called = <T>(name: string, answer: T) => async (...args: unknown[]): Promise<T> => {
    calls.push([name, ...args])
    return answer
  }
  let roots = 0
  let watching: Person | undefined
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
      studio: {
        chat: called('chat', 's1'), send: called('send', undefined), begin: called('begin', 's1'), prompt: called('prompt', undefined),
        post: called('post', { status: 200, body: {} }), chats: called('chats', ['s1']), history: called('history', ''), rows: called('rows', []),
        remote: called('remote', undefined),
      },
      reconnect: async () => { events.push('studio reconnects') },
      close: () => { events.push('close studio') },
    }),
    delorun: async (_home, args) => {
      if (args[0] !== 'logs') events.push(`delorun ${args.join(' ')}`)
      return finished(args[0] === 'logs' ? ['home log line'] : [])
    },
    freshInstall: async (_home, delorunHome) => {
      events.push(`fresh install ${delorunHome}`)
      return finished([])
    },
    command: async (_home, program, args) => {
      events.push(`command ${[program, ...args].join(' ')}`)
      return finished([])
    },
    stop: async () => { events.push('stop') },
    openPage: async () => { throw new Error('no browser in specs') },
    watch: async person => {
      events.push('person watches')
      watching = person
      return { close: async () => { events.push('person stops'); watching = undefined } }
    },
    terminal: async () => { throw new Error('no terminal in specs') },
    logBaseline: () => ({ since: 0 }),
    uncounted: () => options.logged ?? [],
  }
  const approval = (toolName: string): string => {
    if (watching === undefined) throw new Error('nobody watches the studio')
    return watching.ask({ kind: 'approval', text: `${toolName}: a reason` }).kind
  }
  return { events, model, calls, approval, run: { driver, interrupt: createInterrupt(), warnings: [], log: () => {} } }
}

const prepared = (events: Events): Prepared => ({
  template: root('template', events),
  launcher: '/fake/launcher.js',
  launcherPackage: '/fake/delorun-0.0.1-bench.tgz',
  packs: '/fake/packs',
  trust: {
    current: '0.5.0',
    logReachable: true,
    origin: 'http://127.0.0.1:1',
    root: 3,
    logMode: (mode) => { events.push(`log ${mode}`) },
    serveTampered: async () => {
      events.push('serve tampered')
      return '0.6.0'
    },
    serveUpdated: async () => {
      events.push('serve updated')
      return '0.5.1'
    },
    serveUnhealthy: async () => {
      events.push('serve unhealthy')
      return '0.5.2'
    },
    serveMigrated: async () => {
      events.push('serve migrated')
      return '0.6.1'
    },
    serveNeighbour: async () => {
      events.push('serve neighbour')
      return '0.5.3'
    },
    reset: () => { events.push('reset trust') },
  },
})

const declared = (run: Scenario['run'], model: Scenario['model'] = []): Scenario => scenario({ id: 'fake', title: 'A fake scenario', sets: ['pr'], prompts: 0, model, run })

const FACTS = { commit: 'c0ffee', sets: ['fake'], keep: false }

describe('one scenario', () => {
  it('passes every argument of a studio call through to the studio, the optional ones included', async () => {
    const { events, run, calls } = fake()
    const outcome = await runScenario(declared(async ({ studio }) => {
      await studio.chat('make a plugin', 'project', CREATOR_PRESET)
      await studio.send('s1', 'and another')
      await studio.begin('a long turn')
      await studio.prompt('s1', 'meanwhile')
      await studio.post('/delorun/changes/restart', { wait: true })
      await studio.chats()
      await studio.history('s2', 's1')
      await studio.rows()
      await studio.remote('workspace/create', { request: { path: 'project' } })
    }), prepared(events), false, run)
    expect(outcome.outcome).toBe('passed')
    expect(calls).toEqual([
      ['chat', 'make a plugin', 'project', CREATOR_PRESET],
      ['send', 's1', 'and another'],
      ['begin', 'a long turn'],
      ['prompt', 's1', 'meanwhile'],
      ['post', '/delorun/changes/restart', { wait: true }],
      ['chats'],
      ['history', 's2', 's1'],
      ['rows'],
      ['remote', 'workspace/create', { request: { path: 'project' } }],
    ])
  })

  it('reports a failing step with its text and the home log, and still cleans up', async () => {
    const { events, run } = fake()
    const outcome = await runScenario(declared(async ({ step }) => {
      step('the chats are listed')
      throw new Error('the studio lists []')
    }), prepared(events), false, run)
    expect(outcome).toMatchObject({ outcome: 'failed', failure: { step: 'the chats are listed', message: 'the studio lists []' }, logTail: ['home log line'] })
    expect(events).toEqual(['copy home', 'start', 'person watches', 'reset trust', 'person stops', 'close studio', 'stop', 'close model', 'dispose scenario-1'])
  })

  it('gives a scenario fresh installs in its own root and the trust handle, and puts the channel and log back after a failure', async () => {
    const { events, run } = fake()
    const homes: string[] = []
    const outcome = await runScenario(declared(async ({ trust, freshInstall }) => {
      trust.logMode('silent')
      expect(await trust.serveTampered()).toBe('0.6.0')
      homes.push((await freshInstall('silent-home')).home)
      throw new Error('the install did not warn')
    }), prepared(events), false, run)
    expect(outcome.failure?.message).toBe('the install did not warn')
    expect(homes).toEqual(['/fake/scenario-1/home/silent-home'])
    expect(events).toEqual(['copy home', 'start', 'person watches', 'log silent', 'serve tampered', 'fresh install /fake/scenario-1/home/silent-home', 'reset trust', 'person stops', 'close studio', 'stop', 'close model', 'dispose scenario-1'])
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
    expect(events.slice(0, 9)).toEqual(['copy home', 'start', 'person watches', 'person stops', 'delorun stop', 'edit the profile', 'start', 'studio reconnects', 'person watches'])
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

describe('the prompt count', () => {
  const counted = (prompts: number, run: Scenario['run']): Scenario => scenario({ id: 'counted', title: 'Counted', sets: ['pr'], prompts, model: [], run })

  it('fails a scenario that expects no prompt when a test-only plugin adds one approval, at once', async () => {
    const { events, run, approval } = fake()
    let refused: unknown
    const outcome = await runScenario(counted(0, async ({ step, delorun }) => {
      step('the plugin runs')
      expect(approval('test-only-plugin')).toBe('deny')
      await new Promise(resolve => setTimeout(resolve, 20))
      // The steps still running after the failure start nothing more.
      await delorun(['status']).catch((error: unknown) => { refused = error })
    }), prepared(events), false, run)
    expect(outcome).toMatchObject({ outcome: 'failed', failure: { step: 'the plugin runs', message: 'an unexpected prompt: approval "test-only-plugin: a reason"' }, prompts: { declared: 0, met: 1 } })
    expect(String(refused)).toContain('an unexpected prompt')
    expect(events, 'no command ran after the failure, and the cleanup waited for the steps').not.toContain('delorun status')
    expect(events.indexOf('person stops')).toBeGreaterThan(-1)
  })

  it('fails a scenario that expects one approval when it is gone, and passes when it comes', async () => {
    const missing = fake()
    const gone = await runScenario(counted(1, async ({ person }) => { person.expect('approval', /^test-only-plugin: /u).allow() }), prepared(missing.events), false, missing.run)
    expect(gone).toMatchObject({ outcome: 'failed', failure: { step: 'the prompt count' }, prompts: { declared: 1, met: 0 } })
    expect(gone.failure?.message).toContain('the scenario declares 1 prompt(s) and met 0')
    const present = fake()
    const came = await runScenario(counted(1, async ({ person }) => {
      person.expect('approval', /^test-only-plugin: /u).allow()
      expect(present.approval('test-only-plugin')).toBe('allow')
    }), prepared(present.events), false, present.run)
    expect(came).toMatchObject({ outcome: 'passed', prompts: { declared: 1, met: 1 } })
  })

  it('fails on an approval in the session logs the person never saw', async () => {
    const { events, run } = fake({ logged: ['approval "bash: make" in session.jsonl, which the person never saw'] })
    const outcome = await runScenario(counted(0, async () => {}), prepared(events), false, run)
    expect(outcome.failure).toEqual({ step: 'the prompt count', message: 'approval "bash: make" in session.jsonl, which the person never saw' })
  })

  it('signs the studio client and the person in again after an update, without stopping or starting Delorun', async () => {
    const { events, run } = fake()
    const outcome = await runScenario(counted(0, async ({ delorun, whileHostRestarts }) => {
      expect(await whileHostRestarts(async () => (await delorun(['update', '--yes'])).code)).toBe(0)
      await expect(whileHostRestarts(async () => { throw new Error('the update failed') })).rejects.toThrow('the update failed')
    }), prepared(events), false, run)
    expect(outcome.outcome).toBe('passed')
    expect(events.slice(0, 10)).toEqual(['copy home', 'start', 'person watches', 'person stops', 'delorun update --yes', 'studio reconnects', 'person watches', 'person stops', 'studio reconnects', 'person watches'])
  })

  it('watches the studio again after a restart', async () => {
    const { events, run } = fake()
    await runScenario(counted(0, async ({ restart }) => { await restart() }), prepared(events), false, run)
    expect(events.filter(event => event.startsWith('person') || event === 'delorun stop')).toEqual(['person watches', 'person stops', 'delorun stop', 'person watches', 'person stops'])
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
    expect(events).toEqual(['copy home', 'start', 'person watches', 'reset trust', 'person stops', 'close studio', 'stop', 'close model', 'dispose scenario-1', 'close channel'])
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
