/** Shared persistence semantics and SQLite plugin activation. @module */
import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createLiveSession, MemorySessionDataService, replaySessionFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import LlmRuntime, { createUserMessage, LlmAdapter, LlmAttemptId, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import { meta, oneTurnLog, runPersistenceContract } from '../../session-persistence/tests/contract.ts'
import { persistenceFixture } from './fixtures/persistence.ts'
import { headSegment, storedEvents } from './fixtures/store.ts'

runPersistenceContract('sqlite', async () => {
  const fixture = await persistenceFixture()
  const backend = await fixture.mount('sqlite')
  return {
    context: backend.context,
    persistence: backend.persistence,
    dispose: () => backend.provider.dispose(),
    reopen: async () => {
      const reopened = await fixture.mount('sqlite')
      return { persistence: reopened.persistence, dispose: () => reopened.provider.dispose() }
    },
  }
})

describe('request admission persistence', () => {
  it.each(['sqlite', 'jsonl'] as const)('restores the final refusal from a cold %s store', async (storage) => {
    const fixture = await persistenceFixture()
    const { context, persistence } = await fixture.mount(storage)
    await context.plugin(MemorySessionDataService)
    await context.plugin(LlmRuntime)
    const price = {
      assurance: 'exact',
      pricingIdentity: 'fixture-tokenizer@1+fixture-template@1',
      generation: 'fixture-generation',
      projectionId: 'sha256:' + 'a'.repeat(64),
      inputTokens: 10,
      completionTokens: 4,
      marginTokens: 2,
    } as const
    let dispatches = 0
    class ReceiptAdapter extends LlmAdapter {
      override prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
        return Promise.resolve({
          model: { provider, id: model, name: model, context: { contextWindow: 15 } },
          stream: () => this.stream(),
          preparePricedRequest: () => Promise.resolve({ price, stream: () => this.stream() }),
        })
      }

      override async * stream(): AsyncIterable<StreamChunk> {
        dispatches++
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    context.llm.registerAdapter(['receipt-fixture'], new ReceiptAdapter())
    const session = await createLiveSession(context, { id: meta('cold-admission').id })
    const writer = await persistence.create(session.header)
    const message = createUserMessage({
      content: [{ type: 'text', text: 'fixture prompt body' }], source: { kind: 'user' },
    })
    session.append('user/message', message, { surfaceOp: 'append' })
    const attemptId = LlmAttemptId(session.id + ':1')
    const prepared = await context.llm.prepareCall({
      provider: 'receipt-fixture', model: 'fixture-model', maxTokens: 4,
    })
    const chunks = []
    for await (const chunk of prepared.stream(markAgentLoopRequest({
      ...prepared.config, messages: [message], sessionId: session.id,
    }, attemptId))) chunks.push(chunk)

    expect(dispatches).toBe(0)
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } },
    })
    expect((await session.readEvents()).map(event => event.type)).toEqual(['user/message', 'request/admission'])
    await expect(context.sessions.flush(session, writer)).resolves.toBe(true)
    await expect(context.sessions.flush(session, {})).resolves.toBe(false)
    await context.fiber.dispose()

    const reopened = await fixture.mount(storage)
    const reader = await reopened.persistence.open(session.id, 'read')
    try {
      const { events, eventState } = await reader.read()
      expect(events.map(event => event.type)).toEqual(['user/message', 'request/admission'])
      await reopened.context.plugin(MemorySessionDataService)
      const restored = replaySessionFixture(reopened.context, {
        id: session.id,
        events,
        header: reader.header,
        inheritedEventCount: reader.inheritedEventCount,
        eventState,
      })
      const receipt = (await restored.readEvents()).find(event => event.type === 'request/admission')
      if (receipt?.type !== 'request/admission' || !('requestId' in receipt.data)) {
        throw new Error('expected the persisted priced admission receipt')
      }
      expect(receipt).toMatchObject({ ignorable: true, seq: 1 })
      expect(receipt.data.requestId).toMatch(/^[0-9a-f-]{36}$/)
      expect(receipt.data).toEqual({
        requestId: receipt.data.requestId, attemptId, provider: 'receipt-fixture', model: 'fixture-model',
        contextWindow: 15, completionSource: 'explicit', price,
        verdict: 'refused', reason: 'context-window-exceeded',
      })
      expect(restored.deriveMessages()).toEqual([message])
    } finally {
      await reader.close()
    }
  })
})

describe('SQLite persistence plugin', () => {
  it('registers the service before creating the database and initializes on first create', async () => {
    const fixture = await persistenceFixture()
    const { persistence } = await fixture.mount('sqlite')
    expect(persistence).toBeDefined()
    expect(await persistence.list()).toEqual([])
    expect(await readdir(fixture.root)).toEqual([])
    const writer = await persistence.create(meta('first-create'))
    await writer.flush()
    await writer.close()
    expect(await readdir(join(fixture.root, '.segments'))).toContain('sessions.sqlite')
  })

  it('stores one complete logical event stream in an independent root segment', async () => {
    const fixture = await persistenceFixture()
    const { persistence, context } = await fixture.mount('sqlite')
    const header = meta('root-segment', '/workspace')
    const events = oneTurnLog()
    const writer = await persistence.create(header)
    await writer.append(events)
    await writer.close()
    await context.fiber.dispose()
    const db = new DatabaseSync(join(fixture.root, '.segments', 'sessions.sqlite'))
    try {
      const stored = db.prepare('SELECT header FROM sessions WHERE session_id = ?').get(header.id)
      expect(JSON.parse(String(stored?.header))).toEqual({ ...header, delegationDepth: 0 })
      const head = headSegment(db, header.id)
      expect(db.prepare('SELECT parent_id, base_seq FROM segments WHERE segment_id = ?').get(head)).toEqual({ parent_id: null, base_seq: 0 })
      expect(storedEvents(db, head)).toEqual(events)
    } finally {
      db.close()
    }
  })

  it('keeps the default JSONL provider independent of SQLite storage', async () => {
    const fixture = await persistenceFixture()
    const { persistence } = await fixture.mount('jsonl')
    const writer = await persistence.create(meta('default-jsonl', '/workspace'))
    await writer.append(oneTurnLog())
    await writer.close()
    expect(await readdir(fixture.root)).not.toContain('.segments')
  })

  it('drains live Session events before provider disposal', async () => {
    const fixture = await persistenceFixture()
    const { persistence, context } = await fixture.mount('sqlite')
    await context.plugin(MemorySessionDataService)
    const session = await createLiveSession(context, { id: meta('shutdown-drain').id })
    await persistence.create(session.header)
    const events = [
      session.append('turn/start', { turn: 1 }),
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]
    await context.fiber.dispose()
    const reopened = await fixture.mount('sqlite')
    const reader = await reopened.persistence.open(session.id, 'read')
    expect((await reader.read()).events).toEqual(events)
    await reader.close()
  })

  it('reports the final write of buffered live events after provider disposal closes handles', async () => {
    const fixture = await persistenceFixture()
    const { persistence, context, provider } = await fixture.mount('sqlite')
    await context.plugin(MemorySessionDataService)
    const batches: (readonly SessionId[])[] = []
    context.on('session-persistence/flush', (ids) => { batches.push(ids) })
    const session = await createLiveSession(context, { id: meta('shutdown-notified').id })
    await persistence.create(session.header)
    persistence.drainFlushed()
    batches.length = 0
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await provider.dispose()
    expect(batches).toEqual([[session.id]])
  })
})
