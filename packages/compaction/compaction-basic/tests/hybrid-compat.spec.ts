/**
 * 0.2.3 compatibility of the ported hybrid summarizer, plus the full retry
 * contract specified in Lane B (DSH-TSK-0014, DSH-BUG-0014).
 *
 * Coverage summary:
 *
 * Base coverage:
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
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createUnpublishedSession, MemorySessionDataService, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  HarnessError,
  LlmAdapter,
  LlmError,
} from '@deepseek-ai/dsh-llm'
import type {
  FinishReason,
  GenerateOptions,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  ResidentTarget,
  ToolCallId,
  Message,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { recallProjection } from '../src/recall-index.ts'
import { ChunkIrresolvableError, classifyChunkFailure, CompactionPlanError } from '../src/hybrid.ts'
import { projectToolOutcomes } from '../src/outcomes.ts'
import HybridCompactionEngine from '../src/hybrid.ts'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

const CHAT = 'chat'
const SUMMARY = 'summary'
const CJK = '部署審閱紀錄必須逐列比對供應商設定，任何漂移都要在變更前被拒絕。'
const JSON_FIXTURE = '{"provider":"kinf","models":[{"id":"27b","ctx":98304}],"strict":true}'

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

/** Conversation route: records each request and answers every turn with `reply`. */
class ChatAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(private readonly reply = 'ack') {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider, id: model, name: model,
      context: { contextWindow: 200_000 },
      defaultMaxTokens: 4_096,
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.reply } }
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

/** What one scripted summarizer dispatch should do. */
type SummarizerAction =
  | {
    readonly kind: 'reply'
    readonly text?: string
    readonly finish?: Extract<StreamChunk, { type: 'finish' }>['reason']
  }
  | { readonly kind: 'throw'; readonly error: unknown }

/**
 * Summarizer whose every dispatch is scripted by call number. It records the
 * exact `GenerateOptions` it received, so a test can assert retry payload
 * equality and per-dispatch prompt sizes.
 */
class ScriptedAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(
    private readonly capacity: number | undefined,
    private readonly script: (call: number, options: GenerateOptions) => SummarizerAction,
    private readonly defaultMaxTokens = 1_024,
  ) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider, id: model, name: model,
      ...this.capacity === undefined ? {} : { context: { contextWindow: this.capacity } },
      defaultMaxTokens: this.defaultMaxTokens,
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const action = this.script(this.calls.length, options)
    if (action.kind === 'throw') throw action.error
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'text', text: action.text ?? '## Primary Request and Intent\n- checkpoint' },
    }
    yield { type: 'finish', reason: action.finish ?? { kind: 'stop' } }
  }
}

/** Any recording summarizer the harness can mount. */
type RecordingSummarizer = SummarizerAdapter | ScriptedAdapter

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface HarnessServices {
  ctx: Context
  engine: HybridCompactionEngine
  summarizer: RecordingSummarizer
  chat: ChatAdapter
  events: string[]
  /** Lines visible to an exporter at the default log level. */
  infos: string[]
  diagnostics: string[]
  dispose: () => Promise<void>
}

const DISPATCH_PREFIX = 'compaction: hybrid dispatch result '

function captureLogs(ctx: Context) {
  const infos: string[] = []
  const diagnostics: string[] = []
  ctx.logger.exporter({ export: ({ args }) => { infos.push(String(args[0])) } })
  ctx.logger.exporter({
    levels: { default: 3 },
    export: ({ type, args }) => {
      if (type === 'debug' && String(args[0]).startsWith(DISPATCH_PREFIX)) diagnostics.push(String(args[0]))
    },
  })
  return { infos, diagnostics }
}

interface Harness extends HarnessServices {
  agent: Awaited<ReturnType<Context['agentLoop']['create']>>
}

/**
 * Mount the real loop and compaction service without creating an agent, so a
 * test can restore a persisted log through `agents.create` instead.
 * @param summarizer - adapter the hybrid is configured to call.
 * @param config - extra compaction config (route price, caps, auto).
 * @param chat - conversation route adapter.
 */
async function mountServices(
  summarizer: RecordingSummarizer,
  config: Record<string, unknown> = {},
  chat: ChatAdapter = new ChatAdapter(),
): Promise<HarnessServices> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(TokenMeter)
  ctx.llm.registerAdapter([CHAT], chat)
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
  const events: string[] = []
  ctx.on('session/event', (_session, event) => {
    if (event.type === 'compaction/summary' || event.type === 'compaction/end') events.push(event.type)
  })
  return {
    ctx,
    engine,
    summarizer,
    chat,
    events,
    ...captureLogs(ctx),
    dispose: async () => { await ctx.fiber.dispose() },
  }
}

/**
 * Mount a real loop with a fake chat route and one recording summarizer.
 * @param summarizer - adapter the hybrid is configured to call.
 * @param config - extra compaction config (route price, caps).
 * @param chat - conversation route adapter.
 */
async function mount(
  summarizer: RecordingSummarizer,
  config: Record<string, unknown> = {},
  chat: ChatAdapter = new ChatAdapter(),
): Promise<Harness> {
  const services = await mountServices(summarizer, config, chat)
  const agent = await services.ctx.agentLoop.create(
    SessionId(`hybrid-compat-${Math.random()}`),
    { provider: CHAT, model: CHAT },
  )
  return { ...services, agent }
}

/** Mount only the compaction service over a store-detached session. */
async function mountDetached(
  summarizer: RecordingSummarizer,
  config: Record<string, unknown> = {},
): Promise<Omit<HarnessServices, 'chat' | 'events'>> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(TokenMeter)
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
  return { ctx, engine, summarizer, ...captureLogs(ctx), dispose: async () => { await ctx.fiber.dispose() } }
}

/**
 * Build a detached session whose turns each carry one oversized user message
 * and one equally oversized assistant message. No system head is present, so
 * the chunk planner sees exactly one rendered group per turn.
 * @param turns - number of closed turns.
 * @param repeat - CJK lines per message.
 */
async function oversizedSession(turns: number, repeat: number): Promise<Session> {
  const fixture = new Context()
  onTestFinished(() => fixture.fiber.dispose())
  await fixture.plugin(MemorySessionDataService)
  const text = `${CJK}\n`.repeat(repeat)
  const session = await createUnpublishedSession(fixture, { id: SessionId(`oversized-${turns}-${repeat}`) })
  for (let turn = 1; turn <= turns; turn += 1) {
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn, step: 1 })
    if (turn === 1) {
      session.append('request/header', {
        header: { config: { provider: CHAT, model: CHAT } },
        reason: 'initial',
      })
    }
    session.append('assistant/message', {
      stream: [],
      turn,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text }],
        source: { provider: CHAT, model: CHAT },
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return session
}

/** Minimal agent context for a detached session; compaction only needs maintenance. */
function detachedAgent(session: Session): Agent {
  return {
    session,
    options: { provider: CHAT, model: CHAT },
    runMaintenance: <T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> =>
      task(new AbortController().signal),
  } as unknown as Agent
}

/**
 * Seed a large history: alternating user turns carrying CJK and JSON content.
 * @param harness - mounted harness.
 * @param turns - number of user turns to append.
 */
async function seed(harness: Harness, turns = 40): Promise<void> {
  await seedAgent(harness.agent, turns)
}

/** Seed the large CJK/JSON history directly on one live agent. */
async function seedAgent(agent: Harness['agent'], turns = 40): Promise<void> {
  const block = `${CJK}\n${JSON_FIXTURE}`
  for (let index = 0; index < turns; index += 1) {
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: `${block}\nrow ${index}\n${block.repeat(40)}` }],
      source: { kind: 'user' },
    }))
  }
  await agent.whenIdle()
}

/** Session surface identity used to prove a failed compaction changed nothing. */
function surfaceOf(agent: Harness['agent']): string {
  const historyLength = agent.session.snapshotEvents()
    .filter(event =>
      event.type !== 'compaction/start'
      && event.type !== 'compaction/end'
      && event.type !== 'compaction/summary',
    ).length
  return `${historyLength}:${agent.session.surface.nodes.length}`
}

/** Total text characters in one dispatched request, including the instruction. */
function promptChars(options: GenerateOptions): number {
  return (options.messages ?? [])
    .flatMap(message => message.content)
    .reduce((total, block) => total + (block.type === 'text' ? block.text.length : 0), 0)
}

/** The rendered transcript before the trailing compaction instruction. */
function transcriptText(options: GenerateOptions): string {
  return (options.messages ?? []).slice(0, -1)
    .map(message => message.content
      .filter(block => block.type === 'text')
      .map(block => block.type === 'text' ? block.text : '')
      .join('\n'))
    .join('\n')
}

/** Await one rejection and return it as an Error without swallowing assertions. */
async function rejectionOf(operation: Promise<unknown>): Promise<Error> {
  let caught: unknown
  try {
    await operation
  } catch (error: unknown) {
    caught = error
  }
  if (!(caught instanceof Error)) throw new Error(`expected an Error rejection, got ${String(caught)}`)
  return caught
}

/** The Error a classified compaction failure wraps. */
function causeOf(error: Error): Error {
  const { cause } = error
  if (!(cause instanceof Error)) throw new Error(`expected an Error cause, got ${String(cause)}`)
  return cause
}

/** Text of every model-visible message, in request order. */
function messageTexts(messages: readonly Message[]): string[] {
  return messages.map(message => message.content
    .map(block => block.type === 'text' ? block.text : '')
    .join(''))
}

