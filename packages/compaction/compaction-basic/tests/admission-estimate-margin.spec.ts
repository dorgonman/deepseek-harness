/**
 * Near-window admission margin: the dispatch gate prices a heuristic estimate, not
 * a provider token count. Covers the boundary case that let a real 1,050,298-token
 * request be dispatched against a 1,048,576-token window (provider-counted 794,298
 * message tokens plus a 256,000 completion reservation).
 *
 * The measured provider/estimate ratio for real content is content-dependent
 * (English prose 0.63x, CJK 2.84x, minified JSON 1.30x, source code 1.48x), so the
 * estimate is neither an upper bound nor a lower bound of the provider count.
 */
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import BasicCompaction from '@deepseek-ai/dsh-compaction-basic'
import { describe, expect, it, vi } from 'vitest'

const CONTEXT_WINDOW = 1_048_576
const COMPLETION_RESERVE = 256_000
const ADMISSION_CEILING = CONTEXT_WINDOW - COMPLETION_RESERVE

/**
 * Provider-counted message tokens of the real 27BV2 request that was dispatched
 * with this exact ceiling (session event, request_id 82f85da8-...). It is larger
 * than the ceiling, i.e. the provider rejected a request the gate admitted.
 */
const RECORDED_PROVIDER_MESSAGE_TOKENS = 794_298

class WindowedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: CONTEXT_WINDOW },
      defaultMaxTokens: COMPLETION_RESERVE,
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'TASK COMPLETE' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

interface TurnRun {
  adapter: WindowedAdapter
  events: readonly { type: string; data?: unknown }[]
  root: string
  disposal: () => Promise<void>
}

async function runTurn(estimate: number): Promise<TurnRun> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-admission-margin-')))
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, {
    workingDirectory: false,
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
  })
  await ctx.plugin(TokenMeter)
  const adapter = new WindowedAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  await ctx.plugin(BasicCompaction, {
    auto: true,
    thresholdRatio: 0.5,
    headroomTokens: 0,
    retainTokens: 20,
    maxTokens: 32,
    compactionRetries: 0,
    summarizationProvider: 'mock',
    summarizationModel: 'mock-summary',
  })
  vi.spyOn(ctx.tokenMeter, 'estimateRequest').mockReturnValue(estimate)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId(`admission-margin-${estimate}`), { provider: 'mock', model: 'mock' }, { cwd: root })
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Do the task once, then finish.' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()
  const events = agent.session.snapshotEvents()
  return {
    adapter,
    events,
    root,
    disposal: async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) },
  }
}

function admissionReceipts(events: readonly { type: string; data?: unknown }[]) {
  return events.filter(event => event.type === 'request/admission') as {
    type: string
    data: { inputTokens?: number; completionMaxTokens?: number }
  }[]
}

describe('envelope admission margin', () => {
  it('admits exactly at the estimate ceiling and records the estimate as the receipt', async () => {
    const run = await runTurn(ADMISSION_CEILING)
    try {
      expect(run.adapter.requests).toHaveLength(1)
      expect(run.adapter.requests[0]?.maxTokens).toBe(COMPLETION_RESERVE)
      const receipts = admissionReceipts(run.events)
      expect(receipts.length).toBeGreaterThan(0)
      expect(receipts[0]?.data.inputTokens).toBe(ADMISSION_CEILING)
      expect(receipts[0]?.data.completionMaxTokens).toBe(COMPLETION_RESERVE)
      const ended = run.events.findLast(event => event.type === 'turn/end')?.data as {
        reason: { kind: string }
      } | undefined
      expect(ended?.reason.kind).toBe('completed')
    } finally {
      await run.disposal()
    }
  })

  it('refuses one estimated token over the ceiling before dispatch', async () => {
    const run = await runTurn(ADMISSION_CEILING + 1)
    try {
      expect(run.adapter.requests).toHaveLength(0)
      const receipt = run.events.findLast(event => event.type === 'turn/end')?.data as {
        reason: { kind: string; error?: { code: string } }
      } | undefined
      expect(receipt?.reason).toMatchObject({ kind: 'error', error: { code: 'CONTEXT_ADMISSION_REFUSED' } })
    } finally {
      await run.disposal()
    }
  })

  it('never consults the provider count, so a 794,298-token surface is admitted at the ceiling', async () => {
    // The gate sees only the estimate. With the estimate pinned at the ceiling it
    // admits even though the provider counted this content class above the window;
    // the same surface is refused once the estimate crosses the ceiling. That is the
    // near-window underestimation this case pins: admission margin is estimate
    // margin, not tokenizer margin.
    expect(RECORDED_PROVIDER_MESSAGE_TOKENS).toBeGreaterThan(ADMISSION_CEILING)
    const admitted = await runTurn(ADMISSION_CEILING)
    try {
      expect(admitted.adapter.requests).toHaveLength(1)
      expect(admissionReceipts(admitted.events)[0]?.data.inputTokens).toBe(ADMISSION_CEILING)
    } finally {
      await admitted.disposal()
    }
    const refused = await runTurn(ADMISSION_CEILING + 1)
    try {
      expect(refused.adapter.requests).toHaveLength(0)
    } finally {
      await refused.disposal()
    }
  })
})
