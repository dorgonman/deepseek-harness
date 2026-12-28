/** Synthetic Session cuts for the offline raw-history planner. */
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { appendFixtureTurn } from './stable-compaction-fixture.ts'
import { summarizeClosedRawTurns } from './stable-compaction-planner.ts'

type Options = Parameters<typeof summarizeClosedRawTurns>[1]

async function history(seed: readonly SessionEvent[] = []) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  return createUnpublishedSession(ctx, { id: SessionId('synthetic-planner'), seed })
}

function appendText(session: Session, text: string) {
  return session.append('user/message', createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text }],
  }), { surfaceOp: 'append' })
}

function fixture(session: Session, cursor = SessionSeq(session.seq - 1)) {
  const controller = new AbortController()
  const readEvents = vi.fn(session.readEvents.bind(session))
  const cut = { header: session.header, cursor, data: { readEvents } }
  const budget = { contextWindow: 4096, maxTokens: 512, margin: 128 }
  const summarize = vi.fn<Options['summarize']>(async () => JSON.stringify([
    { kind: 'fact', key: 'status', value: 'closed', sourceSeqs: [1] },
  ]))
  const measureDestination = vi.fn<Options['measureDestination']>(() => 30)
  const options: Options = {
    summarizer: { ...budget, acceptsText: true, provider: 'fake', model: 'fixture', outputLimit: 512 },
    destination: budget,
    maxChunks: 4, maxClaims: 4,
    measure: () => 100, measureOutput: () => 20, measureDestination,
    assertUnchanged: () => {}, summarize, signal: controller.signal,
  }
  return { controller, readEvents, cut, options, summarize, measureDestination }
}

it('preserves closed turns, source references and the open tail at a fixed cursor across replay', async () => {
  const live = await history()
  live.append('turn/start', { turn: 1 })
  appendText(live, 'closed fact')
  live.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  live.append('turn/start', { turn: 2 })
  const tail = appendText(live, 'open tail')
  const replay = await history(await live.readEvents())
  // The replay provider can append an interrupted-turn repair after the observed prefix.
  const sessions = [live, replay].map(session => fixture(session, tail.seq))
  live.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  for (const { cut, options, readEvents, summarize, measureDestination } of sessions) {
    const result = await summarizeClosedRawTurns(cut, options)
    expect(JSON.parse(result)).toEqual([{
      kind: 'fact', key: 'status', value: 'closed', conflict: false,
      sources: [{ sessionId: live.id, seq: 1 }],
    }])
    expect(readEvents.mock.calls).toEqual([[0, 5]])
    expect(summarize).toHaveBeenCalledOnce()
    expect(JSON.stringify(summarize.mock.calls[0]?.[0])).toContain('closed fact')
    expect(JSON.stringify(summarize.mock.calls[0]?.[0])).not.toContain('open tail')
    expect(measureDestination).toHaveBeenCalledWith(result, [tail])
  }
})

it('links an oversized tool result to its original event without dropping the transaction', async () => {
  const session = await history()
  const { output } = appendFixtureTurn(session, 1, 'Inspect the result.', 'oversized result')
  const { cut, options, summarize } = fixture(session)
  await summarizeClosedRawTurns(cut, {
    ...options,
    measure: request => JSON.stringify(request.messages).includes('oversized result') ? 4096 : 100,
  })
  const request = summarize.mock.calls[0]?.[0]
  const block = request?.messages[1]?.content[0]
  if (block?.type !== 'text') throw new Error('Missing projected turn')
  expect(JSON.parse(block.text)).toMatchObject([
    { type: 'user/message' },
    { type: 'assistant/message' },
    { type: 'tool/call' },
    { type: 'tool/result', data: { storedAt: { sessionId: session.id, seq: output.seq } } },
    { type: 'assistant/message' },
  ])
  expect(block.text).not.toContain('oversized result')
})

it('keeps a turn open across page boundaries and reads no event beyond the cursor', async () => {
  const session = await history()
  session.append('turn/start', { turn: 1 })
  for (let i = 0; i < 256; i++) appendText(session, String(i))
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const { cut, options, readEvents } = fixture(session)
  await summarizeClosedRawTurns(cut, options)
  expect(readEvents.mock.calls).toEqual([[0, 256], [256, 258]])
})

it.each(['abort', 'stale', 'short'])('fails before summary when the asynchronous page becomes %s', async (mode) => {
  const session = await history()
  session.append('turn/start', { turn: 1 })
  appendText(session, 'closed fact')
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const { cut, options, controller, readEvents, summarize } = fixture(session)
  let stale = false
  readEvents.mockImplementationOnce(async () => {
    const page = await session.readEvents()
    if (mode === 'abort') controller.abort(new Error('aborted'))
    if (mode === 'stale') stale = true
    return mode === 'short' ? page.slice(0, 2) : page
  })
  await expect(summarizeClosedRawTurns(cut, {
    ...options, assertUnchanged() { if (stale) throw new Error('stale') },
  })).rejects.toThrow(mode === 'short' ? 'incomplete session observation' : mode)
  expect(summarize).not.toHaveBeenCalled()
})
