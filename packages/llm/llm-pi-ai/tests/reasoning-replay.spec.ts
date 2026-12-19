/** Non-reasoning Chat Completions routes must not replay a reasoning field their input rejects. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import type { AssistantMessage, Context as PiContext } from '@earendil-works/pi-ai'
import { omitOpenAICompletionsReasoningFields } from '../src/reasoning-replay.ts'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.unstubAllEnvs()
  await closeMockServers()
})

const tool = {
  name: 'lookup',
  description: 'Look up a value.',
  parameters: { type: 'object', properties: { key: { type: 'number' } }, required: ['key'] },
}

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

function contextWith(content: AssistantMessage['content']): PiContext {
  return {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 0 },
      {
        role: 'assistant',
        content,
        api: 'openai-completions',
        provider: 'gateway',
        model: 'local',
        usage,
        stopReason: 'stop',
        timestamp: 0,
      },
    ],
  }
}

function toolCallEvents(): string[] {
  return [
    JSON.stringify({ choices: [{ index: 0, delta: {
      role: 'assistant',
      content: 'source text',
      reasoning_content: 'source reasoning',
      tool_calls: [{
        index: 0,
        id: 'call_1',
        type: 'function',
        function: { name: 'lookup', arguments: JSON.stringify({ key: 1 }) },
      }],
    }, finish_reason: null }] }),
    JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }),
    '[DONE]',
  ]
}

async function drive(
  model: Record<string, unknown>,
  compat?: Record<string, unknown>,
): Promise<{ assistant: Record<string, unknown>; first: Awaited<ReturnType<typeof assemble>>; requests: unknown[] }> {
  vi.stubEnv('REASONING_REPLAY_KEY', 'test-key')
  const server = await mockServer([{ events: toolCallEvents() }, { events: textEvents }])
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmPiAi, {
    providers: {
      gateway: {
        api: 'openai-completions',
        baseURL: server.url,
        apiKeyEnv: 'REASONING_REPLAY_KEY',
        ...compat === undefined ? {} : { compat },
        models: [model],
      },
    },
  })
  const prompt = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Look up one value.' }] })
  const first = await assemble(ctx, { provider: 'gateway', model: String(model['id']), messages: [prompt], tools: [tool] })
  expect(first.finish).toEqual({ kind: 'tool-calls' })
  const call = first.message.content.find(block => block.type === 'tool-call')
  if (call?.type !== 'tool-call') throw new Error('expected a tool call')
  const second = await assemble(ctx, {
    provider: 'gateway',
    model: String(model['id']),
    messages: [
      prompt,
      first.message,
      createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: 'value' }], isError: false }),
    ],
    tools: [tool],
  })
  expect(second.finish).toEqual({ kind: 'stop' })
  const request = server.requests[1] as { messages?: Record<string, unknown>[] }
  const assistant = request.messages?.find(message => message.role === 'assistant')
  if (assistant === undefined) throw new Error('expected an assistant message in the follow-up request')
  return { assistant, first, requests: server.requests }
}

describe('OpenAI Completions reasoning-field replay', () => {
  it.each(['reasoning_content', 'reasoning', 'reasoning_text'])('omits the plain %s field from assistant messages', (field) => {
    const original = contextWith([
      { type: 'thinking', thinking: 'hidden reasoning', thinkingSignature: field },
      { type: 'text', text: 'answer' },
      { type: 'toolCall', id: 'call_1', name: 'lookup', arguments: { key: 1 } },
    ])
    const projected = omitOpenAICompletionsReasoningFields(original)
    expect(projected).not.toBe(original)
    expect(projected.messages[1]).toMatchObject({
      role: 'assistant',
      content: [
        { type: 'text', text: 'answer' },
        { type: 'toolCall', id: 'call_1', name: 'lookup', arguments: { key: 1 } },
      ],
    })
    const assistant = original.messages[1]
    expect(assistant?.content).toContainEqual({ type: 'thinking', thinking: 'hidden reasoning', thinkingSignature: field })
  })

  it('keeps detailed, opaque, and unsigned thinking blocks', () => {
    const blocks: AssistantMessage['content'] = [
      { type: 'thinking', thinking: 'detail', thinkingSignature: '[{"type":"reasoning.text","text":"detail"}]' },
      { type: 'thinking', thinking: 'opaque', thinkingSignature: '{"field":"reasoning_content","reasoning_opaque":"secret"}' },
      { type: 'thinking', thinking: 'unsigned' },
    ]
    const original = contextWith(blocks)
    expect(omitOpenAICompletionsReasoningFields(original)).toBe(original)
  })

  it('returns the same context when no plain reasoning field is replayed', () => {
    const original = contextWith([{ type: 'text', text: 'answer' }])
    expect(omitOpenAICompletionsReasoningFields(original)).toBe(original)
  })

  it('does not replay reasoning_content to a model declared non-reasoning', async () => {
    const { assistant, first, requests } = await drive({ id: 'local', reasoningEfforts: false })
    expect(first.message.content).toContainEqual({ type: 'reasoning', text: 'source reasoning' })
    const replay = (first.message.source as { replayState?: { blocks?: readonly unknown[] } }).replayState
    expect(replay?.blocks).toContainEqual({ type: 'reasoning', thinkingSignature: 'reasoning_content' })
    expect(assistant).not.toHaveProperty('reasoning_content')
    expect(assistant).toMatchObject({
      role: 'assistant',
      tool_calls: [{
        id: 'call_1',
        type: 'function',
        function: { name: 'lookup', arguments: JSON.stringify({ key: 1 }) },
      }],
    })
    expect(JSON.stringify(requests[0])).not.toContain('reasoning_content')
  })

  it('still replays reasoning_content to a model declared reasoning-capable', async () => {
    const { assistant } = await drive({ id: 'reasoner', reasoningEfforts: { low: 'low' } })
    expect(assistant).toMatchObject({ role: 'assistant', reasoning_content: 'source reasoning' })
    expect(assistant).toHaveProperty('tool_calls')
  })

  it('keeps thinking-as-text conversion when the route declares it', async () => {
    const { assistant } = await drive(
      { id: 'local', reasoningEfforts: false },
      { requiresThinkingAsText: true },
    )
    expect(assistant).not.toHaveProperty('reasoning_content')
    expect(JSON.stringify(assistant['content'])).toContain('source reasoning')
  })
})
