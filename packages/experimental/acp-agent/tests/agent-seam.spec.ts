/**
 * Tests for the core turn-owner seam the external ACP agent integration
 * attaches to: `ctx.agents.setTurnOwner()` publishes the owner that runs one
 * agent's turns, and the registry releases it with the agent.
 */

import { Context } from '@deepseek-ai/cordis'
import type { AgentTurnOwner } from '@deepseek-ai/dsh-agent'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { MemorySessionDataService, registerTestAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { describe, expect, it, onTestFinished } from 'vitest'
import { stubAgent } from './session.ts'

/** Build one owner that runs a turn without doing anything. */
function stubTurnOwner(): AgentTurnOwner {
  return { runTurn: async () => false }
}

/** Mount the agent registry with its projection owner. */
async function setup(): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  return ctx
}

describe('AgentRegistry turn owners', () => {
  it('publishes the registered turn owner', async () => {
    const ctx = await setup()
    const agent = await stubAgent(ctx, 'owned')
    const owner = stubTurnOwner()

    ctx.agents.setTurnOwner(agent.id, owner)

    expect(ctx.agents.turnOwnerOf(agent.id)).toBe(owner)
  })

  it('leaves the native model loop in charge until an owner is registered', async () => {
    const ctx = await setup()
    const agent = await stubAgent(ctx, 'native')

    expect(ctx.agents.turnOwnerOf(agent.id)).toBeUndefined()
  })

  it('restores the native owner when the registration is disposed', async () => {
    const ctx = await setup()
    const agent = await stubAgent(ctx, 'disposed')
    const owner = stubTurnOwner()

    const dispose = ctx.agents.setTurnOwner(agent.id, owner)
    dispose()

    expect(ctx.agents.turnOwnerOf(agent.id)).toBeUndefined()
  })

  it('keeps the later owner when an earlier registration is disposed', async () => {
    const ctx = await setup()
    const agent = await stubAgent(ctx, 'replaced')
    const first = stubTurnOwner()
    const second = stubTurnOwner()

    const disposeFirst = ctx.agents.setTurnOwner(agent.id, first)
    ctx.agents.setTurnOwner(agent.id, second)
    disposeFirst()

    expect(ctx.agents.turnOwnerOf(agent.id)).toBe(second)
  })

  it('drops the owner when the agent leaves the registry', async () => {
    const ctx = await setup()
    const agent = await stubAgent(ctx, 'left')
    const dispose = await registerTestAgent(ctx, agent)
    ctx.agents.setTurnOwner(agent.id, stubTurnOwner())

    await dispose()

    expect(ctx.agents.turnOwnerOf(agent.id)).toBeUndefined()
  })
})