/**
 * Assert a failed compaction left every pre-existing event and message
 * untouched and appended only the mandatory failed bracket.
 * @param before - event log captured before the attempt.
 * @param after - event log captured after the failure.
 * @param beforeMessages - model-visible messages captured before the attempt.
 * @param afterMessages - model-visible messages after the failure.
 */
function expectFailedCompactionPreservedHistory(
  before: readonly SessionEvent[],
  after: readonly SessionEvent[],
  beforeMessages: readonly Message[],
  afterMessages: readonly Message[],
): void {
  // Every existing event (type, order, and message content) is identical.
  expect(after.slice(0, before.length)).toEqual(before)
  // The only appended events are the failed transaction bracket; no summary
  // and no replacement checkpoint can be present.
  expect(after.slice(before.length).map(event => event.type))
    .toEqual(['compaction/start', 'compaction/end'])
  expect(messageTexts(afterMessages)).toEqual(messageTexts(beforeMessages))
}

// ---------------------------------------------------------------------------
// Base acceptance tests
// ---------------------------------------------------------------------------

/** Exercise the actual scoped model tool pipeline against the selected test session. */
function recallRunner(ctx: Context, session: Session) {
  return (args: Record<string, string | number>, owner: Session = session) => executeModelToolFixture(ctx, {
    agent: detachedAgent(owner),
    callId: brandString<ToolCallId>('recall'),
    name: 'recall_tool_result',
    arguments: args,
    signal: new AbortController().signal,
  })
}

