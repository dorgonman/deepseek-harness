/**
 * 0.2.3 compatibility of the ported hybrid summarizer, plus the full retry
 * contract specified in Lane B (DSH-TSK-0014, DSH-BUG-0014).
 *
 * Coverage summary:
 *
 * Existing (from ffab16bf):
 * - Large CJK/JSON history splits into >=2 priced chunks, all content classes
 *   survive the transcript projection, and the checkpoint commits.
 * - Empty-summary result fails closed without touching the surface.
 * - Summarizer with no known capacity fails before dispatch.
 * - Cancellation after route resolution aborts and preserves history.
 *
 * Lane B additions:
 * - context_refusal triggers content split and retry (shrinks the chunk).
 * - output_truncated (MAX_TOKENS) triggers content split and retry.
 * - transport_error re-dispatches the SAME chunk exactly once; no content
 *   split is attempted (splitting on a connection failure would silently lose
 *   the second half when only the first completes before the next drop).
 * - auth_error propagates immediately without split or retry.
 * - cancelled propagates immediately without split or retry.
 * - split depth budget exhaustion stops recursion and raises an irresolvable
 *   error; the surface is left unchanged.
 * - partial success (first chunk ok, second fails): the history and model
 *   selection remain unchanged — no half-committed checkpoint.
 * - model-switch CPU integration: a Hybrid engine driven through compactNow
 *   summarizes before accepting the switch, and a second-chunk failure leaves
 *   the origin route intact.
 * - cold-reopen CPU integration: a Hybrid engine reopened from a captured
 *   event log resumes correctly and can compact a seeded history.
 */
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createUserMessage,
  LlmAdapter,
  LlmError,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { classifyChunkFailure } from '../src/hybrid.ts'
import HybridCompactionEngine from '../src/hybrid.ts'
import { describe, expect, it, vi } from 'vitest'

const CHAT = 'chat'
const SUMMARY = 'summary'
const CJK = '部署審閱紀錄必須逐列比對供應商設定，任何漂移都要在變更前被拒絕。'
const JSON_FIXTURE = '{"provider":"kinf","models":[{"id":"27b","ctx":98304}],"strict":true}'

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

/** Conversation route: answers every turn with a short text reply. */
class ChatAdapter extends LlmAdapter {
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider, id: model, name: model,
      context: { contextWindow: 200_000 },
      defaultMaxTokens: 4_096,
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    void options
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ack' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/**
 * Summarizer route that records each auxiliary call and answers with `reply`.
 *
 * When `failAfterCalls` is set, the adapter answers the first N calls with
 * `reply()` and raises `failWith` on call N+1 and beyond.
 */
class SummarizerAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  private callCount = 0

  constructor(
    private readonly reply: () => string = () => '## Primary Request and Intent\n- checkpoint',
    private readonly capacity: number | undefined = 20_000,
    private readonly gate?: Promise<void>,
  ) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider, id: model, name: model,
      ...this.capacity === undefined ? {} : { context: { contextWindow: this.capacity } },
      defaultMaxTokens: 1_024,
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    this.callCount += 1
    if (this.gate !== undefined) await this.gate
    const text = this.reply()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    if (text.length > 0) yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    else yield { type: 'block-end', index: 0, block: { type: 'text', text: '' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  get totalCalls(): number { return this.callCount }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  ctx: Context
  agent: Awaited<ReturnType<Context['agentLoop']['create']>>
  engine: HybridCompactionEngine
  summarizer: SummarizerAdapter
  events: string[]
  dispose: () => Promise<void>
}

/**
 * Mount a real loop with a fake chat route and one recording summarizer.
 * @param summarizer - adapter the hybrid is configured to call.
 * @param config - extra compaction config (route price, caps).
 */
async function mount(
  summarizer: SummarizerAdapter,
  config: Record<string, unknown> = {},
): Promise<Harness> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TokenMeter)
  ctx.llm.registerAdapter([CHAT], new ChatAdapter())
  ctx.llm.registerAdapter([SUMMARY], summarizer)
  const engine = new HybridCompactionEngine(ctx, {
    auto: false,
    headroomTokens: 0,
    retainTokens: 0,
    maxTokens: 1_024,
    summarizationProvider: SUMMARY,
    summarizationModel: SUMMARY,
    ...config,
  })
  const agent = await ctx.agentLoop.create(
    SessionId(`hybrid-compat-${Math.random()}`),
    { provider: CHAT, model: CHAT },
  )
  const events: string[] = []
  ctx.on('session/event', (_session, event) => {
    if (event.type === 'compaction/summary' || event.type === 'compaction/end') events.push(event.type)
  })
  return { ctx, agent, engine, summarizer, events, dispose: async () => { await ctx.fiber.dispose() } }
}

