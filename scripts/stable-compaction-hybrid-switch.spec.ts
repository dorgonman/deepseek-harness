/** Preset-owned Hybrid compaction across a live model switch and JSONL reopen. */
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Group from '@deepseek-ai/cordis-plugin-group'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import HybridCompactionEngine from '@deepseek-ai/dsh-compaction-basic/hybrid'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionStore from '@deepseek-ai/dsh-session-store'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { expect, it } from 'vitest'
import { MockAdapter, textResponse } from '../packages/core/agent-loop/tests/mock-adapter.ts'

const LARGE_WINDOW = 4_000_000
const SMALL_WINDOW = 262_144
const MAX_OUTPUT = 1_024
const CHAT = 'hybrid-switch-chat'
const SUMMARY = 'hybrid-switch-summary'

class WindowAdapter extends MockAdapter {
  override async resolveModel(provider: string, model: string) {
    return {
      ...await super.resolveModel(provider, model),
      context: { contextWindow: model === 'source' ? LARGE_WINDOW : SMALL_WINDOW },
      defaultMaxTokens: MAX_OUTPUT,
    }
  }
}

async function send(agent: Agent, text: string): Promise<void> {
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
  await agent.whenIdle()
}

function transcript(request: GenerateOptions): string {
  return request.messages.flatMap(message => message.content)
    .flatMap(block => block.type === 'text' ? [block.text] : [])
    .join('\n')
}

function logDigest(events: readonly SessionEvent[]): string {
  return createHash('sha256').update(JSON.stringify(events)).digest('hex')
}

it('compacts a million-token preset session before its 262K route dispatch and retains the JSONL log', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-hybrid-switch-'))
  const store = join(root, 'sessions')
  const sessionId = SessionId('hybrid-million-token-switch')
  const ctx = new Context()
  const reader = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root: store, compression: 'zstd' })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Loader)
    ctx.loader.builtins.group = Group
    ctx.loader.builtins['hybrid-switch-fixture'] = HybridCompactionEngine
    await ctx.plugin(AgentPresetRegistry, { default: 'standard' })
    await ctx.plugin(AgentPreset, {
      id: 'standard',
      plugins: [{
        id: 'compaction',
        name: 'cordis:group',
        group: true,
        isolate: { compaction: true },
        config: [{
          id: 'compaction-basic',
          name: 'cordis:hybrid-switch-fixture',
          config: {
            auto: true, maxTokens: MAX_OUTPUT, retainTokens: 0, headroomTokens: 0, thresholdRatio: 0.95,
            summarizationProvider: SUMMARY, summarizationModel: 'summary',
          },
        }],
      }],
    })

    const turns = 9
    const chat = new WindowAdapter(Array.from({ length: turns + 1 }, () => textResponse('Chat response.')))
    const summary = new WindowAdapter(Array.from({ length: turns }, (_, i) => textResponse(`Summary chunk ${i}.`)))
    ctx.llm.registerAdapter([CHAT], chat)
    ctx.llm.registerAdapter([SUMMARY], summary)
    const owned = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: CHAT, model: 'source', maxTokens: MAX_OUTPUT },
      meta: { cwd: root, agentPreset: 'standard' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'standard') },
    })
    let committedDigest: string
    try {
      const { agent } = owned
      expect(ctx.agentPresets.serviceFor(agent, 'compaction')).toBeInstanceOf(HybridCompactionEngine)
      const cjk = '压缩上下文必须保留原始事件、精确标识符与工具事务。'.repeat(120)
      const metadata = JSON.stringify({ ticket: 'DSH-TSK-0014', task: 'hybrid model switch' })
      const filler = 'x'.repeat(480_000)
      for (let turn = 0; turn < turns; turn++) await send(agent, `TURN_${turn}\n${filler}\n${cjk}\n${metadata}`)
      expect(ctx.tokenMeter.measure(agent.session).totalTokens).toBeGreaterThan(1_000_000)
      const original = agent.session.snapshotEvents()
      expect(summary.requests).toHaveLength(0)

      agent.model.select({ provider: CHAT, model: 'destination' })
      await send(agent, 'Continue on the reduced context route.')

      expect(summary.requests.length).toBeGreaterThanOrEqual(4)
      const requestPrice = (request: GenerateOptions) =>
        request.messages.reduce((sum, message) => sum + ctx.tokenMeter.estimateMessage(message), 0)
        + ctx.tokenMeter.estimateTools(request.tools) + (request.maxTokens ?? 0)
      for (const request of summary.requests) {
        expect(request.maxTokens).toBe(MAX_OUTPUT)
        expect(requestPrice(request)).toBeLessThanOrEqual(SMALL_WINDOW)
      }
      const transcripts = summary.requests.map(request =>
        transcript({ ...request, messages: request.messages.slice(0, -1) }),
      )
      expect(transcripts.some(text => text.includes('压缩上下文') && text.includes(metadata))).toBe(true)
      expect(transcripts.every(text => !text.includes('<compacted-summary>'))).toBe(true)
      for (let turn = 0; turn < turns; turn++) {
        expect(transcripts.some(text => text.includes(`TURN_${turn}\n`))).toBe(true)
      }
      const destination = chat.requests.at(-1)
      expect(destination?.model).toBe('destination')
      if (destination === undefined) throw new Error('Destination dispatch missing')
      expect(requestPrice(destination)).toBeLessThanOrEqual(SMALL_WINDOW)
      expect(transcript(destination)).toContain('<compacted-summary>')
      const committed = agent.session.snapshotEvents()
      expect(committed.filter(event => event.type === 'user/message' && isCompactCheckpointSource(event.data.source)))
        .toHaveLength(1)
      expect(logDigest(committed.slice(0, original.length))).toBe(logDigest(original))
      await ctx.sessions.flush(agent.session)
      committedDigest = logDigest(committed)
    } finally {
      await owned.dispose()
    }

    await ctx.fiber.dispose()
    await reader.plugin(SessionStore)
    await reader.plugin(JsonlSessionPersistence, { root: store, compression: 'zstd' })
    const reopened = await reader.sessionPersistence.open(sessionId, 'read')
    try {
      expect(logDigest((await reopened.read()).events)).toBe(committedDigest)
    } finally {
      await reopened.close()
    }
  } finally {
    await reader.fiber.dispose()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 120_000)