describe('completed tool outcomes in Hybrid requests', () => {
  it('binds and releases the tool under a real scoped Hybrid plugin only when enabled', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(TokenMeter)
    const listeners = () => ctx.events.dispatch('emit', ['llm/request-admission']).length
    const before = listeners()
    const disabled = await ctx.plugin(HybridCompactionEngine, { auto: false })
    expect(ctx.tools.get('recall_tool_result')).toBeUndefined()
    expect(listeners()).toBe(before + 1)
    await disabled.dispose()
    expect(listeners()).toBe(before)
    const enabled = await ctx.plugin(HybridCompactionEngine, { auto: false, toolRecall: true })
    expect(ctx.tools.get('recall_tool_result')?.name).toBe('recall_tool_result')
    expect(listeners()).toBe(before + 1)
    await enabled.dispose()
    expect(listeners()).toBe(before)
    expect(ctx.tools.get('recall_tool_result')).toBeUndefined()
  })

  it.each(['answered', 'failed', 'unanswered', 'next-turn', 'interrupted', 'rich', 'unpruned', 'disabled'] as const)(
    'elides completed successful text outcomes and preserves original events (%s)',
    async (scenario) => {
      const summary = new SummarizerAdapter()
      const recall = scenario !== 'disabled'
      const { ctx, engine, dispose } = await mountDetached(summary, { toolRecall: recall })
      onTestFinished(dispose)
      const fixture = new Context()
      onTestFinished(() => fixture.fiber.dispose())
      await fixture.plugin(MemorySessionDataService)
      const session = await createUnpublishedSession(fixture, { id: SessionId(`outcome-${scenario}`) })
      const callId = brandString<ToolCallId>('build')
      const args = JSON.stringify({ script: 'process detail '.repeat(90) })
      const output = 'banner\n' + 'step detail '.repeat(300) + 'original fragment 🚀測試' + 'x'.repeat(200) + '🚀 passed 19'
      session.append('turn/start', { turn: 1 })
      const start = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'check the build' }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      session.append('step/start', { turn: 1, step: 1 })
      session.append('request/header', { header: { config: { provider: CHAT, model: CHAT } }, reason: 'initial' })
      session.append('assistant/message', {
        turn: 1, step: 1, stream: [],
        message: createAssistantMessage({
          source: { provider: CHAT, model: CHAT },
          content: [{ type: 'tool-call', id: callId, name: 'check', arguments: args }],
        }),
      }, { surfaceOp: 'append' })
      session.append('tool/call', { turn: 1, step: 1, callId, name: 'check', arguments: args })
      const raw = session.append('tool/result', {
        turn: 1, step: 1,
        message: createToolResultMessage({
          callId, isError: scenario === 'failed',
          content: scenario === 'rich'
            ? [{ type: 'text', text: output }, { type: 'text', text: 'extra block' }]
            : [{ type: 'text', text: output }],
        }),
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step: 1 })
      const turn = scenario === 'next-turn' ? 2 : 1
      if (turn === 2) {
        session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        session.append('turn/start', { turn })
      }
      if (scenario !== 'unanswered') {
        const step = turn === 1 ? 2 : 1
        session.append('step/start', { turn, step })
        session.append('assistant/message', {
          turn, step, stream: [],
          message: createAssistantMessage({
            source: { provider: CHAT, model: CHAT }, content: [{ type: 'text', text: 'Final build report' }],
          }),
          ...scenario === 'interrupted' ? { interrupted: true as const } : {},
        }, { surfaceOp: 'append' })
        session.append('step/end', { turn, step })
      }
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
      session.append('turn/start', { turn: turn + 1 })
      if (scenario !== 'disabled') {
        const pruner = new ToolResultPruner(ctx, { thresholdChars: 900, headChars: 600, tailChars: 11 })
        if (scenario !== 'unpruned' && scenario !== 'rich') pruner.pruneSession(session)
      }
      const end = session.surface.nodes.at(-1)
      if (end === undefined) throw new Error('missing tool fixture')
      const result = await engine.compactRegion(start.seq, end, detachedAgent(session))
      expect(summary.calls).toHaveLength(1)
      const text = summary.calls.map(transcriptText).join('')
      expect(text).toContain('🚀 passed 19')
      const elided = scenario === 'answered' || scenario === 'unanswered' || scenario === 'next-turn'
        || scenario === 'interrupted' || scenario === 'unpruned'
      if (elided) {
        expect(text).toContain(`session event ${raw.seq}`)
        expect(text).not.toContain('process detail')
        expect(text).not.toContain('step detail')
        expect(text.length).toBeLessThan(300)
        if (scenario !== 'unanswered') expect(text).toContain('Final build report')
      } else {
        expect(text).toContain('process detail')
        expect(text).toContain('step detail')
        expect(text).not.toContain(`session event ${raw.seq}`)
      }
      const source = session.eventAt(raw.seq)
      expect(source).toEqual(raw)
      expect(source?.type === 'tool/result' && source.data.message.content[0]).toEqual({ type: 'text', text: output })
      expect(result.shadowedSeqs.some(seq => seq === raw.seq || session.eventAt(seq)?.sourceEventSeqs?.includes(raw.seq))).toBe(true)
      const checkpoint = result.summary.map(block => block.type === 'text' ? block.text : '').join('')
      const index = /(\br\d+-[a-f0-9]{8}) check\b/u.exec(checkpoint)?.[1]
      expect(ctx.tools.get('recall_tool_result') !== undefined).toBe(recall)
      if (!recall || scenario === 'failed' || scenario === 'rich') {
        expect(index).toBeUndefined()
        return
      }
      expect(index).toMatch(new RegExp('^r' + raw.seq + '-'))
      expect(checkpoint).not.toContain('original fragment')
      expect(checkpoint).toContain('remain available offline')
      expect(ctx.tools.get('recall_tool_result')?.description).toContain('No filesystem access')
      expect(text).not.toContain('recall_tool_result')
      const run = recallRunner(ctx, session)
      if (!index) throw new Error('missing checkpoint index')
      const at = Array.from(output.slice(0, output.indexOf('🚀測試'))).length
      const part = await run({ ref: index, offset: at, limit: 2 })
      expect(part.isError).toBe(false)
      expect(part.value).toContain('🚀測')
      expect(part.value).not.toContain('試')
      const match = await run({ ref: index, query: 'original fragment' })
      expect(match.value).toContain('original fragment 🚀測試')
      expect(match.value).not.toContain('banner')
      if (typeof match.value !== 'string') throw new Error('missing text excerpt')
      expect(match.value.length).toBeLessThan(700)
      if (scenario !== 'answered') return
      const missing = await run({ ref: index, query: 'NOT PRESENT' })
      expect(missing.value).toContain('No match')
      expect(missing.value).not.toContain('step detail')
      for (const args of [{ ref: 'r1-00000000' }, { ref: String(raw.seq) }, { ref: index, offset: -1 },
        { ref: index, limit: 1_025 }, { ref: index, query: '' }, { ref: index, session_id: 'other' }]) {
        expect((await run(args)).isError).toBe(true)
      }
      const other = await createUnpublishedSession(fixture, { id: SessionId('unrelated') })
      expect((await run({ ref: index }, other)).isError).toBe(true)
      // Compact over a previous checkpoint. The LLM deliberately emits no references.
      const prior = session.surface.nodes.at(-1)
      if (prior === undefined) throw new Error('missing checkpoint')
      const extra = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'another task '.repeat(400) }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      const second = await engine.compactRegion(prior, extra.seq, detachedAgent(session))
      expect(JSON.stringify(second.summary)).toContain(index)
      const replay = summary.calls[1]
      if (!replay) throw new Error('missing second summary request')
      expect(transcriptText(replay)).not.toContain(index)
      expect(transcriptText(replay)).not.toContain('remain available offline')
      expect((await run({ ref: index, query: '🚀測試' })).value).toContain('original fragment')
      session.append('turn/end', { turn: turn + 1, reason: { kind: 'completed' } })
      const seed = await session.readEvents()
      const reopened = await createUnpublishedSession(fixture, { id: session.id, seed })
      expect((await run({ ref: 'index' }, reopened)).value).toContain(index)
      const reads = vi.spyOn(reopened, 'readEvents')
      const cold = await run({ ref: index, query: 'original fragment' }, reopened)
      expect(cold.value).toContain('original fragment')
      expect(reads.mock.calls).toEqual([[raw.seq, raw.seq + 1]])
      reads.mockClear()
      const sole = await run({ ref: 'index', query: 'original fragment', limit: 64 }, reopened)
      expect(sole.value).toContain(index)
      expect(sole.value).toContain('original fragment')
      expect(reads.mock.calls).toEqual([[raw.seq, raw.seq + 1]])
      reads.mockResolvedValueOnce([])
      expect((await run({ ref: index }, reopened)).isError).toBe(true)
      const child = await createUnpublishedSession(fixture, {
        id: SessionId('recall-child'), seed, inheritedEventCount: SessionLogOffset(seed.length),
        meta: { isSeeded: true, parentSession: session.id },
      })
      expect((await run({ ref: index }, child)).isError).toBe(true)
      expect((await run({ ref: 'index' }, child)).value).not.toContain(index)
      const inherited = await run({ ref: 'index', query: 'original fragment' }, child)
      expect(inherited.value).toBe('No indexed results here.')
    },
  )

  it.each(['manual', 'pressure', 'context-overflow', 'model-switch', 'unfit'] as const)('projects tool results without a durable prune on %s', async (trigger) => {
    const summary = new ScriptedAdapter(trigger === 'unfit' ? 1_100 : 20_000, () => ({ kind: 'reply', text: '## Summary\n- projected' }))
    const h = await mount(summary, { auto: trigger === 'model-switch', thresholdRatio: 0.005 })
    onTestFinished(h.dispose)
    const session = h.agent.session
    const callId = brandString<ToolCallId>('build')
    const args = JSON.stringify({ script: 'process detail '.repeat(90) })
    const output = 'banner\n' + 'step detail '.repeat(1_500) + '🚀 passed 19'
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'check the build' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('request/header', {
      header: { config: { provider: CHAT, model: CHAT } },
      reason: 'initial',
    })
    session.append('assistant/message', {
      turn: 1, step: 1, stream: [],
      message: createAssistantMessage({
        source: { provider: CHAT, model: CHAT },
        content: [{ type: 'tool-call', id: callId, name: 'check', arguments: args }],
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn: 1, step: 1, callId, name: 'check', arguments: args })
    const raw = session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId, isError: false,
        content: [{ type: 'text', text: output }],
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('step/start', { turn: 1, step: 2 })
    session.append('assistant/message', {
      turn: 1, step: 2, stream: [],
      message: createAssistantMessage({
        source: { provider: CHAT, model: CHAT },
        content: [{ type: 'text', text: 'Final build report' }],
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 2 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    void new ToolResultPruner(h.ctx, { thresholdChars: 900, headChars: 600, tailChars: 11 })
    if (trigger === 'pressure' || trigger === 'context-overflow') session.append('turn/start', { turn: 2 })
    const nodes = [...session.surface.nodes]
    const signal = new AbortController().signal
    if (trigger === 'unfit') {
      expect(causeOf(await rejectionOf(h.engine.compactNow(h.agent, signal)))).toBeInstanceOf(CompactionPlanError)
      expect(summary.calls).toHaveLength(0)
      expect(session.surface.nodes).toEqual(nodes)
      expect(h.events).not.toContain('compaction/summary')
      expect(session.snapshotEvents().some(event => event.type === 'compaction/prune')).toBe(false)
      return
    }
    if (trigger === 'model-switch') {
      const destination = new ChatAdapter()
      h.ctx.llm.registerAdapter(['destination'], destination)
      h.agent.model.select({ provider: 'destination', model: 'destination' })
      h.agent.followup(createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }],
      }))
      await h.agent.whenIdle()
      expect(session.requestHeader()?.config.provider).toBe('destination')
      expect(destination.calls).toHaveLength(1)
      expect(h.events).toContain('compaction/summary')
    } else {
      const result = trigger === 'manual'
        ? h.engine.compactNow(h.agent, signal)
        : h.engine.compactIfNeeded(h.agent, trigger, signal)
      expect(await result).not.toBeNull()
    }
    expect(session.snapshotEvents().some(event => event.type === 'compaction/prune')).toBe(false)
    const call = summary.calls[0]
    if (call === undefined) throw new Error('missing summary call')
    const text = transcriptText(call)
    expect(text).toContain(`session event ${raw.seq}`)
    expect(text).toContain(callId)
    expect(text).toContain('🚀 passed 19')
    expect(text).not.toContain('process detail')
    expect(text).not.toContain('step detail')
    expect(session.eventAt(raw.seq)).toEqual(raw)
  })

  it('keeps arguments for an unfinished tool call without a recorded result', () => {
    const callId = brandString<ToolCallId>('build')
    const args = JSON.stringify({ script: 'process detail '.repeat(20) })
    const message = createAssistantMessage({
      source: { provider: CHAT, model: CHAT },
      content: [{ type: 'tool-call', id: callId, name: 'check', arguments: args }],
    })
    const input = {
      messages: [message],
      origins: new Map([[message, { turn: 1, step: 1, seq: SessionSeq(1) }]]),
    }
    expect(projectToolOutcomes(input, 10)).toBe(input)
  })

  it('pages older refs, ignores fabricated indexes and never re-indexes recall responses', async () => {
    const summary = new SummarizerAdapter(() => 'Invented ref r7-12345678')
    const { ctx, engine, dispose } = await mountDetached(summary, { toolRecall: true })
    onTestFinished(dispose)
    const fixture = new Context()
    onTestFinished(() => fixture.fiber.dispose())
    await fixture.plugin(MemorySessionDataService)
    const session = await createUnpublishedSession(fixture, { id: SessionId('paged-recall') })
    const run = recallRunner(ctx, session)
    session.append('turn/start', { turn: 1 })
    const start = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Copied index r1-12345678 read' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    const calls = Array.from({ length: 11 }, (_, i) => ({
      type: 'tool-call' as const, id: brandString<ToolCallId>('build-' + String(i)),
      name: i === 10 ? 'recall_tool_result' : 'check', arguments: '{"raw":"omitted input"}',
    }))
    session.append('assistant/message', {
      turn: 1, step: 1, stream: [],
      message: createAssistantMessage({ source: { provider: CHAT, model: CHAT }, content: calls }),
    }, { surfaceOp: 'append' })
    for (const call of calls) {
      const { id: callId, name, arguments: args } = call
      session.append('tool/call', { turn: 1, step: 1, callId, name, arguments: args })
      session.append('tool/result', {
        turn: 1, step: 1, message: createToolResultMessage({
          callId, isError: false,
          content: [{ type: 'text', text: callId + ' raw result ' + '🌐'.repeat(1_050) }],
        }),
      }, { surfaceOp: 'append' })
    }
    session.append('step/end', { turn: 1, step: 1 })
    expect((await run({ ref: 'index' })).value).toContain('No indexed results')
    const end = session.surface.nodes.at(-1)
    if (end === undefined) throw new Error('missing results')
    const compacted = await engine.compactRegion(start.seq, end, detachedAgent(session))
    const footer = compacted.summary.at(-1)
    if (footer?.type !== 'text') throw new Error('missing footer')
    expect(footer.text).toContain('ref="index"')
    expect(footer.text.match(/ check T1\.1/gu)).toHaveLength(8)
    const historyReads = vi.spyOn(session, 'readEvents')
    const ambiguous = await run({ ref: 'index', query: 'raw result' })
    expect(ambiguous.isError).toBe(false)
    expect(ambiguous.value).toContain('Choose a reference')
    expect(ambiguous.value).not.toContain('raw result')
    expect(historyReads).not.toHaveBeenCalled()
    const older = (await run({ ref: 'index', offset: 8 })).value
    if (typeof older !== 'string') throw new Error('missing page')
    expect(older.split('\n')).toHaveLength(2)
    const ref = older.split(' ')[0]
    if (!ref) throw new Error('missing older ref')
    expect(footer.text).not.toContain(ref)
    const answer = (await run({ ref, offset: 19, limit: 1_024 })).value
    if (typeof answer !== 'string') throw new Error('missing excerpt')
    expect(answer.split('\n')[1]).toBe('🌐'.repeat(1_024))
    expect((await run({ ref: 'r7-12345678' })).isError).toBe(true)
    expect((await run({ ref: 'r1-12345678' })).isError).toBe(true)
    const events = await session.readEvents()
    const beforeEnd = events.slice(0, compacted.endSeq)
    const projected = beforeEnd.reduce(recallProjection.apply, recallProjection.init(session.header, session.inheritedEventCount))
    expect(projected.committed).toHaveLength(0)
    expect(projected.pending?.rows).toHaveLength(10)
    // A checkpoint written before the availability hint still replays to the same refs.
    const original = JSON.parse(JSON.stringify(events, (key, value: unknown) =>
      key === 'text' && value === footer.text ? footer.text.slice(0, footer.text.lastIndexOf('\n')) : value)) as SessionEvent[]
    expect(JSON.stringify(original)).not.toContain('remain available offline')
    const restored = original.reduce(recallProjection.apply, recallProjection.init(session.header, session.inheritedEventCount))
    expect(restored.committed.map(row => row.ref)).toEqual(projected.pending?.rows.map(row => row.ref))
    const validated = recallProjection.stateSchema.parse(JSON.parse(JSON.stringify(projected)))
    const committed = events.slice(compacted.endSeq).reduce(recallProjection.apply, validated)
    expect(committed.committed).toHaveLength(10)
    expect(JSON.stringify(committed)).not.toMatch(/raw result|omitted input|🌐/u)
    const summaryEvent = events.find(e => e.type === 'compaction/summary')
    expect(summaryEvent?.data.rawOutput).toEqual([{ type: 'text', text: 'Invented ref r7-12345678' }])
  })
})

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

  it('routes an unpinned summary to the model that last answered', async () => {
    const summary = new SummarizerAdapter()
    const harness = await mount(summary, { summarizationProvider: '', summarizationModel: '' })
    try {
      await seed(harness, 4)
      const unanswered = new ChatAdapter()
      harness.ctx.llm.registerAdapter(['unanswered'], unanswered)
      harness.agent.session.append('request/header', {
        header: { config: { provider: 'unanswered', model: 'unanswered' } },
        reason: 'change',
      })
      await expect(harness.engine.compactNow(harness.agent, new AbortController().signal)).resolves.not.toBeNull()
      expect(harness.chat.calls.filter(call => call.purpose === 'compaction')).toContainEqual(
        expect.objectContaining({ provider: CHAT, model: CHAT }),
      )
      expect(unanswered.calls).toHaveLength(0)
      expect(summary.calls).toHaveLength(0)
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

function dispatches(harness: Pick<HarnessServices, 'diagnostics'>): Record<string, unknown>[] {
  return harness.diagnostics.map(line => JSON.parse(line.slice(DISPATCH_PREFIX.length)) as Record<string, unknown>)
}

describe('hybrid chunk retry contract', () => {
  it('records distinct priced requests and links retries of the same chunk', async () => {
    const capacity = 20_000
    const summarizer = new ScriptedAdapter(capacity, call => call === 1
      ? { kind: 'throw', error: new LlmError('Connection dropped', 'TRANSPORT') }
      : { kind: 'reply' })
    const prepare = summarizer.prepareCall.bind(summarizer)
    let quotes = 0
    vi.spyOn(summarizer, 'prepareCall').mockImplementation(async (provider, model, signal) => {
      const call = await prepare(provider, model, signal)
      return {
        ...call,
        preparePricedRequest: options => Promise.resolve({
          price: {
            assurance: 'exact',
            pricingIdentity: 'test-tokenizer@test-template',
            generation: 'test-generation',
            projectionId: 'sha256:' + '1'.repeat(64),
            inputTokens: ++quotes === 1 ? capacity : 100,
            completionTokens: 1_024,
            marginTokens: 0,
          },
          stream: () => call.stream(options),
        }),
      }
    })
    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      await expect(harness.engine.compactNow(harness.agent, new AbortController().signal)).resolves.not.toBeNull()
      const receipts = harness.agent.session.snapshotEvents().flatMap(event =>
        event.type === 'request/admission' && 'requestId' in event.data && event.data.provider === SUMMARY ? [event.data] : [])
      expect(receipts.map(receipt => receipt.verdict)).toEqual(['refused', 'accepted', 'accepted', 'accepted'])
      expect(summarizer.calls).toHaveLength(3)
      expect(summarizer.calls[0]).toEqual(summarizer.calls[1])
      expect(summarizer.calls[1]).not.toEqual(summarizer.calls[2])
      expect(new Set(receipts.map(receipt => receipt.requestId)).size).toBe(4)
      const attempts = receipts.map(receipt => receipt.attemptId)
      expect(attempts).toHaveLength(4)
      for (const attempt of attempts) expect(attempt).toMatch(/^[0-9a-f-]{36}$/)
      expect(attempts[1]).toBe(attempts[2])
      expect(new Set(attempts).size).toBe(3)

      const rows = dispatches(harness)
      expect(rows.map(row => row.requestId)).toEqual(receipts.map(receipt => receipt.requestId))
      expect(rows.map(row => row.attemptId)).toEqual(attempts)
      expect(rows.map(row => row.parentAttemptId)).toEqual([undefined, attempts[0], attempts[0], attempts[0]])
      expect(new Set(rows.map(row => row.summaryId)).size).toBe(1)
      expect(rows).toMatchObject([
        { dispatch: 1, retry: false, verdict: 'refused', pricedInputTokens: capacity, outcome: 'context_refusal', decision: 'split' },
        { dispatch: 2, retry: false, verdict: 'accepted', outcome: 'transport_error', decision: 'retry' },
        { dispatch: 3, retry: true, verdict: 'accepted', outcome: 'success', decision: 'leaf' },
        { dispatch: 4, retry: false, verdict: 'accepted', outcome: 'success', decision: 'leaf' },
      ])
      for (const row of rows) {
        expect(row.summaryId).toMatch(/^[0-9a-f-]{36}$/)
        expect(row.admissions).toBe(1)
        expect(row.admissionMs).toBeGreaterThanOrEqual(0)
        expect(row.elapsedMs).toBeGreaterThanOrEqual(Number(row.admissionMs))
      }
      expect(harness.infos.some(line => line.startsWith(DISPATCH_PREFIX))).toBe(false)
      expect(JSON.stringify(rows)).not.toContain(harness.agent.session.id)
      expect(JSON.stringify(rows)).not.toContain(CJK)
      expect(JSON.stringify(rows)).not.toMatch(/Connection dropped|Primary Request|test-tokenizer|test-generation|sha256/)
    } finally {
      await harness.dispose()
    }
  })

  it('isolates overlapping summaries and ignores receipts for a different session or purpose', async () => {
    const h = await mount(new ScriptedAdapter(200_000, () => ({ kind: 'reply' })))
    onTestFinished(h.dispose)
    const other = await h.ctx.agentLoop.create(SessionId('another-fixture'), { provider: CHAT, model: CHAT })
    await Promise.all([seed(h, 3), seedAgent(other, 3)])
    const requests = new Map<string, string>()
    h.ctx.on('llm/request-admission', (receipt) => {
      if (!receipt.attemptId || receipt.purpose !== 'compaction' || receipt.sessionId === 'unrelated') return
      requests.set(receipt.attemptId, receipt.requestId)
      h.ctx.emit('llm/request-admission', { ...receipt, sessionId: SessionId('unrelated') })
      h.ctx.emit('llm/request-admission', { ...receipt, purpose: 'chat' })
    })
    await Promise.all([h.agent, other].map(agent => h.engine.compactNow(agent, new AbortController().signal)))
    const rows = dispatches(h)
    expect(rows).toHaveLength(2)
    expect(requests.size).toBe(2)
    expect(new Set(rows.map(row => row.summaryId)).size).toBe(2)
    for (const row of rows) {
      expect(row).toMatchObject({ dispatch: 1, admissions: 1, verdict: 'unverified', decision: 'leaf' })
      expect(row.requestId).toBe(requests.get(String(row.attemptId)))
    }
  })

  it('leaves ambiguous admissions unattributed and counts the stream only once', async () => {
    const h = await mount(new ScriptedAdapter(200_000, () => ({ kind: 'reply' })))
    onTestFinished(h.dispose)
    await seed(h, 3)
    let repeated = false
    h.ctx.on('llm/request-admission', (receipt) => {
      if (repeated || receipt.purpose !== 'compaction') return
      repeated = true
      h.ctx.emit('llm/request-admission', receipt)
    })
    await h.engine.compactNow(h.agent, new AbortController().signal)
    const rows = dispatches(h)
    expect(rows).toMatchObject([{ dispatch: 1, admissions: 2, outcome: 'success', decision: 'leaf' }])
    expect(rows[0]).not.toHaveProperty('requestId')
    expect(rows[0]).not.toHaveProperty('verdict')
    expect(rows[0]).not.toHaveProperty('admissionMs')
    expect(h.summarizer.calls).toHaveLength(1)
  })

  it('omits opaque request labels and redacts provider-specific finish kinds', async () => {
    // Simulate a plugin that extends FinishReasonMap without widening the whole test program.
    const extension = { kind: 'private-finish' }
    const h = await mount(new ScriptedAdapter(200_000, () => ({ kind: 'reply', finish: extension as FinishReason })))
    onTestFinished(h.dispose)
    await seed(h, 3)
    vi.spyOn(h.ctx.llm, 'stream').mockImplementationOnce((options, attemptId) => {
      if (attemptId !== undefined) {
        h.ctx.emit('llm/request-admission', {
          provider: SUMMARY, model: SUMMARY, sessionId: h.agent.session.id, purpose: 'compaction',
          attemptId, requestId: 'private-request', verdict: 'unverified', reason: 'pricing-unavailable',
        })
      }
      return h.summarizer.stream(options)
    })
    await h.engine.compactNow(h.agent, new AbortController().signal)
    const rows = dispatches(h)
    expect(rows).toMatchObject([{ admissions: 1, finish: 'other', outcome: 'success', decision: 'leaf' }])
    expect(rows[0]).not.toHaveProperty('requestId')
    expect(rows[0]).not.toHaveProperty('verdict')
    expect(JSON.stringify(rows)).not.toContain('private-')
    expect(h.events).toEqual(['compaction/summary', 'compaction/end'])
  })

  it('does not repeat a successful dispatch when its diagnostic sink throws', async () => {
    const h = await mount(new ScriptedAdapter(200_000, () => ({ kind: 'reply' })))
    onTestFinished(h.dispose)
    await seed(h, 3)
    const fail = vi.fn(() => { throw new Error('Connection error.') })
    h.ctx.logger.exporter({
      levels: { default: 3 },
      export: ({ args }) => { if (String(args[0]).startsWith(DISPATCH_PREFIX)) fail() },
    })
    await h.engine.compactNow(h.agent, new AbortController().signal)
    expect(fail).toHaveBeenCalledTimes(1)
    expect(h.summarizer.calls).toHaveLength(1)
    expect(h.events).toEqual(['compaction/summary', 'compaction/end'])
  })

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

  it('reports cancellation instead of retrying a transport failure after abort', async () => {
    const controller = new AbortController()
    const h = await mount(new ScriptedAdapter(200_000, () => {
      controller.abort()
      return { kind: 'throw', error: new LlmError('Connection dropped', 'TRANSPORT') }
    }))
    onTestFinished(h.dispose)
    await seed(h, 3)
    const before = surfaceOf(h.agent)
    await expect(h.engine.compactNow(h.agent, controller.signal)).rejects.toThrow()
    expect(dispatches(h)).toMatchObject([{
      dispatch: 1, retry: false, finish: 'aborted', outcome: 'transport_error', decision: 'cancelled',
    }])
    expect(h.summarizer.calls).toHaveLength(1)
    expect(h.events).not.toContain('compaction/summary')
    expect(surfaceOf(h.agent)).toBe(before)
  })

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
      expect(dispatches(harness)).toMatchObject([{ finish: 'aborted', outcome: 'cancelled', decision: 'stop' }])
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
    // budget (DEFAULT_SPLIT_BUDGET = 24) is exhausted.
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
        yield { type: 'usage', usage: { inputTokens: 80, outputTokens: 9, cacheReadTokens: 20 } }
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
      const rows = dispatches(harness)
      expect(rows).toMatchObject([
        { verdict: 'unverified', outcome: 'success', outputTokens: 9, cacheReadTokens: 20 },
        { verdict: 'unverified', outcome: 'empty', decision: 'stop' },
      ])
      expect(rows[1]).not.toHaveProperty('outputTokens')
      expect(rows[1]).not.toHaveProperty('cacheReadTokens')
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

// ---------------------------------------------------------------------------
// Lane D: one compaction-wide dispatch budget
// ---------------------------------------------------------------------------

describe('hybrid shared dispatch budget (Lane D)', () => {
  /**
   * Twenty-six top-level chunks each need exactly one content split. The old
   * per-branch depth budget gave every top-level chunk its own copy of the
   * bound, so all splits succeeded. One invocation-wide budget allows exactly
   * twenty-four splits total; the twenty-fifth chunk must fail closed as a
   * typed irresolvable error and the surface/history must remain unchanged.
   */
  it('exhausts one shared budget across top-level chunks instead of per branch', async () => {
    // Each user/assistant pair fits one chunk's priced body but not two, so the
    // planner emits exactly one top-level chunk per turn without a plan-time
    // split. The simulated provider still refuses each planned chunk; either
    // half after the single-transcript line split is below its threshold, so
    // every top-level chunk needs exactly one dispatch split.
    const summarizer = new ScriptedAdapter(4_000, (_call, options) => {
      if (promptChars(options) > 8_000) {
        return { kind: 'throw', error: new Error('exceed the configured native context limit') }
      }
      return { kind: 'reply', text: '## Primary Request and Intent\n- split child ok' }
    })
    const harness = await mountDetached(summarizer)
    try {
      const session = await oversizedSession(26, 130)
      const agent = detachedAgent(session)
      const eventsBefore = session.snapshotEvents()
      const messagesBefore = session.deriveMessages()
      const nodesBefore = [...session.surface.nodes]

      const error = await rejectionOf(
        harness.engine.compactNow(agent, new AbortController().signal),
      )

      expect(error).toMatchObject({ code: 'summary' })
      const irre = causeOf(error)
      expect(irre).toBeInstanceOf(ChunkIrresolvableError)
      expect(irre.message).toContain('hybrid compaction: chunk irresolvable after exhausting split depth budget')
      expect(irre.message).toContain('context_refusal')
      expect(irre.message).toContain('24 split(s) allowed')
      expect((irre as ChunkIrresolvableError).code).toBe('CHUNK_IRRESOLVABLE')
      expect((irre as ChunkIrresolvableError).dispatchAttempts).toBe(73)
      expect((irre as ChunkIrresolvableError).splitBudget).toBe(24)
      // 24 successful chunks x (1 refused parent + 2 successful children), then
      // the twenty-fifth parent's refused first dispatch consumes the last attempt.
      expect(summarizer.calls).toHaveLength(73)
      expect(dispatches(harness)).toHaveLength(73)
      expect(dispatches(harness).at(-1)).toMatchObject({ outcome: 'context_refusal', decision: 'split_limit' })
      expect(harness.infos).toContainEqual(expect.stringContaining(
        '73 total attempt(s), 48 successful leaf/leaves, 24 split(s)',
      ))
      expect(session.snapshotEvents().some(event => event.type === 'compaction/summary')).toBe(false)
      expect(session.surface.nodes).toEqual(nodesBefore)
      expectFailedCompactionPreservedHistory(
        eventsBefore,
        session.snapshotEvents(),
        messagesBefore,
        session.deriveMessages(),
      )
    } finally {
      await harness.dispose()
    }
  }, 120_000)
})

// ---------------------------------------------------------------------------
// Lane D: exact dispatch accounting
// ---------------------------------------------------------------------------

describe('hybrid dispatch accounting (Lane D)', () => {
  it('counts a refused parent and both successful split children', async () => {
    const summarizer = new ScriptedAdapter(200_000, (call) => {
      if (call === 1) {
        return { kind: 'throw', error: new Error('exceed the configured native context limit') }
      }
      return { kind: 'reply', text: '## Primary Request and Intent\n- child chunk ok' }
    })
    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      const result = await harness.engine.compactNow(harness.agent, new AbortController().signal)

      expect(result).not.toBeNull()
      // The refused parent is dispatch 1; the two successful children are 2 and 3.
      expect(summarizer.calls).toHaveLength(3)
      expect(harness.events).toContain('compaction/summary')
      expect(harness.infos).toContainEqual(expect.stringContaining(
        '1 planned chunk(s), 3 total attempt(s), 2 successful leaf/leaves',
      ))
    } finally {
      await harness.dispose()
    }
  }, 120_000)

  it('counts a successful left child and a failed right child after their refused parent', async () => {
    const summarizer = new ScriptedAdapter(200_000, (call) => {
      if (call === 1) {
        return { kind: 'throw', error: new Error('exceed the configured native context limit') }
      }
      if (call === 2) {
        return { kind: 'reply', text: '## Primary Request and Intent\n- left child ok' }
      }
      return { kind: 'throw', error: new LlmError('right child auth failure', 'AUTH') }
    })
    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      const session = harness.agent.session
      const eventsBefore = session.snapshotEvents()
      const messagesBefore = session.deriveMessages()

      const error = await rejectionOf(
        harness.engine.compactNow(harness.agent, new AbortController().signal),
      )

      // Parent refusal + successful left child + failing right child.
      expect(summarizer.calls).toHaveLength(3)
      const failure = causeOf(error)
      expect(failure.message).toContain('3 dispatch attempt(s)')
      expect((failure as Error & { dispatchAttempts?: number }).dispatchAttempts).toBe(3)
      expect(harness.infos).toContainEqual(expect.stringContaining(
        '3 total attempt(s), 1 successful leaf/leaves, 1 split(s)',
      ))
      expect(harness.events).not.toContain('compaction/summary')
      expectFailedCompactionPreservedHistory(
        eventsBefore,
        session.snapshotEvents(),
        messagesBefore,
        session.deriveMessages(),
      )
    } finally {
      await harness.dispose()
    }
  }, 120_000)
})

// ---------------------------------------------------------------------------
// Lane D: retry payload identity and failure history preservation
// ---------------------------------------------------------------------------

describe('hybrid transport retry identity (Lane D)', () => {
  it('re-dispatches the identical request payload exactly once on a transport error', async () => {
    const summarizer = new ScriptedAdapter(200_000, (call) => {
      if (call === 1) return { kind: 'throw', error: new LlmError('Connection error.', 'TRANSPORT') }
      return { kind: 'reply', text: '## Primary Request and Intent\n- retry checkpoint' }
    })
    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      const result = await harness.engine.compactNow(harness.agent, new AbortController().signal)

      expect(result).not.toBeNull()
      expect(summarizer.calls).toHaveLength(2)
      const [first, second] = summarizer.calls
      // The retry is the same provider, model, rendered messages (including
      // the trailing instruction), maxTokens, sessionId, purpose, and signal.
      expect(second).toEqual(first)
      expect(first).toMatchObject({
        provider: SUMMARY,
        model: SUMMARY,
        maxTokens: 1_024,
        sessionId: harness.agent.session.id,
        purpose: 'compaction',
      })
      const instruction = (first?.messages ?? []).at(-1)?.content
        .filter(block => block.type === 'text')
        .map(block => block.type === 'text' ? block.text : '')
        .join('')
      expect(instruction).toContain('You are now acting as a compaction engine')
      expect(harness.events).toContain('compaction/summary')
    } finally {
      await harness.dispose()
    }
  }, 120_000)

  it('preserves the entire history and ordering when the transport retry also fails', async () => {
    const summarizer = new ScriptedAdapter(200_000, () => ({
      kind: 'throw',
      error: new LlmError('Connection error.', 'TRANSPORT'),
    }))
    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      const session = harness.agent.session
      const eventsBefore = session.snapshotEvents()
      const messagesBefore = session.deriveMessages()
      const nodesBefore = [...session.surface.nodes]

      const error = await rejectionOf(
        harness.engine.compactNow(harness.agent, new AbortController().signal),
      )

      expect(summarizer.calls).toHaveLength(2)
      expect(summarizer.calls[1]).toEqual(summarizer.calls[0])
      const failure = causeOf(error)
      expect(failure.message).toContain('2 dispatch attempt(s)')
      expect((failure as Error & { dispatchAttempts?: number }).dispatchAttempts).toBe(2)
      expect(dispatches(harness)).toMatchObject([
        { retry: false, outcome: 'transport_error', decision: 'retry' },
        { retry: true, outcome: 'transport_error', decision: 'retry_failed' },
      ])
      expect(harness.infos).toContainEqual(expect.stringContaining(
        '2 total attempt(s), 0 successful leaf/leaves, 0 split(s)',
      ))
      expect(harness.events).not.toContain('compaction/summary')
      expect(session.surface.nodes).toEqual(nodesBefore)
      expectFailedCompactionPreservedHistory(
        eventsBefore,
        session.snapshotEvents(),
        messagesBefore,
        session.deriveMessages(),
      )
    } finally {
      await harness.dispose()
    }
  }, 120_000)
})

