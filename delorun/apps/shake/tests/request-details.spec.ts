import { describe, expect, it } from 'vitest'
import { requestDetails } from '../src/standins/request-details.ts'

describe('a Messages request\'s details', () => {
  it('lists the tools it offers, in order', () => {
    expect(requestDetails({ tools: [{ name: 'show_view' }, { name: 'read' }, { description: 'no name' }], messages: [] }).tools).toEqual(['show_view', 'read'])
  })

  it('reads each tool result\'s text, from a string or from text blocks', () => {
    const body = {
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'a' }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'a', content: 'The view is on screen.' },
            { type: 'tool_result', tool_use_id: 'b', content: [{ type: 'text', text: 'one' }, { type: 'image' }, { type: 'text', text: 'two' }] },
            { type: 'text', text: 'not a result' },
          ],
        },
      ],
    }
    expect(requestDetails(body).results).toEqual([{ id: 'a', text: 'The view is on screen.' }, { id: 'b', text: 'one\ntwo' }])
  })

  it('reads nothing from a body that is not a request', () => {
    expect(requestDetails(undefined)).toEqual({ tools: [], results: [], text: '', model: '' })
    expect(requestDetails({ messages: [{ content: 'plain' }] })).toEqual({ tools: [], results: [], text: 'plain', model: '' })
    expect(requestDetails({ model: 'deepseek-v4-pro', messages: [] }).model).toBe('deepseek-v4-pro')
  })

  it('reads the text it shows the model: the system prompt, then each message\'s text blocks', () => {
    const body = {
      system: [{ type: 'text', text: 'You are Delorun.' }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Your Delorun, the one that runs this studio and this chat.' }, { type: 'image' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'a' }] },
        { role: 'user', content: 'Which Delorun runs this chat?' },
      ],
    }
    expect(requestDetails(body).text).toBe('You are Delorun.\nYour Delorun, the one that runs this studio and this chat.\nWhich Delorun runs this chat?')
  })
})
