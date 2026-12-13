/**
 * Tests for the core turn-owner seam the external ACP agent integration
 * attaches to: `ctx.agents.setTurnOwner()` publishes the owner that runs one
 * agent's turns, and the registry releases it with the agent.
 */

import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentTurnOwner } from '@deepseek-ai/dsh-agent'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { MemorySessionDataService, unsupportedInbox, unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { describe, expect, it, onTestFinished } from 'vitest'
import { makeSession } from './session.ts'

/** Build one structural Agent over a detached Session. */
async function stubAgent(id: string): Promise<Agent> {
  const sessionId = brandString<SessionId>(id)
  return {
    id: sessionId,
    session: await makeSession(id),
    options: {},
    model: unsupportedModel(),
    inbox: unsupportedInbox(),
    status: 'idle',
    ctx: new Context(),
    send: () => {},
    followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {},
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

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
  it('publishes the owner that runs an agent turns', async () => {
    const ctx = await setup()
    const agent = await stubAgent('owned')
    const owner = stubTurnOwner()

    ctx.agents.setTurnOwner(agent.id, owner)

    expect(ctx.agents.turnOwnerOf(agent.id)).toBe(owner)
  })

  it('leaves the native model loop in charge until an owner is registered', async () => {
    const ctx = await setup()
    const agent = await stubAgent('native')

    expect(ctx.agents.turnOwnerOf(agent.id)).toBeUndefined()
  })

  it('restores the native owner when the registration is disposed', async () => {
    const ctx = await setup()
    const agent = await stubAgent('disposed')
    const owner = stubTurnOwner()

    const dispose = ctx.agents.setTurnOwner(agent.id, owner)
    dispose()

    expect(ctx.agents.turnOwnerOf(agent.id)).toBeUndefined()
  })

  it('keeps the later owner when an earlier registration is disposed', async () => {
    const ctx = await setup()
    const agent = await stubAgent('replaced')
    const first = stubTurnOwner()
    const second = stubTurnOwner()

    const disposeFirst = ctx.agents.setTurnOwner(agent.id, first)
    ctx.agents.setTurnOwner(agent.id, second)
    disposeFirst()

    expect(ctx.agents.turnOwnerOf(agent.id)).toBe(second)
  })

  it('drops the owner when the agent leaves the registry', async () => {
    const ctx = await setup()
    const agent = await stubAgent('left')
    const dispose = await ctx.agents.register(agent)
    ctx.agents.setTurnOwner(agent.id, stubTurnOwner())

    await dispose()

    expect(ctx.agents.turnOwnerOf(agent.id)).toBeUndefined()
  })
})
