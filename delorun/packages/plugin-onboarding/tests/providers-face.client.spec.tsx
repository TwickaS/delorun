import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { createProvidersFace } from '../src/client/providers-face.ts'
import { DIRECTORY } from './directory.fixture.ts'

const ok = <T,>(value: T) => Promise.resolve({ ok: true as const, value })
const refused = Promise.resolve({ ok: false as const, error: { message: 'no' } })

/** A context whose remote namespaces answer what the specs give. */
function remote(change: { readonly settings?: unknown; readonly mutate?: unknown; readonly discover?: unknown; readonly directory?: unknown } = {}) {
  const set = vi.fn(() => ok(undefined))
  const mutate = vi.fn(() => ('mutate' in change ? change.mutate : ok({})))
  const discoverModels = vi.fn(() => ('discover' in change ? change.discover : ok([{ id: 'm1', name: 'Model one' }, { id: 'm2' }])))
  const view = { namespaces: [{ ns: 'llm-pi-ai', value: { providers: { openai: { baseURL: 'https://x' } } }, base: {}, revision: 7 }] }
  const ctx = {
    remote: {
      llm: { listConfigurableProviders: vi.fn(() => ('directory' in change ? change.directory : ok([
        { provider: 'openai', displayName: 'OpenAI', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], defaultBaseURL: 'https://api.openai.com/v1', nativeAuth: { env: ['OPENAI_API_KEY'], oauth: false }, baseURLEnv: ['X'] },
        { provider: 'gateway', displayName: 'Gateway', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'gateway'], declared: true },
      ]))), discoverModels },
      settings: { describe: vi.fn(() => ('settings' in change ? change.settings : ok(view))), mutate },
      credentials: { set },
    },
  } as never as Context
  return { face: createProvidersFace(ctx), set, mutate, discoverModels }
}

