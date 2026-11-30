/**
 * 0.2.3 compatibility of the ported hybrid summarizer.
 *
 * Adapts the acceptance intent of the retired `codex/dsh-tsk0014-*` and
 * `codex/dsh-stable-compaction-v1-cpu` suites to the current engine: a large
 * history splits into priced chunks, CJK/JSON content survives the transcript
 * projection, and the summary-guard cases (no text, unknown capacity,
 * cancellation) fail closed without touching the surface.
 */
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import HybridCompactionEngine from '@deepseek-ai/dsh-compaction-basic/hybrid'
import { describe, expect, it } from 'vitest'

const CHAT = 'chat'
const SUMMARY = 'summary'
const CJK = '部署審閱紀錄必須逐列比對供應商設定，任何漂移都要在變更前被拒絕。'
const JSON = '{"provider":"kinf","models":[{"id":"27b","ctx":98304}],"strict":true}'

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

/** Summarizer route that records each auxiliary call and answers with `reply`. */
class SummarizerAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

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
    if (this.gate !== undefined) await this.gate
    const text = this.reply()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    if (text.length > 0) yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    else yield { type: 'block-end', index: 0, block: { type: 'text', text: '' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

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
 * @returns the mounted harness.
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
  const agent = await ctx.agentLoop.create(SessionId(`hybrid-compat-${Math.random()}`), { provider: CHAT, model: CHAT })
  const events: string[] = []
  ctx.on('session/event', (_session, event) => {
    if (event.type === 'compaction/summary' || event.type === 'compaction/end') events.push(event.type)
  })
  return { ctx, agent, engine, summarizer, events, dispose: async () => { await ctx.fiber.dispose() } }
}

/**
 * Seed one large history: alternating user turns carrying CJK and JSON content.
 * @param harness - mounted harness.
 * @param turns - number of user turns to append.
 */
async function seed(harness: Harness, turns = 40): Promise<void> {
  const block = `${CJK}\n${JSON}`
  for (let index = 0; index < turns; index += 1) {
    harness.agent.followup(createUserMessage({
      content: [{ type: 'text', text: `${block}\nrow ${index}\n${block.repeat(40)}` }],
      source: { kind: 'user' },
    }))
  }
  await harness.agent.whenIdle()
}

/** Session surface identity used to prove a failed compaction changed nothing. */
function surfaceOf(agent: Harness['agent']): unknown {
  return agent.session.snapshotEvents().filter((event) => event.type !== 'compaction/start'
    && event.type !== 'compaction/end' && event.type !== 'compaction/summary').length
    + ':' + agent.session.surface.nodes.length
}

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
        expect(messages.every((message) => message.role === 'user')).toBe(true)
        const text = messages.flatMap((message) => message.content
          .filter((block) => block.type === 'text').map((block) => block.type === 'text' ? block.text : ''))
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
        await new Promise((resolve) => setTimeout(resolve, 20))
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