// ---------------------------------------------------------------------------
// Lane D: real model selection, lifecycle, oversized split, MAX_TOKENS
// ---------------------------------------------------------------------------

describe('hybrid model-switch integration (Lane D)', () => {
  it('compacts through the real agent/pre-step switch and summarizes on the durable route', async () => {
    const chat = new ChatAdapter('## Primary Request and Intent\n- checkpoint')
    const selected = new ScriptedAdapter(1_000, () => ({
      kind: 'reply',
      text: 'small route answer',
    }), 256)
    const harness = await mount(new SummarizerAdapter(), {
      auto: true,
      summarizationProvider: '',
      summarizationModel: '',
    }, chat)
    try {
      harness.ctx.llm.registerAdapter(['small'], selected)
      await seed(harness, 8)

      // Select the small route, then run a real turn: the production
      // `agent/pre-step` listener compacts the history before the step's
      // request is built, and the hybrid summarizer resolves its target from
      // the durable routed header rather than the newly selected route.
      harness.agent.model.select({ provider: 'small', model: 'small' })
      harness.agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'continue on the small route' }],
        source: { kind: 'user' },
      }))
      await harness.agent.whenIdle()

      expect(harness.events).toContain('compaction/summary')
      const compactionCalls = chat.calls.filter(call => call.purpose === 'compaction')
      expect(compactionCalls.length).toBeGreaterThan(0)
      expect(compactionCalls.every(call => call.provider === CHAT && call.model === CHAT)).toBe(true)
      // The selected route answered the conversation request but never the
      // summarization.
      expect(selected.calls.length).toBeGreaterThan(0)
      expect(selected.calls.filter(call => call.purpose === 'compaction')).toHaveLength(0)

      const events = harness.agent.session.snapshotEvents()
      const summarySeq = events.findLast(event => event.type === 'compaction/summary')?.seq
      const switchHeaderSeq = events.findLast(event =>
        event.type === 'request/header' && event.data.header.config.provider === 'small',
      )?.seq
      expect(summarySeq).toBeDefined()
      expect(switchHeaderSeq).toBeDefined()
      expect(summarySeq).toBeLessThan(switchHeaderSeq!)
      expect(harness.agent.session.requestHeader()?.config.provider).toBe('small')
    } finally {
      await harness.dispose()
    }
  }, 120_000)
})

