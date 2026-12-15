import type { ContentBlock, Message, ToolCallBlock, ToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { SummarizationInput } from './summarizer.ts'

/**
 * Shorten completed text-only work for the Hybrid transcript. An answer must
 * follow in the same turn. A reused call id in another step cannot qualify it.
 * @param input - replayed region and its session-local event positions.
 * @param tailChars - configured pruner tail in Unicode code points.
 * @returns the original input or a summary-only view with source references.
 */
export function projectToolOutcomes(input: SummarizationInput, tailChars?: number): SummarizationInput {
  const { origins, messages } = input
  if (origins === undefined || tailChars === undefined || tailChars === 0) return input

  const answers = new Map<number, number>()
  const results = new Map<string, ToolResultMessage>()
  const replacements = new Map<Message, Message>()
  const key = (turn: number, step: number, id: string) => `${turn}:${step}:${id}`
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message === undefined) continue
    const origin = origins.get(message)
    if (origin === undefined) continue
    const { turn, step } = origin
    if (message.role === 'tool') {
      if (message.isError === false && (answers.get(turn) ?? 0) > step) {
        results.set(key(turn, step, message.toolCallId), message)
      }
      continue
    }
    if (message.role !== 'assistant') continue
    if (!message.content.some(block => block.type === 'tool-call')) {
      if (message.content.some(block => block.type === 'text' && block.text.trim().length > 0)) answers.set(turn, step)
      continue
    }

    const shorten = (call: ToolCallBlock): ContentBlock => {
      const result = results.get(key(turn, step, call.id))
      if (result === undefined || result.content.length !== 1) return call
      const block = result.content[0]
      const source = origins.get(result)
      if (source === undefined || block?.type !== 'text') return call
      // Bound allocation even for manual compaction of a large unpruned result.
      const tail = Array.from(block.text.slice(-2 * tailChars)).slice(-tailChars).join('')
      const excerpt = tail === block.text ? tail : '[result tail]\n' + tail
      const label = `[tool ${call.name} succeeded, session event ${source.seq}]`
      if (excerpt.length + label.length >= block.text.length + call.arguments.length) return call
      replacements.set(result, { ...result, content: [{ type: 'text', text: excerpt }] })
      return { type: 'text', text: label }
    }
    const content = message.content.map(block => block.type === 'tool-call' ? shorten(block) : block)
    if (content.some((block, index) => block !== message.content[index])) replacements.set(message, { ...message, content })
  }

  return replacements.size === 0 ? input : { ...input, messages: messages.map(message => replacements.get(message) ?? message) }
}