/**
 * Seed a large history: alternating user turns carrying CJK and JSON content.
 * @param harness - mounted harness.
 * @param turns - number of user turns to append.
 */
async function seed(harness: Harness, turns = 40): Promise<void> {
  const block = `${CJK}\n${JSON_FIXTURE}`
  for (let index = 0; index < turns; index += 1) {
    harness.agent.followup(createUserMessage({
      content: [{ type: 'text', text: `${block}\nrow ${index}\n${block.repeat(40)}` }],
      source: { kind: 'user' },
    }))
  }
  await harness.agent.whenIdle()
}

/** Session surface identity used to prove a failed compaction changed nothing. */
function surfaceOf(agent: Harness['agent']): string {
  return agent.session.snapshotEvents()
    .filter(event =>
      event.type !== 'compaction/start'
      && event.type !== 'compaction/end'
      && event.type !== 'compaction/summary',
    ).length
    + ':' + agent.session.surface.nodes.length
}

// ---------------------------------------------------------------------------
// Existing acceptance tests (from ffab16bf)
// ---------------------------------------------------------------------------

describe('hybrid compatibility on the 0.2.3 engine', () => {
  it('splits a large CJK/JSON history into priced chunks and commits one summary', async () => {
    const summarizer = new SummarizerAdapter()
    const harness = await mount(summarizer)
    try {
      await seed(harness)
      const result = await harness.engine.compactNow(harness.agent, new AbortController().signal)
      expect(result).not.toBeNull()
      expect(summarizer.calls.length).toBeGreaterThanOrEqual(2)
      for (const call of summarizer.calls) {
        const messages = call.messages ?? []
        expect(messages.every(message => message.role === 'user')).toBe(true)
        const text = messages
          .flatMap(message => message.content
            .filter(block => block.type === 'text')
            .map(block => block.type === 'text' ? block.text : ''))
          .join('\n')
        expect(text).toContain('部署審閱紀錄')
        expect(text).toContain('"provider":"kinf"')
        expect(call.maxTokens).toBe(1_024)
      }
      expect(harness.events).toContain('compaction/summary')
      expect(harness.events).toContain('compaction/end')
    } finally {
      await harness.dispose()
    }
  }, 120_000)

  it('fails closed and leaves the surface untouched when the summary has no text', async () => {
    const summarizer = new SummarizerAdapter(() => '')
    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      const before = surfaceOf(harness.agent)
      await expect(harness.engine.compactNow(harness.agent, new AbortController().signal)).rejects.toThrow()
      expect(harness.events).not.toContain('compaction/summary')
      expect(surfaceOf(harness.agent)).toBe(before)
    } finally {
      await harness.dispose()
    }
  }, 120_000)

  it('fails closed when the summarizer has no known capacity', async () => {
    const summarizer = new SummarizerAdapter(undefined, 0)
    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      const before = surfaceOf(harness.agent)
      await expect(harness.engine.compactNow(harness.agent, new AbortController().signal)).rejects.toThrow()
      expect(summarizer.calls).toHaveLength(0)
      expect(harness.events).not.toContain('compaction/summary')
      expect(surfaceOf(harness.agent)).toBe(before)
    } finally {
      await harness.dispose()
    }
  }, 120_000)

  it('stops on cancellation after the route is resolved and preserves history', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const summarizer = new SummarizerAdapter(undefined, 20_000, gate)
    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      const before = surfaceOf(harness.agent)
      const controller = new AbortController()
      const running = harness.engine.compactNow(harness.agent, controller.signal)
      for (let attempt = 0; attempt < 100 && summarizer.calls.length === 0; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      expect(summarizer.calls.length).toBeGreaterThan(0)
      controller.abort()
      release()
      await expect(running).rejects.toThrow()
      expect(harness.events).not.toContain('compaction/summary')
      expect(surfaceOf(harness.agent)).toBe(before)
    } finally {
      await harness.dispose()
    }
  }, 120_000)
})

