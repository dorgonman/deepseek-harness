import LlmRuntime, {
  createUserMessage, LlmAdapter, LlmAttemptId, markAgentLoopRequest,
} from '@deepseek-ai/dsh-llm'
import type { LlmRequestPrice, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { memoryContext } from './context.ts'
import { fixtureLive, fixtureRestored } from './fixtures.ts'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'

const price = (inputTokens: number): LlmRequestPrice => ({
  assurance: 'exact',
  pricingIdentity: 'test-tokenizer@1+test-template@1',
  generation: 'test-generation',
  projectionId: `sha256:${'0'.repeat(64)}`,
  inputTokens,
  completionTokens: 4,
  marginTokens: 2,
})

class ReceiptAdapter extends LlmAdapter {
  dispatches = 0

  override prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    return Promise.resolve({
      model: { provider, id: model, name: model, context: { contextWindow: 15 }, defaultMaxTokens: 4 },
      stream: () => this.stream(),
      preparePricedRequest: () => Promise.resolve(model === 'unverified' ? undefined : {
        price: price(model === 'fits' ? 9 : 10),
        stream: () => this.stream(),
      }),
    })
  }

  override async * stream(): AsyncIterable<StreamChunk> {
    this.dispatches++
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('request admission receipts', () => {
  it.each([
    { model: 'fits', inputTokens: 9, verdict: 'accepted', reason: 'within-window', dispatches: 1 },
    { model: 'exceeds', inputTokens: 10, verdict: 'refused', reason: 'context-window-exceeded', dispatches: 0 },
  ] as const)('records $verdict audit metadata and restores it without changing history', async (expected) => {
    const ctx = await memoryContext()
    await ctx.plugin(SessionStore)
    await ctx.plugin(LlmRuntime)
    const adapter = new ReceiptAdapter()
    ctx.llm.registerAdapter(['receipt-route'], adapter)
    const session = await fixtureLive(ctx, SessionId('admission-receipt'))
    const message = createUserMessage({
      content: [{ type: 'text', text: 'private request body' }], source: { kind: 'user' },
    })
    session.append('user/message', message, { surfaceOp: 'append' })
    const attemptId = LlmAttemptId(`${session.id}:1`)
    const prepared = await ctx.llm.prepareCall({ provider: 'receipt-route', model: expected.model })
    const chunks = []
    for await (const chunk of prepared.stream(markAgentLoopRequest({
      ...prepared.config, messages: [message], sessionId: session.id,
    }, attemptId))) chunks.push(chunk)

    expect(adapter.dispatches).toBe(expected.dispatches)
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish', reason: expected.dispatches === 1 ? { kind: 'stop' } : {
        kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' },
      },
    })
    const events = await session.readEvents()
    const receipt = events.at(-1)
    if (receipt?.type !== 'request/admission' || !('requestId' in receipt.data)) {
      throw new Error('expected a priced admission receipt')
    }
    expect(receipt.time).toBeGreaterThan(0)
    expect(receipt.data.requestId).not.toBe('')
    expect(receipt).toEqual({
      type: 'request/admission', seq: 1, time: receipt.time, ignorable: true,
      data: {
        requestId: receipt.data.requestId, attemptId, provider: 'receipt-route', model: expected.model,
        contextWindow: 15, completionSource: 'adapter-default', price: price(expected.inputTokens),
        verdict: expected.verdict, reason: expected.reason,
      },
    })
    const restored = fixtureRestored(
      ctx,
      session.id,
      JSON.parse(JSON.stringify(events)) as SessionEvent[],
      JSON.parse(JSON.stringify(session.header)) as SessionHeader,
      SessionLogOffset(0),
      'detached',
    )
    expect((await restored.readEvents()).at(1)).toEqual(receipt)
    expect(restored.deriveMessages()).toEqual([message])
    expect(restored.requestHeader()).toBeUndefined()
  })

  it('leaves the durable log unchanged when the adapter cannot qualify the request', async () => {
    const ctx = await memoryContext()
    await ctx.plugin(SessionStore)
    await ctx.plugin(LlmRuntime)
    const adapter = new ReceiptAdapter()
    ctx.llm.registerAdapter(['receipt-route'], adapter)
    const session = await fixtureLive(ctx, SessionId('admission-receipt'))
    for await (const _chunk of ctx.llm.stream({
      provider: 'receipt-route', model: 'unverified', messages: [], sessionId: session.id,
    })) { /* drain */ }
    expect(adapter.dispatches).toBe(1)
    expect(await session.readEvents()).toEqual([])
  })
})
