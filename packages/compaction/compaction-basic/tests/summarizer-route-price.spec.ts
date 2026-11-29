/**
 * Summarizer chunks are priced for the summarizer route, not for the bare
 * window (DSH-BUG-0014).
 *
 * The token meter prices content with one fixed heuristic, while a resident
 * route renders the same content with its own template and tokenizer. Measured
 * on the KINF 27B resident route: the hybrid chunk envelope rendered 1.21x its
 * estimate (raw content 1.26x, pure CJK 2.84x). A chunk planned to
 * `window - maxTokens` therefore either overflows the native context
 * (`context_exceeded` before generation) or has its completion cap clamped to
 * one token by the provider's own context clamp.
 *
 * `summarizerInputPriceFactor` carries that per-route ratio:
 * `floor((window - maxTokens - safety) / factor)` estimated tokens per chunk.
 */
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import HybridCompactionEngine, { summarizerInputBudget } from '@deepseek-ai/dsh-compaction-basic/hybrid'
import { describe, expect, it } from 'vitest'

const SUMMARIZER_WINDOW = 98_304
const SUMMARY_CAP = 1_024
/** Measured KINF 27B resident chunk-envelope density (rendered / estimate). */
const KINF_RENDER_FACTOR = 1.21
/** pi-ai's provider context safety margin inside the same window. */
const PI_AI_SAFETY_TOKENS = 4_096

class SummarizerAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const summary = model === 'summary'
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: summary ? SUMMARIZER_WINDOW : 200_000 },
      defaultMaxTokens: summary ? 32_768 : 4_096,
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'CHECKPOINT SECTION' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

interface PricedRun {
  summarizer: GenerateOptions[]
  estimated: number[]
}

/**
 * Compact one oversized history with the given route price.
 * @param factor - summarizer input price factor; omitted keeps the estimate.
 * @param safety - provider context safety tokens reserved inside the window.
 * @returns the summarizer requests and their meter-estimated input prices.
 */
async function runCompact(factor?: number, safety?: number): Promise<PricedRun> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-route-price-')))
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(SessionQueryEngine, [])
    const adapter = new SummarizerAdapter()
    ctx.llm.registerAdapter(['probe'], adapter)
    const engine = new HybridCompactionEngine(ctx, {
      auto: false,
      thresholdRatio: 0.5,
      headroomTokens: 0,
      retainTokens: 0,
      maxTokens: SUMMARY_CAP,
      summarizationProvider: 'probe',
      summarizationModel: 'summary',
      summarizationFallback: 'error',
      ...factor === undefined ? {} : { summarizerInputPriceFactor: factor },
      ...safety === undefined ? {} : { summarizerContextSafetyTokens: safety },
    })
    const agent = await ctx.agentLoop.create(
      SessionId(`route-price-${String(factor)}-${String(safety)}`),
      { provider: 'probe', model: 'chat' },
      { cwd: root },
    )
    // Twelve balanced groups of ~62k chars (~15k heuristic tokens each, ~180k
    // in total). One group must stay unsplittable, so the history is delivered
    // as separate turns; the aggregate then splits into chunks whose largest
    // member depends on the price: above the 1.21x budget when unpriced, at or
    // below it once the route price is declared.
    const unit = 'Deployment review records every provider row, binding header and exact settings revision. '
    for (let index = 0; index < 12; index += 1) {
      agent.followup(createUserMessage({ content: [{ type: 'text', text: unit.repeat(600) }], source: { kind: 'user' } }))
    }
    await agent.whenIdle()
    // The manual (`/compact`) path: it opens its own turn-null records, so the
    // same summarizer planning used by the canary runs here.
    await engine.compactNow(agent, new AbortController().signal)
    const summarizer = adapter.requests.filter(request => request.model === 'summary')
    return {
      summarizer,
      estimated: summarizer.map(request => ctx.tokenMeter.estimateRequest(request.messages ?? [], request.tools)),
    }
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
}

describe('summarizer route price', () => {
  it('divides the window by the route factor and subtracts the provider safety margin', () => {
    const budget = (factor: number, safety: number): number => summarizerInputBudget(
      SUMMARIZER_WINDOW, SUMMARY_CAP, { summarizerInputPriceFactor: factor, summarizerContextSafetyTokens: safety },
    )
    expect(budget(1, 0)).toBe(97_280)
    expect(budget(KINF_RENDER_FACTOR, 0)).toBe(Math.floor(97_280 / KINF_RENDER_FACTOR))
    expect(budget(KINF_RENDER_FACTOR, PI_AI_SAFETY_TOKENS))
      .toBe(Math.floor((SUMMARIZER_WINDOW - SUMMARY_CAP - PI_AI_SAFETY_TOKENS) / KINF_RENDER_FACTOR))
    expect(summarizerInputBudget(SUMMARY_CAP, SUMMARY_CAP, { summarizerInputPriceFactor: 1 }))
      .toBe(0)
  })

  it('prices every summarizer chunk inside the declared route budget', async () => {
    const unpriced = await runCompact()
    const priced = await runCompact(KINF_RENDER_FACTOR)
    const pricedBudget = summarizerInputBudget(
      SUMMARIZER_WINDOW, SUMMARY_CAP, { summarizerInputPriceFactor: KINF_RENDER_FACTOR },
    )
    expect(unpriced.summarizer.length).toBeGreaterThan(0)
    expect(priced.summarizer.length).toBeGreaterThan(0)
    expect(Math.max(...priced.estimated)).toBeLessThanOrEqual(pricedBudget)
    expect(Math.max(...unpriced.estimated)).toBeGreaterThan(pricedBudget)
    expect(priced.summarizer.every(request => request.maxTokens === SUMMARY_CAP)).toBe(true)
  }, 120_000)
})