describe('the providers service', () => {
  it('reads the directory, and reads nothing when the harness refuses or throws', async () => {
    const entries = await remote().face.directory()
    expect(entries?.map(each => [each.provider, each.authEnv, each.baseURLEnv, each.declared])).toEqual([['openai', ['OPENAI_API_KEY'], ['X'], undefined], ['gateway', [], [], true]])
    expect(await remote({ directory: refused }).face.directory()).toBeUndefined()
    expect(await remote({ directory: Promise.reject(new Error('down')) }).face.directory()).toBeUndefined()
  })

  it('asks the free model list with the typed key and the route\'s endpoint, and counts the models', async () => {
    const { face, discoverModels } = remote()
    expect(await face.probe(DIRECTORY[1]!, 'sk-abc', undefined)).toEqual({ kind: 'works', models: 2, defaultModel: 'Model one' })
    // No route is named: a named catalogue route is answered from installed models, without a request that carries the key.
    expect(discoverModels).toHaveBeenCalledWith('llm-pi-ai', { api: 'openai-completions', apiKey: 'sk-abc', baseURL: 'https://api.openai.com/v1' })
    expect(await face.probe(DIRECTORY[1]!, 'sk-abc', 'http://h')).toMatchObject({ kind: 'works' })
    expect(discoverModels).toHaveBeenLastCalledWith('llm-pi-ai', { api: 'openai-completions', apiKey: 'sk-abc', baseURL: 'https://api.openai.com/v1' })
    expect(await remote({ discover: ok([]) }).face.probe(DIRECTORY[0]!, 'k', undefined)).toEqual({ kind: 'works', models: 0, defaultModel: undefined })
    expect(await remote({ discover: refused }).face.probe(DIRECTORY[1]!, 'k', undefined)).toEqual({ kind: 'failed' })
    expect(await remote({ discover: Promise.reject(new Error('down')) }).face.probe(DIRECTORY[1]!, 'k', undefined)).toEqual({ kind: 'failed' })
  })

  it('names the conventional reference in the profile and then stores the key under it', async () => {
    const { face, set, mutate } = remote()
    const entry = { ...DIRECTORY[1]!, settingsPath: ['providers', 'openai'] }
    expect(await face.save(entry, 'sk-abc', undefined)).toBe(true)
    expect(mutate).toHaveBeenCalledWith('llm-pi-ai', [{ op: 'set', path: ['providers', 'openai', 'apiKeyEnv'], value: 'OPENAI_API_KEY' }], 7)
    expect(set).toHaveBeenCalledWith('OPENAI_API_KEY', 'sk-abc')
  })

  it('creates a profile that holds the typed base URL, and writes no profile for a route whose profile already names its reference', async () => {
    const created = remote()
    expect(await created.face.save({ ...DIRECTORY[3]! }, 'k', 'http://h')).toBe(true)
    expect(created.mutate).toHaveBeenCalledWith('llm-pi-ai', [{ op: 'set', path: ['providers', 'gateway'], value: { apiKeyEnv: 'GATEWAY_API_KEY', baseURL: 'http://h' } }], 7)
    const deepseek = remote({ settings: ok({ namespaces: [{ ns: 'llm-deepseek', value: { apiKeyEnv: 'DEEPSEEK_API_KEY' }, revision: 1 }] }) })
    expect(await deepseek.face.save(DIRECTORY[0]!, 'k', undefined)).toBe(true)
    expect(deepseek.mutate).not.toHaveBeenCalled()
    expect(deepseek.set).toHaveBeenCalledWith('DEEPSEEK_API_KEY', 'k')
  })

  it('reports a key that was not saved, and stores nothing when the profile write is refused', async () => {
    const refusedWrite = remote({ mutate: refused })
    expect(await refusedWrite.face.save(DIRECTORY[1]!, 'k', undefined)).toBe(false)
    expect(refusedWrite.set).not.toHaveBeenCalled()
    expect(await remote({ settings: refused }).face.save(DIRECTORY[1]!, 'k', undefined)).toBe(false)
    expect(await remote({ settings: Promise.reject(new Error('down')) }).face.save(DIRECTORY[1]!, 'k', undefined)).toBe(false)
  })

  it('claims nothing for a catalogue provider whose listing cannot check a key, and sends no request', async () => {
    const { face, discoverModels } = remote()
    for (const provider of ['typesafe', 'openrouter', 'huggingface', 'nvidia']) {
      const entry = { provider, displayName: provider, settingsNs: 'llm-pi-ai', settingsPath: ['providers', provider], authEnv: ['X_API_KEY'], baseURLEnv: [] }
      expect(await face.probe(entry, 'sk-abc', undefined)).toEqual({ kind: 'unchecked' })
    }
    expect(discoverModels).not.toHaveBeenCalled()
  })

  it('asks an endpoint offer\'s models over the OpenAI protocol without naming a route', async () => {
    const { face, discoverModels } = remote()
    const offer = { provider: 'custom-endpoint', displayName: 'Endpoint', settingsNs: 'llm-pi-ai', settingsPath: [], declared: true, authEnv: [], baseURLEnv: [] }
    expect(await face.probe(offer, 'sk-abc', 'https://gw.example/v1')).toMatchObject({ kind: 'works' })
    expect(discoverModels).toHaveBeenCalledWith('llm-pi-ai', { api: 'openai-completions', apiKey: 'sk-abc', baseURL: 'https://gw.example/v1' })
  })

  it('declares an endpoint under an id made from its name, with the models it listed, and then stores the key', async () => {
    const { face, set, mutate } = remote()
    expect(await face.declareCustom({ name: 'Company gateway', baseURL: 'https://gw.example/v1', key: 'sk-abc' })).toBe(true)
    expect(mutate).toHaveBeenCalledWith('llm-pi-ai', [{
      op: 'set', path: ['providers', 'company-gateway'],
      value: { displayName: 'Company gateway', apiKeyEnv: 'COMPANY_GATEWAY_API_KEY', api: 'openai-completions', baseURL: 'https://gw.example/v1', models: [{ id: 'm1', name: 'Model one' }, { id: 'm2', name: 'm2' }] },
    }], 7)
    expect(set).toHaveBeenCalledWith('COMPANY_GATEWAY_API_KEY', 'sk-abc')
  })

  it('does not declare an endpoint that listed no models, whose profile write is refused, or whose name makes no id', async () => {
    const request = { name: 'Gateway', baseURL: 'https://gw.example/v1', key: 'k' }
    const empty = remote({ discover: ok([]) })
    expect(await empty.face.declareCustom(request)).toBe(false)
    expect(empty.mutate).not.toHaveBeenCalled()
    expect(await remote({ discover: refused }).face.declareCustom(request)).toBe(false)
    expect(await remote({ settings: refused }).face.declareCustom(request)).toBe(false)
    expect(await remote().face.declareCustom({ ...request, name: '###' })).toBe(false)
    const written = remote({ mutate: refused })
    expect(await written.face.declareCustom(request)).toBe(false)
    expect(written.set).not.toHaveBeenCalled()
    expect(await remote({ discover: Promise.reject(new Error('down')) }).face.declareCustom(request)).toBe(false)
  })

  it('declares a found local server with a placeholder Authorization header in place of a key, and stores no key', async () => {
    const { face, set, mutate } = remote()
    expect(await face.declareLocal({ kind: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', models: ['llama3'] })).toBe(true)
    // pi-ai's OpenAI-compatible protocol refuses a route with neither a key nor an Authorization header, before any request.
    expect(mutate).toHaveBeenCalledWith('llm-pi-ai', [{
      op: 'set', path: ['providers', 'ollama'],
      value: { displayName: 'Ollama', api: 'openai-completions', baseURL: 'http://127.0.0.1:11434/v1', headers: { Authorization: 'Bearer local' }, models: [{ id: 'llama3', name: 'llama3' }] },
    }], 7)
    expect(set).not.toHaveBeenCalled()
  })

  it('declares no local server on another host, and leaves a route already declared as it is', async () => {
    const remoteHost = remote()
    expect(await remoteHost.face.declareLocal({ kind: 'ollama', baseURL: 'http://192.0.2.10:11434/v1', models: ['llama3'] })).toBe(false)
    expect(remoteHost.mutate).not.toHaveBeenCalled()
    const taken = remote({ settings: ok({ namespaces: [{ ns: 'llm-pi-ai', value: { providers: { ollama: { api: 'openai-completions' } } }, base: {}, revision: 2 }] }) })
    expect(await taken.face.declareLocal({ kind: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', models: ['llama3'] })).toBe(false)
    expect(taken.mutate).not.toHaveBeenCalled()
  })

  it('drops a local route\'s placeholder header when the person stores a key for it, and keeps a header of their own', async () => {
    const entry = { provider: 'ollama', displayName: 'Ollama', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'ollama'], declared: true, authEnv: [], baseURLEnv: [] }
    const local = (authorization: string) => remote({ settings: ok({ namespaces: [{
      ns: 'llm-pi-ai', value: { providers: { ollama: { api: 'openai-completions', headers: { Authorization: authorization } } } }, base: {}, revision: 3,
    }] }) })
    const placeholder = local('Bearer local')
    expect(await placeholder.face.save(entry, 'k', undefined)).toBe(true)
    // The SDK sends a route's headers after its key's, so the placeholder would otherwise replace the stored key.
    expect(placeholder.mutate).toHaveBeenCalledWith('llm-pi-ai', [
      { op: 'set', path: ['providers', 'ollama', 'apiKeyEnv'], value: 'OLLAMA_API_KEY' },
      { op: 'unset', path: ['providers', 'ollama', 'headers', 'Authorization'] },
    ], 3)
    expect(placeholder.set).toHaveBeenCalledWith('OLLAMA_API_KEY', 'k')
    const own = local('Bearer mine')
    expect(await own.face.save(entry, 'k', undefined)).toBe(true)
    expect(own.mutate).toHaveBeenCalledWith('llm-pi-ai', [{ op: 'set', path: ['providers', 'ollama', 'apiKeyEnv'], value: 'OLLAMA_API_KEY' }], 3)
  })
})
