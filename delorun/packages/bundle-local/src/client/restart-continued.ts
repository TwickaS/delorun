/**
 * The Conversation Definition of the line in a turn that Delorun's restart paused and the new Host continued (contract
 * C19's restart with `resumeChats`, lead decision L385, issue #282).
 *
 * A paused turn writes no `turn/end`, so it stays one open turn, and the new Host continues it with the next step of
 * the same turn: the chat draws it as one turn whose steps go on. What marks the restart is the continuation's first
 * request. A loop instance logs its first request's header with the reason `resume` when the log already holds one
 * (`@deepseek-ai/dsh-agent-loop`), so a new Host's first request carries it. A new turn's first request is in its step 1;
 * a continued turn's is in a later step, since the turn's earlier steps ran before the pause. The line is drawn only for
 * that later step, at the header's place, so it sits between the steps before the pause and the steps after it. A turn
 * continued in the same Host, after a restart that ended without one, has no new loop instance and no line. It adds no
 * Session event.
 * @module @delorun/bundle-local/client/restart-continued
 */
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'

/** The Chat node kind and slot key of the line. */
export const RESTART_CONTINUED_KIND = 'delorun-restart-continued'

/** What the line holds: where the turn went on. */
export interface RestartContinuedData {
  /** The continued turn. */
  readonly turn: number
  /** Its first step on the new Host. */
  readonly step: number
  /** Unix epoch ms of that step's first request. */
  readonly time: number
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    /** A turn Delorun's restart paused and the new Host continued. */
    'delorun-restart-continued': RestartContinuedData
  }
}

/** The state of one resumed request: where it is, and whether it continues a turn. */
interface ContinuedState extends RestartContinuedData {
  /** The `request/header` event's `seq`, where the line is drawn. */
  readonly seq: number
  /** True when the header is in a step after its turn's first. */
  readonly continued: boolean
}

/** The line, placed at the continued turn's first request on the new Host. */
export const restartContinuedDefinition: ConversationNodeDefinition<ContinuedState> = {
  kind: 'delorun-restart-continued-definition',
  target: 'chat',
  match: event => event.type === 'request/header' && event.data.reason === 'resume' ? { id: String(event.seq), role: 'start' } : null,
  start: (_context, match) => {
    const { event, location } = match
    if (event.type !== 'request/header') throw new Error('delorun-restart-continued start requires a request/header')
    const at = location.kind === 'step' ? { turn: location.turn.turn, step: location.step.step } : undefined
    return { turn: at?.turn ?? 0, step: at?.step ?? 0, time: event.time, seq: event.seq, continued: at !== undefined && at.step > 1 }
  },
  update: context => context.state,
  buildViewNode: context => context.state?.continued !== true
    ? null
    : {
      key: context.key,
      kind: RESTART_CONTINUED_KIND,
      id: context.id,
      target: 'chat',
      anchorSeq: context.state.seq,
      location: context.start?.location ?? { kind: 'unresolved' },
      visibility: 'visible',
      // At turn level, as upstream's turn-error row; without it the row folds into the turn's collapsed steps.
      groupTree: 'turn',
      data: { turn: context.state.turn, step: context.state.step, time: context.state.time },
    },
}
