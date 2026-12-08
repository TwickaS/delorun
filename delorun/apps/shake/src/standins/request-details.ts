/**
 * What a scenario reads from a Messages or Chat Completions request beyond what the stand-in model needs to answer it:
 * the tools the Host offered the model, the text of each tool result the request carries back, all the text it showed
 * the model, and the model it named. A scenario checks a plugin's tool through them: the Host offers it once the plugin's row is active,
 * and a call it ran returns the tool's own text.
 *
 * @module @delorun/shake/standins/request-details
 */

/** A JSON object. */
type JsonRecord = Readonly<Record<string, unknown>>

/** What a request showed of the turn. */
export interface RequestDetails {
  /** The names of the tools the request offered the model, in its order. */
  readonly tools: readonly string[]
  /** The tool results its last message carries, each with its text. */
  readonly results: readonly ToolResultText[]
  /** Every text the request showed the model: its system prompt, then each message's text blocks, joined by newlines. */
  readonly text: string
  /** The model the request named, or `''` when it named none. */
  readonly model: string
}

/** One tool result's text. */
export interface ToolResultText {
  /** The tool call's id. */
  readonly id: string
  /** Its text blocks, joined by newlines; a plain string content as it is. */
  readonly text: string
}

/**
 * Whether a value is a non-array object.
 * @param value - the value.
 * @returns whether it is.
 */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * A tool result's content as text.
 * @param content - the `content` of a `tool_result` block: a string, or a list of blocks.
 * @returns the text.
 */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(isRecord).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text as string).join('\n')
}

/**
 * The text a request shows the model.
 * @param body - the parsed body.
 * @returns the system prompt and the text of every message, in order, joined by newlines.
 */
function shownText(body: JsonRecord): string {
  const parts = [contentText(body.system)]
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) if (isRecord(message)) parts.push(contentText(message.content))
  }
  return parts.filter(part => part !== '').join('\n')
}

/**
 * The details of a parsed Messages request body.
 * @param body - the body.
 * @returns the tools it offered, the text of the tool results it carries, all the text it shows and the model it names.
 */
export function requestDetails(body: unknown): RequestDetails {
  if (!isRecord(body)) return { tools: [], results: [], text: '', model: '' }
  const tools = Array.isArray(body.tools) ? body.tools.filter(isRecord).map(tool => tool.name).filter((name): name is string => typeof name === 'string') : []
  const last: unknown = Array.isArray(body.messages) ? body.messages.at(-1) : undefined
  const results = isRecord(last) && Array.isArray(last.content)
    ? last.content.filter(isRecord).filter(block => block.type === 'tool_result' && typeof block.tool_use_id === 'string')
      .map(block => ({ id: block.tool_use_id as string, text: contentText(block.content) }))
    : []
  return { tools, results, text: shownText(body), model: typeof body.model === 'string' ? body.model : '' }
}

/**
 * The messages after a Chat Completions request's last assistant message: the tool results it carries back.
 * @param messages - the request's messages.
 * @returns the `tool` messages after the last assistant message, in order.
 */
function trailingToolMessages(messages: readonly unknown[]): JsonRecord[] {
  const trailing: JsonRecord[] = []
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!isRecord(message) || message.role !== 'tool') break
    trailing.unshift(message)
  }
  return trailing
}

/**
 * The details of a parsed Chat Completions request body: the tools are `tools[].function.name`, the tool results are the
 * `tool` messages after the last assistant message, and the system prompt is a `system` (or `developer`) message.
 * @param body - the body.
 * @returns the tools it offered, the text of the tool results it carries, all the text it shows and the model it names.
 */
export function chatRequestDetails(body: unknown): RequestDetails {
  if (!isRecord(body)) return { tools: [], results: [], text: '', model: '' }
  const tools = Array.isArray(body.tools)
    ? body.tools.filter(isRecord).map(tool => isRecord(tool.function) ? tool.function.name : undefined).filter((name): name is string => typeof name === 'string')
    : []
  const messages: readonly unknown[] = Array.isArray(body.messages) ? body.messages : []
  const results = trailingToolMessages(messages).filter(message => typeof message.tool_call_id === 'string')
    .map(message => ({ id: message.tool_call_id as string, text: contentText(message.content) }))
  const text = messages.filter(isRecord).map(message => contentText(message.content)).filter(part => part !== '').join('\n')
  return { tools, results, text, model: typeof body.model === 'string' ? body.model : '' }
}

/**
 * The tool call ids a Chat Completions request carries results for.
 * @param body - the parsed body.
 * @returns the ids of the `tool` messages after the last assistant message.
 */
export function chatToolResultIds(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body.messages)) return []
  return trailingToolMessages(body.messages).map(message => message.tool_call_id).filter((id): id is string => typeof id === 'string')
}