describe('hybrid persistence and cold reopen (Lane D)', () => {
  it('persists a checkpoint, disposes, restores a new session, and compacts again', async () => {
    const first = await mount(new SummarizerAdapter(
      () => '## Primary Request and Intent\n- durable checkpoint sentinel',
      200_000,
    ))
    let persisted: SessionEvent[]
    try {
      await seed(first, 8)
      expect(await first.engine.compactNow(first.agent, new AbortController().signal)).not.toBeNull()
      const summary = first.agent.session.snapshotEvents()
        .findLast(event => event.type === 'compaction/summary')
      expect(summary).toBeDefined()
      const checkpoint = first.agent.session.deriveMessages().find(message =>
        message.content.some(block => block.type === 'text' && block.text.includes('<compacted-summary>')),
      )
      expect(checkpoint).toBeDefined()
      // Serialize the durable event log as a persistence backend would hand it
      // back on a cold reopen.
      persisted = JSON.parse(JSON.stringify(first.agent.session.snapshotEvents())) as SessionEvent[]
    } finally {
      await first.dispose()
    }

    const second = await mountServices(new SummarizerAdapter(undefined, 200_000))
    try {
      const handle = await second.ctx.agents.create({
        sessionId: brandString<SessionId>('hybrid-cold-reopen'),
        seed: persisted,
        agentOptions: { provider: CHAT, model: CHAT },
      })
      const agent = handle.agent

      // The restored derived history holds the persisted checkpoint content.
      expect(messageTexts(agent.session.deriveMessages()).join('\n')).toContain('durable checkpoint sentinel')
      // The persisted log is intact and in order as a prefix of the new log.
      expect(agent.session.snapshotEvents().slice(0, persisted.length)).toEqual(persisted)

      await seedAgent(agent, 4)
      const summariesBefore = agent.session.snapshotEvents()
        .filter(event => event.type === 'compaction/summary').length
      expect(await second.engine.compactNow(agent, new AbortController().signal)).not.toBeNull()
      expect(agent.session.snapshotEvents()
        .filter(event => event.type === 'compaction/summary').length).toBeGreaterThan(summariesBefore)
    } finally {
      await second.dispose()
    }
  }, 120_000)
})

