/**
 * Synthetic ACP client-side payloads shaped like the Vela bridge's wire
 * traffic.
 *
 * The shapes follow ACP v1: one `session/update` notification per streamed
 * chunk or tool event, and one `session/prompt` response per turn. No recorded
 * production traffic is used here.
 *
 * @module @deepseek-ai/dsh-acp/tests/fixtures/vela-acp
 */

import type { SessionUpdate, StopReason, ToolCallContent } from '@agentclientprotocol/sdk'

/**
 * One streamed assistant text chunk.
 * @param text - the chunk text.
 * @returns the `session/update` payload for that chunk.
 */
export function messageChunk(text: string): SessionUpdate {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
}

/**
 * One streamed assistant thought chunk.
 * @param text - the chunk text.
 * @returns the `session/update` payload for that chunk.
 */
export function thoughtChunk(text: string): SessionUpdate {
  return { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } }
}

/**
 * One streamed assistant image chunk, which carries no durable text content.
 * @returns the `session/update` payload for that chunk.
 */
export function imageChunk(): SessionUpdate {
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'image', data: 'AAAA', mimeType: 'image/png' },
  }
}

/**
 * One usage report, which carries no durable DSH event in this slice.
 * @returns the `session/update` payload for that report.
 */
export function usageUpdate(): SessionUpdate {
  return { sessionUpdate: 'usage_update', used: 12, size: 64 }
}

/**
 * One reported tool call.
 * @param toolCallId - the opaque tool call id the external agent owns.
 * @param title - the reported tool title.
 * @param rawInput - the reported raw tool input.
 * @param name - the reported tool name, when the harness sends one.
 * @returns the `session/update` payload for that call.
 */
export function toolCall(
  toolCallId: string,
  title: string,
  rawInput: unknown,
  name?: string,
): SessionUpdate {
  return {
    sessionUpdate: 'tool_call',
    toolCallId,
    title,
    status: 'in_progress',
    kind: 'execute',
    rawInput,
    ...name === undefined ? {} : { name },
  }
}

/**
 * One tool-call update that reports the tool output only as raw output, the
 * way the Vela bridge reports it.
 * @param toolCallId - the opaque tool call id the external agent owns.
 * @param status - the terminal tool status.
 * @param rawOutput - the reported raw tool output.
 * @returns the `session/update` payload for that update.
 */
export function toolCallRawOutputUpdate(
  toolCallId: string,
  status: 'completed' | 'failed',
  rawOutput: unknown,
): SessionUpdate {
  return { sessionUpdate: 'tool_call_update', toolCallId, status, rawOutput }
}

/**
 * One tool-call update carrying a terminal status and the tool output.
 * @param toolCallId - the opaque tool call id the external agent owns.
 * @param status - the terminal tool status.
 * @param text - the reported tool output.
 * @returns the `session/update` payload for that update.
 */
export function toolCallUpdate(
  toolCallId: string,
  status: 'completed' | 'failed',
  text?: string,
): SessionUpdate {
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status,
    ...text === undefined
      ? {}
      : { content: [{ type: 'content', content: { type: 'text', text } }] },
  }
}

/**
 * One tool-call update that reports progress without a terminal status.
 * @param toolCallId - the opaque tool call id the external agent owns.
 * @param text - the reported tool output so far.
 * @returns the `session/update` payload for that update.
 */
export function toolCallProgress(toolCallId: string, text: string): SessionUpdate {
  return toolCallContentUpdate(
    toolCallId,
    'in_progress',
    [{ type: 'content', content: { type: 'text', text } }],
  )
}

/**
 * One tool-call update with explicit reported content.
 * @param toolCallId - the opaque tool call id the external agent owns.
 * @param status - the reported tool status.
 * @param content - the reported tool content.
 * @returns the `session/update` payload for that update.
 */
export function toolCallContentUpdate(
  toolCallId: string,
  status: 'pending' | 'in_progress' | 'completed' | 'failed',
  content: readonly ToolCallContent[],
): SessionUpdate {
  return { sessionUpdate: 'tool_call_update', toolCallId, status, content: [...content] }
}

/** The terminal `session/prompt` reasons this slice translates. */
export const STOP_REASONS = {
  /** The harness finished the turn normally. */
  completed: 'end_turn',
  /** The harness cancelled the turn. */
  cancelled: 'cancelled',
  /** The harness hit its token ceiling. */
  maxTokens: 'max_tokens',
  /** The harness declined the turn. */
  refusal: 'refusal',
} as const satisfies Record<string, StopReason>
