/** Create a complete synthetic tool transaction for compaction tests. */
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm/types'
import type { Session } from '@deepseek-ai/dsh-session'

/**
 * Append a closed turn with a tool call and a follow-up message.
 * @param session - In-memory Session to populate.
 * @param turn - Distinct turn number used to derive the tool call ID.
 * @param user - Text or content blocks to submit.
 * @param result - Text returned by the fixture tool.
 * @returns The original Session events, including the transaction's source sequences.
 */
export function appendFixtureTurn(session: Session, turn: number, user: string | UserMessage['content'], result: string) {
  const callId = brandString<ToolCallId>(`fixture-${turn}`)
  const model = { provider: 'fixture', model: 'fixture' }
  session.append('turn/start', { turn })
  const input = session.append('user/message', createUserMessage({
    content: typeof user === 'string' ? [{ type: 'text', text: user }] : user,
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn, step: 1 })
  const assistant = session.append('assistant/message', {
    turn,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id: callId, name: 'fixture_read', arguments: '{}' }],
      source: model,
    }),
  }, { surfaceOp: 'append' })
  const call = session.append('tool/call', { turn, step: 1, callId, name: 'fixture_read', arguments: '{}' })
  const output = session.append('tool/result', {
    turn,
    step: 1,
    message: createToolResultMessage({ callId, content: [{ type: 'text', text: result }], isError: false }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('step/start', { turn, step: 2 })
  const followUp = session.append('assistant/message', {
    turn,
    step: 2,
    stream: [],
    message: createAssistantMessage({
      content: [{ type: 'text', text: 'Fixture result inspected.' }],
      source: model,
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 2 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return { input, assistant, call, output, followUp }
}