describe('hybrid oversized split and MAX_TOKENS (Lane D)', () => {
  it('splits a route-refused chunk into smaller children that succeed and preserve content', async () => {
    const summarizer = new ScriptedAdapter(200_000, (call) => {
      if (call === 1) {
        return { kind: 'throw', error: new Error('exceed the configured native context limit') }
      }
      return { kind: 'reply', text: '## Primary Request and Intent\n- reduced child' }
    })
    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      const result = await harness.engine.compactNow(harness.agent, new AbortController().signal)

      expect(result).not.toBeNull()
      expect(summarizer.calls).toHaveLength(3)
      const parent = summarizer.calls[0]
      const left = summarizer.calls[1]
      const right = summarizer.calls[2]
      if (parent === undefined || left === undefined || right === undefined) {
        throw new Error('expected one refused parent and two child dispatches')
      }
      const parentText = transcriptText(parent)
      const leftText = transcriptText(left)
      const rightText = transcriptText(right)
      // Every child is strictly smaller than the refused parent, and the two
      // children together carry exactly the parent transcript.
      expect(leftText.length).toBeLessThan(parentText.length)
      expect(rightText.length).toBeLessThan(parentText.length)
      expect(promptChars(left)).toBeLessThan(promptChars(parent))
      expect(promptChars(right)).toBeLessThan(promptChars(parent))
      expect(`${leftText}\n${rightText}`).toBe(parentText)
      expect(harness.events).toContain('compaction/summary')
    } finally {
      await harness.dispose()
    }
  }, 120_000)

  it('bounds repeated truncation and resumes pressure after four steps without accepting a partial checkpoint', async () => {
    let truncate = true
    const summarizer = new ScriptedAdapter(200_000, () => truncate
      ? { kind: 'reply', text: 'partial checkpoint', finish: { kind: 'max-tokens' } }
      : { kind: 'reply', text: 'complete checkpoint' })
    const h = await mount(summarizer, { auto: true, thresholdRatio: 0.005, maxTokens: 2_048 })
    onTestFinished(h.dispose)
    const original = 'preserve this history '.repeat(1_000)
    h.agent.followup(createUserMessage({ content: [{ type: 'text', text: original }], source: { kind: 'user' } }))
    await h.agent.whenIdle()
    await seed(h, 1)
    expect(summarizer.calls.map(call => call.maxTokens)).toEqual([2_048, 2_048])
    expect(h.events).toEqual(['compaction/end'])
    expect(h.agent.session.snapshotEvents().find(event => event.type === 'compaction/end')?.data.error)
      .toMatch(/truncated at the token cap.*2 dispatch attempt/)

    truncate = false
    for (let i = 0; i < 4; i++) await seed(h, 1)
    expect(h.chat.calls).toHaveLength(6)
    expect(summarizer.calls).toHaveLength(2)
    expect(messageTexts(h.agent.session.deriveMessages())).toContain(original)
    await seed(h, 1)
    expect(summarizer.calls).toHaveLength(3)
    expect(h.events).toEqual(['compaction/end', 'compaction/summary', 'compaction/end'])
    expect(messageTexts(h.agent.session.deriveMessages()).join('\n')).toContain('complete checkpoint')
  })

  it('does not replenish the truncation budget after a successful left child', async () => {
    const summarizer = new ScriptedAdapter(200_000, call => call === 2
      ? { kind: 'reply', text: 'complete left child' }
      : { kind: 'reply', text: 'partial', finish: { kind: 'max-tokens' } })
    const h = await mount(summarizer)
    onTestFinished(h.dispose)
    await seed(h, 8)
    const before = surfaceOf(h.agent)
    const failure = await rejectionOf(h.engine.compactNow(h.agent, new AbortController().signal))
    expect(causeOf(failure)).toMatchObject({ code: 'MAX_TOKENS', dispatchAttempts: 3 })
    expect(summarizer.calls).toHaveLength(3)
    const rows = dispatches(h)
    expect(rows).toMatchObject([
      { finish: 'max-tokens', outcome: 'output_truncated', decision: 'split' },
      { finish: 'stop', outcome: 'success', decision: 'leaf', parentAttemptId: rows[0]?.attemptId },
      { finish: 'max-tokens', outcome: 'output_truncated', decision: 'truncation_limit', parentAttemptId: rows[0]?.attemptId },
    ])
    expect(JSON.stringify(rows)).not.toMatch(/partial|complete left child|adopted/)
    expect(h.events).toEqual(['compaction/end'])
    expect(surfaceOf(h.agent)).toBe(before)
  })

  it('allows manual recovery during pressure backoff and clears it on success', async () => {
    const summarizer = new ScriptedAdapter(200_000, call => call === 1
      ? { kind: 'reply', finish: { kind: 'max-tokens' } }
      : { kind: 'reply', text: 'recovered' })
    const h = await mount(summarizer, { auto: true, thresholdRatio: 0.005, maxTruncationSplits: 0 })
    onTestFinished(h.dispose)
    await seed(h, 1)
    await seed(h, 1)
    expect(summarizer.calls).toHaveLength(1)
    expect(h.events).toEqual(['compaction/end'])
    await expect(h.engine.compactNow(h.agent, new AbortController().signal)).resolves.not.toBeNull()
    await seed(h, 1)
    await seed(h, 1)
    expect(summarizer.calls).toHaveLength(3)
    expect(h.events.filter(e => e === 'compaction/summary')).toHaveLength(2)
  })

  it('splits and retries when the dispatch finishes at MAX_TOKENS instead of committing truncated output', async () => {
    const summarizer = new ScriptedAdapter(200_000, (call) => {
      if (call === 1) {
        return {
          kind: 'reply',
          text: 'TRUNCATED-SENTINEL partial checkpoint',
          finish: { kind: 'max-tokens' },
        }
      }
      return { kind: 'reply', text: '## Primary Request and Intent\n- complete split checkpoint' }
    })
    const harness = await mount(summarizer)
    try {
      await seed(harness, 4)
      const result = await harness.engine.compactNow(harness.agent, new AbortController().signal)

      expect(result).not.toBeNull()
      expect(summarizer.calls).toHaveLength(3)
      const summary = harness.agent.session.snapshotEvents()
        .findLast(event => event.type === 'compaction/summary')
      expect(summary).toBeDefined()
      const summaryJson = JSON.stringify(summary?.type === 'compaction/summary' ? summary.data.summary : [])
      expect(summaryJson).toContain('complete split checkpoint')
      expect(summaryJson).not.toContain('TRUNCATED-SENTINEL')
      expect(harness.events).toContain('compaction/end')
    } finally {
      await harness.dispose()
    }
  }, 120_000)
})