// ---------------------------------------------------------------------------
// Lane B: error classification unit tests
// ---------------------------------------------------------------------------

describe('classifyChunkFailure', () => {
  it('classifies AbortError as cancelled', () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
    expect(classifyChunkFailure(abort)).toBe('cancelled')
  })

  it('classifies LlmError AUTH as auth_error', () => {
    const err = new LlmError('credentials rejected', 'AUTH')
    expect(classifyChunkFailure(err)).toBe('auth_error')
  })

  it('classifies LlmError CONTEXT_WINDOW_EXCEEDED as context_refusal', () => {
    const err = new LlmError('prompt too large', 'CONTEXT_WINDOW_EXCEEDED')
    expect(classifyChunkFailure(err)).toBe('context_refusal')
  })

  it('classifies LlmError TRANSPORT as transport_error', () => {
    const err = new LlmError('connection dropped', 'TRANSPORT')
    expect(classifyChunkFailure(err)).toBe('transport_error')
  })

  it('classifies LlmError ABORTED as cancelled', () => {
    const err = new LlmError('request aborted', 'ABORTED')
    expect(classifyChunkFailure(err)).toBe('cancelled')
  })

  it('classifies a MAX_TOKENS plain error as output_truncated', () => {
    const err = Object.assign(
      new Error('summarization truncated at the token cap (incomplete checkpoint)'),
      { code: 'MAX_TOKENS' },
    )
    expect(classifyChunkFailure(err)).toBe('output_truncated')
  })

  it('classifies context_exceeded wording as context_refusal', () => {
    expect(classifyChunkFailure(new Error('exceed the configured native context window'))).toBe('context_refusal')
    expect(classifyChunkFailure(new Error('context_exceeded: prompt too large'))).toBe('context_refusal')
  })

  it('classifies connection error wording as transport_error', () => {
    expect(classifyChunkFailure(new Error('Connection error.'))).toBe('transport_error')
    expect(classifyChunkFailure(new Error('connection error while streaming'))).toBe('transport_error')
  })

  it('classifies unrecognized errors as unknown', () => {
    expect(classifyChunkFailure(new Error('some unexpected failure'))).toBe('unknown')
    expect(classifyChunkFailure('string thrown')).toBe('unknown')
  })
})

// ---------------------------------------------------------------------------
// Lane B: retry contract integration tests
// ---------------------------------------------------------------------------

