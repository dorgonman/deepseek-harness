/**
 * Request-local omission of replayed OpenAI Completions reasoning fields that
 * the requested model does not declare support for.
 *
 * @module dsh-llm-pi-ai/reasoning-replay
 */

import type { Context as PiContext } from '@earendil-works/pi-ai'

/** Assistant reasoning fields pi-ai replays from a stored thinking-block signature. */
const OPENAI_COMPLETIONS_REASONING_FIELDS = new Set(['reasoning_content', 'reasoning', 'reasoning_text'])

/**
 * Remove replayed plain reasoning-field blocks from assistant messages in one
 * request context. A non-reasoning OpenAI Completions model can stream a
 * `reasoning_content` field that its input then rejects; the block's replay
 * signature is the plain field name. Structured `reasoning_details`, opaque
 * reasoning, and unsigned thinking blocks stay for their own protocol handling.
 * @param context - request-local pi-ai context to project.
 * @returns the input when nothing was omitted, otherwise a copy without the
 *   matching thinking blocks.
 */
export function omitOpenAICompletionsReasoningFields(context: PiContext): PiContext {
  let messages: PiContext['messages'] | undefined
  for (const [index, message] of context.messages.entries()) {
    if (message.role !== 'assistant') continue
    const content = message.content.filter(block =>
      !(block.type === 'thinking' && block.thinkingSignature !== undefined
        && OPENAI_COMPLETIONS_REASONING_FIELDS.has(block.thinkingSignature)))
    if (content.length === message.content.length) continue
    messages ??= context.messages.slice()
    messages[index] = { ...message, content }
  }
  return messages === undefined ? context : { ...context, messages }
}