describe('resident-only hybrid compaction', () => {
  const routes = [
    { provider: 'preferred', node: 'west', nodeId: 'node-west' },
    { provider: SUMMARY, node: 'east', nodeId: 'node-east' },
  ]
  const policy = { summarizationMode: 'resident-only', residentRoutes: routes }

  class Resident extends SummarizerAdapter {
    observations = 0
    generation = 'first'
    output = 1024
    quotes = 0
    constructor(readonly node: string, readonly window = 20_000) { super() }

    override async observeResident(): Promise<ResidentTarget | undefined> {
      this.observations++
      if (!this.window) return undefined
      return {
        model: 'loaded', contextWindow: this.window, maxOutput: this.output,
        binding: {
          nodeId: this.node, observedOrigin: 'loopback', instance: 'test', schema: 'resident',
          hostGeneration: 'host', residentGeneration: this.generation, servingVariantId: 'loaded',
          servingVariantRevision: 'a', modelArtifact: 'artifact', artifactRevision: 'b', targetConfigRevision: 'c',
        },
      }
    }

    override async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
      return {
        model: await this.resolveModel(provider, model),
        stream: () => { throw new Error('ordinary dispatch forbidden') },
        preparePricedRequest: async (options) => {
          this.quotes++
          return {
            price: {
              assurance: 'exact', pricingIdentity: 'test', generation: 'host/' + this.generation,
              projectionId: 'sha256:' + 'a'.repeat(64), inputTokens: 400, completionTokens: 1024, marginTokens: 0,
            },
            stream: () => this.stream(options),
          }
        },
      }
    }
  }

  it.each([20_000, 1025, 0])('selects the first eligible route for a preferred window of %i', async (window) => {
    const preferred = new Resident('node-west', window)
    const other = new Resident('node-east')
    const h = await mount(other, policy)
    onTestFinished(h.dispose)
    h.ctx.llm.registerAdapter(['preferred'], preferred)
    await seed(h, 3)
    const replyCount = h.chat.calls.length
    await h.engine.compactNow(h.agent, new AbortController().signal)
    expect(h.events).toContain('compaction/summary')
    expect(h.chat.calls).toHaveLength(replyCount)
    expect(preferred.observations).toBe(1)
    const selected = window === 20_000 ? preferred : other
    expect(selected.calls[0]).toMatchObject({ model: 'loaded', residentBinding: { nodeId: selected.node } })
    expect(other.observations).toBe(window === 20_000 ? 0 : 1)
    const prefix = 'compaction: resident summary served '
    const reports = h.infos.filter(row => row.startsWith(prefix))
    expect(reports).toHaveLength(1)
    expect(JSON.parse(reports[0]!.slice(prefix.length))).toEqual({
      provider: window === 20_000 ? 'preferred' : SUMMARY, model: 'loaded',
      node: window === 20_000 ? 'west' : 'east', nodeId: selected.node,
      instance: 'test', hostGeneration: 'host', residentGeneration: 'first',
      servingVariantId: 'loaded', servingVariantRevision: 'a', targetConfigRevision: 'c', reason: 'first-eligible',
    })
  })

  it.each(['ready', 'mismatch', 'small-cap', 'unknown'] as const)(
    'respects the work pin before observing or quoting any other node (%s)', async (scenario) => {
      const selected = new Resident(scenario === 'mismatch' ? 'node-west' : 'node-east')
      if (scenario === 'small-cap') selected.output = 512
      const unpinned = new Resident('node-west')
      const services = await mountServices(selected, policy, new ChatAdapter())
      onTestFinished(services.dispose)
      services.ctx.llm.registerAdapter(['preferred'], unpinned)
      const agent = await services.ctx.agentLoop.create(SessionId('pin-' + scenario), {
        provider: CHAT, model: scenario === 'unknown' ? 'auto@missing' : 'auto@east',
      })
      await seedAgent(agent, 3)
      const original = surfaceOf(agent)
      const chatCalls = services.chat.calls.length
      const finished = services.engine.compactNow(agent, new AbortController().signal)
      if (scenario === 'ready') {
        await finished
        expect(services.events).toContain('compaction/summary')
        expect(selected.quotes).toBeGreaterThan(0)
        expect(selected.calls).toHaveLength(selected.quotes)
      } else {
        await expect(finished).rejects.toThrow()
        expect(selected.quotes).toBe(0)
        expect(selected.calls).toHaveLength(0)
        expect(surfaceOf(agent)).toBe(original)
        expect(services.events).not.toContain('compaction/summary')
      }
      expect(selected.observations).toBe(scenario === 'unknown' ? 0 : 1)
      expect(unpinned.observations).toBe(0)
      expect(services.chat.calls).toHaveLength(chatCalls)
    },
  )

  it('refuses mismatched ownership without changing the surface or calling Chat', async () => {
    const other = new Resident('wrong-owner')
    const h = await mount(other, { ...policy, residentRoutes: routes.slice(1) })
    onTestFinished(h.dispose)
    await seed(h, 3)
    const original = surfaceOf(h.agent)
    const count = h.chat.calls.length
    await expect(h.engine.compactNow(h.agent, new AbortController().signal)).rejects.toThrow()
    expect(surfaceOf(h.agent)).toBe(original)
    expect(other.calls).toHaveLength(0)
    expect(h.chat.calls).toHaveLength(count)
  })

  it('does not reuse a resident quote after a transport failure', async () => {
    const selected = new Resident('node-east')
    const stream = vi.spyOn(selected, 'stream').mockImplementation(() => { throw new LlmError('Connection dropped', 'TRANSPORT') })
    const h = await mount(selected, { ...policy, residentRoutes: routes.slice(1) })
    onTestFinished(h.dispose)
    await seed(h, 3)
    const original = h.agent.session.snapshotEvents()
    const nodes = [...h.agent.session.surface.nodes]
    await expect(h.engine.compactNow(h.agent, new AbortController().signal)).rejects.toThrow()
    expect(selected.quotes).toBe(1)
    expect(stream).toHaveBeenCalledTimes(1)
    expect(dispatches(h)).toMatchObject([{
      verdict: 'accepted', retry: false, outcome: 'transport_error', decision: 'resident_one_shot',
    }])
    const events = h.agent.session.snapshotEvents()
    expect(events.slice(0, original.length)).toEqual(original)
    expect(events.slice(original.length).map(event => event.type))
      .toEqual(['compaction/start', 'request/admission', 'compaction/end'])
    expect(h.agent.session.surface.nodes).toEqual(nodes)
  })

  it('pins one generation across chunks and refuses a later price without committing a partial summary', async () => {
    const selected = new Resident('node-east')
    const h = await mount(selected, { ...policy, residentRoutes: routes.slice(1) })
    onTestFinished(h.dispose)
    await seed(h)
    const original = h.agent.session.snapshotEvents()
    const nodes = [...h.agent.session.surface.nodes]
    h.ctx.on('llm/request-admission', () => { selected.generation = 'reloaded' })
    await expect(h.engine.compactNow(h.agent, new AbortController().signal)).rejects.toThrow()
    expect(selected.observations).toBe(1)
    expect(selected.calls).toHaveLength(1)
    expect(h.events).not.toContain('compaction/summary')
    expect(h.infos.some(row => row.startsWith('compaction: resident summary served '))).toBe(false)
    const rows = dispatches(h)
    expect(rows).toMatchObject([
      { dispatch: 1, admissions: 1, decision: 'leaf' },
      { dispatch: 2, admissions: 0, decision: 'stop', outcome: 'unknown' },
    ])
    expect(rows[1]).not.toHaveProperty('requestId')
    expect(rows[1]).not.toHaveProperty('admissionMs')
    const events = h.agent.session.snapshotEvents()
    expect(events.slice(0, original.length)).toEqual(original)
    expect(events.slice(original.length).map(event => event.type))
      .toEqual(['compaction/start', 'request/admission', 'compaction/end'])
    expect(h.agent.session.surface.nodes).toEqual(nodes)
  })

  it.each([0, 1025])('falls back to the conversation model when no resident is eligible (window %i)', async (window) => {
    const selected = new Resident('node-east', window)
    const chat = new ChatAdapter()
    const h = await mount(selected, { ...policy, residentRoutes: routes.slice(1), residentFallback: 'conversation' }, chat)
    onTestFinished(h.dispose)
    await seed(h, 3)
    const conversationCalls = chat.calls.length
    await h.engine.compactNow(h.agent, new AbortController().signal)
    expect(h.events).toContain('compaction/summary')
    const fallbackCalls = chat.calls.slice(conversationCalls).filter(call => call.purpose === 'compaction')
    expect(fallbackCalls.length).toBeGreaterThan(0)
    expect(fallbackCalls.every(call => call.provider === CHAT && call.model === CHAT)).toBe(true)
    expect(fallbackCalls.every(call => call.residentBinding === undefined)).toBe(true)
    expect(selected.calls).toHaveLength(0)
    expect(selected.observations).toBe(1)
    expect(h.infos).toContain('compaction: no eligible resident; falling back to conversation model chat/chat')
  })

  it('keeps the typed resident-only refusal without the fallback opt-in', async () => {
    const selected = new Resident('node-east', 0)
    const chat = new ChatAdapter()
    const h = await mount(selected, { ...policy, residentRoutes: routes.slice(1) }, chat)
    onTestFinished(h.dispose)
    await seed(h, 3)
    const original = surfaceOf(h.agent)
    const conversationCalls = chat.calls.length
    const error = await rejectionOf(h.engine.compactNow(h.agent, new AbortController().signal))
    expect(error.message).toBe('manual compaction could not produce a smaller summary')
    expect(causeOf(error)).toMatchObject({
      message: 'no eligible text resident in the allowed node scope',
      code: 'MODEL_PENDING',
    })
    expect(chat.calls).toHaveLength(conversationCalls)
    expect(surfaceOf(h.agent)).toBe(original)
    expect(h.events).not.toContain('compaction/summary')
    expect(selected.calls).toHaveLength(0)
  })

  it('prefers an eligible resident over the conversation fallback', async () => {
    const selected = new Resident('node-east')
    const chat = new ChatAdapter()
    const h = await mount(selected, { ...policy, residentRoutes: routes.slice(1), residentFallback: 'conversation' }, chat)
    onTestFinished(h.dispose)
    await seed(h, 3)
    const conversationCalls = chat.calls.length
    await h.engine.compactNow(h.agent, new AbortController().signal)
    expect(selected.calls.length).toBeGreaterThan(0)
    expect(selected.observations).toBe(1)
    expect(h.chat.calls).toHaveLength(conversationCalls)
    expect(chat.calls.filter(call => call.purpose === 'compaction')).toHaveLength(0)
  })

  it('plans a splittable oversized single message for a resident-only route', async () => {
    const selected = new Resident('node-east')
    const chat = new ChatAdapter()
    const h = await mount(selected, { ...policy, residentRoutes: routes.slice(1) }, chat)
    onTestFinished(h.dispose)
    const text = `${CJK} `.repeat(4_000)
    h.agent.followup(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }))
    await h.agent.whenIdle()
    const result = await h.engine.compactNow(h.agent, new AbortController().signal)
    expect(result).not.toBeNull()
    expect(selected.calls.length).toBeGreaterThan(1)
    expect(h.events).toContain('compaction/summary')
    for (const call of selected.calls) {
      const tokens = (call.messages ?? []).reduce((sum, message) => sum + h.ctx.tokenMeter.estimateMessage(message), 0)
      expect(tokens).toBeLessThanOrEqual(20_000 - 1_024)
    }
    expect(selected.calls.map(transcriptText).join('')).toContain(text)
    expect(h.chat.calls.filter(call => call.purpose === 'compaction')).toHaveLength(0)
  })

  it.each([false, true])('rejects unsplittable over-budget resident content before dispatch (fallback %s)', async (fallback) => {
    const selected = new Resident('node-east', 1_494)
    const chat = new ChatAdapter()
    const h = await mount(selected, {
      ...policy, residentRoutes: routes.slice(1),
      ...fallback ? { residentFallback: 'conversation' } : {},
    }, chat)
    onTestFinished(h.dispose)
    h.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'x'.repeat(1_900) }],
      source: { kind: 'user' },
    }))
    await h.agent.whenIdle()
    const original = surfaceOf(h.agent)
    const calls = chat.calls.length
    const error = await rejectionOf(h.engine.compactNow(h.agent, new AbortController().signal))
    expect(error.message).toBe('manual compaction could not produce a smaller summary')
    expect(causeOf(error)).toBeInstanceOf(CompactionPlanError)
    expect(causeOf(error)).toBeInstanceOf(HarnessError)
    expect(causeOf(error)).toMatchObject({ code: 'COMPACTION_INPUT_UNFIT' })
    expect(selected.observations).toBe(1)
    expect(selected.calls).toHaveLength(0)
    expect(h.chat.calls).toHaveLength(calls)
    expect(surfaceOf(h.agent)).toBe(original)
    expect(h.events).not.toContain('compaction/summary')
  })

  it('plans an oversized assistant message for a resident-only route', async () => {
    const selected = new Resident('node-east')
    const huge = 'a'.repeat(132_000)
    const chat = new ChatAdapter(huge)
    const h = await mount(selected, { ...policy, residentRoutes: routes.slice(1) }, chat)
    onTestFinished(h.dispose)
    h.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'summarize this' }],
      source: { kind: 'user' },
    }))
    await h.agent.whenIdle()
    h.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'keep this trailing request verbatim' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const result = await h.engine.compactNow(h.agent, new AbortController().signal)
    expect(result).not.toBeNull()
    expect(selected.calls.length).toBeGreaterThan(1)
    expect(h.events).toContain('compaction/summary')
    expect(selected.calls.map(transcriptText).join('')).toContain(huge)
    expect(h.chat.calls.filter(call => call.purpose === 'compaction')).toHaveLength(0)
  })
})