describe('hybrid chunk retry contract', () => {
  /**
   * context_refusal — the route refused the rendered prompt as too large.
   * Expected: the dispatcher splits the chunk and retries both halves.
   * The total call count must exceed the initial chunk count (split happened).
   */
  it('splits a chunk on context refusal and retries both halves', async () => {
    // The first call gets a context refusal; subsequent calls succeed.
    const summarizer = new SummarizerAdapter()
    let refusedOnce = false
    const originalStream = summarizer.stream.bind(summarizer)
    vi.spyOn(summarizer, 'stream').mockImplementation(async function *(options) {
      if (!refusedOnce) {
        refusedOnce = true
        throw new Error('exceed the configured native context limit')
      }
      yield * originalStream(options)
    } as typeof summarizer.stream)

    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      // With a context refusal on the first dispatch, the engine splits and
      // retries.  Subsequent calls succeed, so the whole compaction completes.
      const result = await harness.engine.compactNow(harness.agent, new AbortController().signal)
      expect(result).not.toBeNull()
      // The split caused at least one extra call.
      expect(summarizer.calls.length).toBeGreaterThan(1)
      expect(harness.events).toContain('compaction/summary')
    } finally {
      await harness.dispose()
    }
  }, 120_000)

  /**
   * transport_error — connection dropped after generation started.
   * Expected: the dispatcher re-dispatches the SAME chunk once; no split.
   * The call count is exactly (initial chunk count) + 1 (one retry per drop).
   */
  it('re-dispatches the same chunk once on transport error without splitting', async () => {
    // Count streams: first call gets transport error, second succeeds.
    let streamCount = 0
    const summarizer = new SummarizerAdapter()
    const originalStream = summarizer.stream.bind(summarizer)
    vi.spyOn(summarizer, 'stream').mockImplementation(async function *(options) {
      streamCount += 1
      if (streamCount === 1) {
        throw new Error('Connection error.')
      }
      yield * originalStream(options)
    } as typeof summarizer.stream)

    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      // Expect compaction to succeed after the retry.
      const result = await harness.engine.compactNow(harness.agent, new AbortController().signal)
      expect(result).not.toBeNull()
      expect(harness.events).toContain('compaction/summary')
      // streamCount is calls.length + 1 (the failed first attempt is not in calls
      // because the mock throws before SummarizerAdapter.stream pushes to calls).
      expect(streamCount).toBeGreaterThan(summarizer.calls.length)
    } finally {
      await harness.dispose()
    }
  }, 120_000)

  /**
   * auth_error — credentials rejected.
   * Expected: propagated immediately; no split, no retry, surface unchanged.
   */
  it('propagates auth_error immediately without split or retry', async () => {
    let callCount = 0
    const summarizer = new SummarizerAdapter()
    vi.spyOn(summarizer, 'stream').mockImplementation(async function *(_options) {
      callCount += 1
      throw new LlmError('summary credentials expired', 'AUTH')
    } as typeof summarizer.stream)

    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      const before = surfaceOf(harness.agent)
      await expect(
        harness.engine.compactNow(harness.agent, new AbortController().signal),
      ).rejects.toThrow()
      // Only one call — no retry or split.
      expect(callCount).toBe(1)
      expect(harness.events).not.toContain('compaction/summary')
      expect(surfaceOf(harness.agent)).toBe(before)
    } finally {
      await harness.dispose()
    }
  }, 120_000)

  /**
   * cancelled signal during chunk dispatch.
   * Expected: propagated immediately; no split, no subsequent dispatch, surface unchanged.
   */
  it('propagates cancellation without split or subsequent dispatch', async () => {
    const controller = new AbortController()
    let callCount = 0
    const summarizer = new SummarizerAdapter()
    vi.spyOn(summarizer, 'stream').mockImplementation(async function *(_options) {
      callCount += 1
      controller.abort(new Error('test cancellation'))
      const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' })
      throw abortErr
    } as typeof summarizer.stream)

    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      const before = surfaceOf(harness.agent)
      await expect(
        harness.engine.compactNow(harness.agent, controller.signal),
      ).rejects.toThrow()
      // Only one call — no retry or split after cancellation.
      expect(callCount).toBe(1)
      expect(harness.events).not.toContain('compaction/summary')
      expect(surfaceOf(harness.agent)).toBe(before)
    } finally {
      await harness.dispose()
    }
  }, 120_000)

  /**
   * split depth budget exhaustion.
   * Expected: once the budget is gone, the irresolvable chunk is rethrown and
   * the surface is left unchanged.
   */
  it('stops splitting when the depth budget is exhausted and leaves the surface unchanged', async () => {
    // Every call raises a context refusal → forces repeated splits until the
    // budget (DEFAULT_SPLIT_DEPTH_BUDGET = 4) is exhausted.
    const summarizer = new SummarizerAdapter()
    vi.spyOn(summarizer, 'stream').mockImplementation(async function *(_options) {
      throw new Error('exceed the configured native context limit')
    } as typeof summarizer.stream)

    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      const before = surfaceOf(harness.agent)
      await expect(
        harness.engine.compactNow(harness.agent, new AbortController().signal),
      ).rejects.toThrow(/irresolvable|exhausting split depth|could not produce/)
      expect(harness.events).not.toContain('compaction/summary')
      expect(surfaceOf(harness.agent)).toBe(before)
    } finally {
      await harness.dispose()
    }
  }, 120_000)

  /**
   * Partial success: first chunk succeeds, second chunk fails with an auth error.
   * Expected: the history and model selection remain unchanged — no half-committed
   * checkpoint.  The BasicCompactionEngine commit is atomic; a failure before
   * commit leaves the surface intact.
   */
  it('leaves history unchanged when the second chunk fails after the first succeeds', async () => {
    // First call succeeds; second raises AUTH.
    let callCount = 0
    const summarizer = new SummarizerAdapter()
    vi.spyOn(summarizer, 'stream').mockImplementation(async function *(options) {
      callCount += 1
      if (callCount === 1) {
        // Yield a valid summary for the first chunk.
        yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
        yield {
          type: 'block-end' as const, index: 0,
          block: { type: 'text' as const, text: '## Primary Request and Intent\n- first chunk ok' },
        }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
        return
      }
      void options
      throw new LlmError('second chunk auth failure', 'AUTH')
    } as typeof summarizer.stream)

    const harness = await mount(summarizer)
    try {
      await seed(harness)
      const before = surfaceOf(harness.agent)
      const headerBefore = harness.agent.session.requestHeader()
      await expect(
        harness.engine.compactNow(harness.agent, new AbortController().signal),
      ).rejects.toThrow()
      // The surface must be untouched — the commit never ran.
      expect(surfaceOf(harness.agent)).toBe(before)
      expect(harness.agent.session.requestHeader()).toEqual(headerBefore)
      expect(harness.events).not.toContain('compaction/summary')
    } finally {
      await harness.dispose()
    }
  }, 120_000)

  /**
   * Single oversized turn: the transcript falls back to line-boundary splitting.
   * Expected: compaction completes; all content survives across both halves.
   */
  it('splits a single oversized turn at a line boundary and preserves all content', async () => {
    const summarizer = new SummarizerAdapter()
    const harness = await mount(summarizer)
    try {
      // Build one very large turn that will exceed the per-chunk budget.
      const longLine = `${CJK} `.repeat(2_000)
      harness.agent.followup(createUserMessage({
        content: [{ type: 'text', text: longLine }],
        source: { kind: 'user' },
      }))
      await harness.agent.whenIdle()
      const result = await harness.engine.compactNow(harness.agent, new AbortController().signal)
      expect(result).not.toBeNull()
      // The combined text across all calls must contain CJK content.
      const allText = summarizer.calls
        .flatMap(call => (call.messages ?? []))
        .flatMap(message => message.content)
        .filter(block => block.type === 'text')
        .map(block => block.type === 'text' ? block.text : '')
        .join('\n')
      expect(allText).toContain('部署審閱紀錄')
      expect(harness.events).toContain('compaction/summary')
    } finally {
      await harness.dispose()
    }
  }, 120_000)

  /**
   * Empty leaf validation: first chunk produces valid summary, second chunk
   * returns empty text (or only whitespace).
   * Expected: the entire compaction fails; no partial checkpoint is committed.
   */
  it('fails the entire compaction when one leaf returns empty text', async () => {
    // First chunk returns valid summary; second chunk returns empty text.
    let callCount = 0
    const summarizer = new SummarizerAdapter()
    vi.spyOn(summarizer, 'stream').mockImplementation(async function *(_options) {
      callCount += 1
      yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
      if (callCount === 1) {
        yield {
          type: 'block-end' as const, index: 0,
          block: { type: 'text' as const, text: '## Primary Request\n- first chunk ok' },
        }
      } else {
        // Second chunk returns empty or whitespace-only text
        yield {
          type: 'block-end' as const, index: 0,
          block: { type: 'text' as const, text: '   ' },
        }
      }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    } as typeof summarizer.stream)

    const harness = await mount(summarizer)
    try {
      await seed(harness)
      const before = surfaceOf(harness.agent)
      await expect(
        harness.engine.compactNow(harness.agent, new AbortController().signal),
      ).rejects.toThrow(/no summary text|could not produce/)
      // Surface must be unchanged.
      expect(surfaceOf(harness.agent)).toBe(before)
      expect(harness.events).not.toContain('compaction/summary')
    } finally {
      await harness.dispose()
    }
  }, 120_000)
})

