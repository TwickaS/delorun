import { describe, expect, it } from 'vitest'
import { authCookie, openFrame, parseDownlink, rpcBody, rpcValue, sessionIdOf, TurnRecorder, within } from '../src/studio-client.ts'

describe('the studio client', () => {
  it('takes the dsh-auth cookie from the start link\'s answer', () => {
    expect(authCookie(['other=1; Path=/', 'dsh-auth-abc=v.1; Path=/; HttpOnly'])).toBe('dsh-auth-abc=v.1')
    expect(() => authCookie(['other=1'])).toThrow('no dsh-auth cookie')
  })

  it('wraps a unary call and reads its value or its error', () => {
    expect(rpcBody('session/create', { cwd: '/p' }, 'r1')).toEqual({ type: 'client-request', rpcId: 'r1', method: 'session/create', payload: { args: { request: { cwd: '/p' } } } })
    expect(rpcBody('session/list', {}, 'r2', '_request')).toEqual({ type: 'client-request', rpcId: 'r2', method: 'session/list', payload: { args: { _request: {} } } })
    expect(rpcBody('pluginInventory/list', {}, 'r3', null)).toEqual({ type: 'client-request', rpcId: 'r3', method: 'pluginInventory/list', payload: { args: {} } })
    expect(rpcValue('session/create', 'r1', { type: 'server-response', rpcId: 'r1', result: { ok: true, value: { sessionId: 's' } } })).toEqual({ sessionId: 's' })
    expect(() => rpcValue('session/create', 'r1', { type: 'server-response', rpcId: 'r1', result: { ok: false, error: { code: 'x' } } })).toThrow('session/create failed: {"code":"x"}')
    expect(() => rpcValue('session/create', 'r1', { type: 'server-response', rpcId: 'r2', result: { ok: true } })).toThrow('no server-response')
    expect(() => rpcValue('session/create', 'r1', { type: 'other', rpcId: 'r1', result: { ok: true } })).toThrow('no server-response')
    expect(() => rpcValue('session/create', 'r1', { type: 'server-response', rpcId: 'r1', result: 'ok' })).toThrow('no server-response')
    expect(() => rpcValue('session/create', 'r1', null)).toThrow('no server-response')
  })

  it('opens a stream and reads the mux\'s frames', () => {
    expect(JSON.parse(openFrame('s1', 'session/follow', { activate: true }))).toEqual({ type: 'open', streamId: 's1', endpoint: 'session/follow', payload: { args: { request: { activate: true } } } })
    expect(parseDownlink('{"type":"item","streamId":"s1","value":{"type":"snapshot"}}')).toEqual({ type: 'item', streamId: 's1', value: { type: 'snapshot' } })
    expect(parseDownlink('{"type":"end","streamId":"s1"}')).toEqual({ type: 'end', streamId: 's1' })
    expect(parseDownlink('{"type":"error","streamId":"s1","error":{"code":"x"}}')).toEqual({ type: 'error', streamId: 's1', error: { code: 'x' } })
    expect(() => parseDownlink('{"type":"other","streamId":"s1"}')).toThrow('not a stream frame')
    expect(() => parseDownlink('{"type":"item"}')).toThrow('not a stream frame')
    expect(() => parseDownlink('[]')).toThrow('not a stream frame')
  })

  it('records the first text, each tool call and result, and the turn\'s end', async () => {
    const recorder = new TurnRecorder()
    const event = (type: string, data: unknown): unknown => ({ type: 'event', event: { type, data } })
    const chunk = (type: string): unknown => ({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type } } })
    recorder.take('noise', 1)
    recorder.take({ type: 'snapshot' }, 2)
    recorder.take({ type: 'assistant-stream', frame: { type: 'start' } }, 3)
    recorder.take({ type: 'assistant-stream', frame: 'bad' }, 3)
    recorder.take({ type: 'assistant-stream', frame: { type: 'chunk', chunk: 'bad' } }, 3)
    recorder.take(chunk('reasoning-delta'), 4)
    recorder.take({ type: 'event', event: 'bad' }, 5)
    recorder.take({ type: 'event', event: { type: 'turn/start' } }, 5)
    recorder.take(event('tool/call', { callId: 'c1' }), 10)
    recorder.take(event('tool/call', { callId: 7 }), 10)
    recorder.take(event('tool/result', { message: { toolCallId: 'c1' } }), 12)
    recorder.take(event('tool/call', { callId: 'c2' }), 13)
    recorder.take(event('tool/result', { message: { toolCallId: 'c2', isError: true } }), 14)
    recorder.take(event('tool/call', { callId: 'c3' }), 15)
    recorder.take(event('tool/result', { message: { toolCallId: 'c3' }, error: { code: 'x' } }), 16)
    recorder.take(event('tool/result', { message: { toolCallId: 'unknown' } }), 17)
    recorder.take(event('tool/result', { message: 'bad' }), 17)
    recorder.take(chunk('text-delta'), 20)
    recorder.take(chunk('text-delta'), 21)
    recorder.take(event('turn/end', { reason: { kind: 'completed' } }), 30)
    recorder.take(event('turn/end', { reason: { kind: 'error' } }), 31)
    await recorder.ended
    expect(recorder.times()).toEqual({
      firstText: 20,
      end: 30,
      endReason: 'completed',
      tools: [
        { callId: 'c1', call: 10, result: 12, isError: false },
        { callId: 'c2', call: 13, result: 14, isError: true },
        { callId: 'c3', call: 15, result: 16, isError: true },
      ],
    })
    const bare = new TurnRecorder()
    bare.take(event('turn/end', {}), 5)
    expect(bare.times()).toMatchObject({ end: 5, endReason: undefined })
  })

  it('fails the wait for a turn when the follow stream fails first', async () => {
    const recorder = new TurnRecorder()
    recorder.fail('session/follow ended')
    await expect(recorder.ended).rejects.toThrow('session/follow ended')
    new TurnRecorder().fail('nobody waits')
  })

  it('reads the created chat\'s id', () => {
    expect(sessionIdOf({ sessionId: 's1', agentPreset: 'p' })).toBe('s1')
    expect(() => sessionIdOf({ sessionId: '' })).toThrow('no session id')
    expect(() => sessionIdOf({})).toThrow('no session id')
    expect(() => sessionIdOf('s1')).toThrow('no session id')
  })

  it('waits for a promise no longer than its deadline', async () => {
    await expect(within(Promise.resolve(3), 1000, 'three')).resolves.toBe(3)
    await expect(within(Promise.reject(new Error('own')), 1000, 'three')).rejects.toThrow('own')
    await expect(within(new Promise(() => {}), 5, 'nothing')).rejects.toThrow('nothing did not happen within 0.005 seconds')
  })
})