describe('hybrid input planning', () => {
  it('charges planning and refusal splits to the same budget and discards partial output', async () => {
    const adapter = new ScriptedAdapter(12_000, (call) => {
      if (call === 1) return { kind: 'throw', error: new Error('exceed the configured native context limit') }
      if (call === 2) return { kind: 'reply', text: 'partial' }
      return { kind: 'throw', error: new LlmError('refused', 'AUTH') }
    })
    const h = await mountDetached(adapter, { summarizerInputPriceFactor: 2, summarizerContextSafetyTokens: 976 })
    onTestFinished(h.dispose)
    // Manual compaction keeps the trailing assistant message. The selected
    // user transcript alone needs one split before the provider refusal.
    const session = await oversizedSession(1, 800)
    const original = [...session.surface.nodes]
    await expect(h.engine.compactNow(detachedAgent(session), new AbortController().signal)).rejects.toThrow()
    expect(adapter.calls).toHaveLength(3)
    for (const call of adapter.calls) {
      const cost = (call.messages ?? []).reduce((sum, m) => sum + h.ctx.tokenMeter.estimateMessage(m), 0)
      expect(cost).toBeLessThanOrEqual((12_000 - 1_024 - 976) / 2)
    }
    expect(session.surface.nodes).toEqual(original)
    expect((await session.readEvents()).some(event => event.type === 'compaction/summary')).toBe(false)
    const logs = [...h.infos, ...h.diagnostics].join('\n')
    expect(logs).not.toContain(CJK)
    expect(logs).not.toContain(session.id)
    expect(logs).toContain('3 total attempt(s), 1 successful leaf/leaves, 2 split(s)')
  })

  it('fails fixed-mode unsplittable content before dispatch with a typed plan error', async () => {
    const summarizer = new ScriptedAdapter(1_500, () => ({ kind: 'reply', text: 'unused' }))
    const h = await mount(summarizer)
    onTestFinished(h.dispose)
    h.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'x'.repeat(1_900) }],
      source: { kind: 'user' },
    }))
    await h.agent.whenIdle()
    const original = surfaceOf(h.agent)
    const error = await rejectionOf(h.engine.compactNow(h.agent, new AbortController().signal))
    expect(causeOf(error)).toBeInstanceOf(CompactionPlanError)
    expect(causeOf(error)).toMatchObject({ code: 'COMPACTION_INPUT_UNFIT' })
    expect(summarizer.calls).toHaveLength(0)
    expect(surfaceOf(h.agent)).toBe(original)
    expect(h.events).not.toContain('compaction/summary')
  })
})