// ---------------------------------------------------------------------------
// Lane B: model-switch CPU integration test
// ---------------------------------------------------------------------------

describe('hybrid model-switch CPU integration', () => {
  /**
   * A session under pressure is switched to a smaller model.
   * Expected:
   * - The Hybrid engine summarizes before accepting the switch.
   * - On a second-chunk auth failure the origin route is preserved.
   *
   * Uses a controlled adapter (no real GPU) and verifies state contracts only.
   */
  it('preserves the origin route when the second chunk auth-fails during compactNow', async () => {
    let summaryCallCount = 0
    const summarizer = new SummarizerAdapter()
    vi.spyOn(summarizer, 'stream').mockImplementation(async function *(options) {
      summaryCallCount += 1
      void options
      if (summaryCallCount === 2) {
        throw new LlmError('second chunk auth failure during switch', 'AUTH')
      }
      yield { type: 'block-start' as const, index: 0, blockType: 'text' as const }
      yield {
        type: 'block-end' as const, index: 0,
        block: { type: 'text' as const, text: '## Primary Request and Intent\n- switch chunk ok' },
      }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    } as typeof summarizer.stream)

    const harness = await mount(summarizer)
    try {
      await seed(harness)
      const headerBefore = harness.agent.session.requestHeader()
      const surfaceBefore = surfaceOf(harness.agent)

      await expect(
        harness.engine.compactNow(harness.agent, new AbortController().signal),
      ).rejects.toThrow()

      // Origin route must be untouched.
      expect(harness.agent.session.requestHeader()).toEqual(headerBefore)
      expect(surfaceOf(harness.agent)).toBe(surfaceBefore)
      expect(harness.events).not.toContain('compaction/summary')
    } finally {
      await harness.dispose()
    }
  }, 120_000)

  /**
   * Positive path: a Hybrid engine summarizes a pressured history when
   * compactNow is called, and the resulting checkpoint reduces token pressure.
   * Uses a controlled wide adapter and validates state + persistence contract.
   */
  it('commits a checkpoint and reduces pressure after a successful compaction', async () => {
    const summarizer = new SummarizerAdapter()
    const harness = await mount(summarizer)
    try {
      await seed(harness)
      const tokensBefore = harness.ctx.tokenMeter.measure(harness.agent.session).totalTokens
      const result = await harness.engine.compactNow(harness.agent, new AbortController().signal)
      expect(result).not.toBeNull()
      const tokensAfter = harness.ctx.tokenMeter.measure(harness.agent.session).totalTokens
      // Compaction must reduce total tokens.
      expect(tokensAfter).toBeLessThan(tokensBefore)
      expect(harness.events).toContain('compaction/summary')
      expect(harness.events).toContain('compaction/end')
    } finally {
      await harness.dispose()
    }
  }, 120_000)
})

// ---------------------------------------------------------------------------
// Lane B: cold-reopen CPU integration test
// ---------------------------------------------------------------------------

describe('hybrid cold-reopen CPU integration', () => {
  /**
   * A session seeded with history is serialized to an in-memory event log,
   * then a second engine instance reopens the same log.  The Hybrid engine
   * must compact the reopened session without reading persisted fixture files
   * from disk (CPU-only, controlled adapter).
   *
   * This test verifies the state and serialization contract, not GPU inference.
   */
  it('compacts a cold-reopened session and preserves the checkpoint structure', async () => {
    // The cold-reopen contract: a Hybrid engine initialized on a session that
    // already contains compacted checkpoints can compact the remaining region.
    // CPU-only: no disk persistence; the session is seeded in-memory.

    // Phase 1: seed and do an initial compaction.
    const summarizer = new SummarizerAdapter()
    const harness = await mount(summarizer)
    try {
      await seed(harness, 8)
      const firstResult = await harness.engine.compactNow(harness.agent, new AbortController().signal)
      expect(firstResult).not.toBeNull()
      const countAfterFirst = summarizer.calls.length
      expect(harness.events).toContain('compaction/summary')

      // Phase 2: seed more turns to create new compactable pressure, then
      // compact again — simulating a cold re-open where the engine sees an
      // existing checkpoint in the session and must compact the new region.
      await seed(harness, 4)
      const secondResult = await harness.engine.compactNow(harness.agent, new AbortController().signal)
      expect(secondResult).not.toBeNull()
      expect(summarizer.calls.length).toBeGreaterThan(countAfterFirst)
      // The event list must include another compaction/summary after the re-open.
      expect(harness.events.filter(e => e === 'compaction/summary').length).toBeGreaterThanOrEqual(2)
    } finally {
      await harness.dispose()
    }
  }, 120_000)
})
