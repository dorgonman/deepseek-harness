/**
 * Tests for the external ACP agent service: the roster of selectable agents,
 * the binding of one Session to one agent, and the turn owner the service
 * attaches to a bound Session.
 */

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { MemorySessionDataService, unsupportedInbox, unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { describe, expect, it, onTestFinished } from 'vitest'
import { AcpAgentService, NATIVE_AGENT_ID } from '../src/index.ts'
import type { AcpTurnOwner } from '../src/turn-owner.ts'
import { BINDING_RECORD } from '../src/types.ts'
import { startMockAcpServer } from './mock-acp-http-server.ts'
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

/**
 * Whether one agent identity carries a registered turn owner.
 * @param ctx - the context that owns the agent registry.
 * @param id - the agent identity.
 * @returns whether a turn owner is registered for that agent.
 */
function hasTurnOwner(ctx: Context, id: SessionId): boolean {
  return ctx.agents.turnOwnerOf(id) !== undefined
}

/** The mounted service and the context that owns it. */
interface Harness {
  /** The context that owns the registry and the service. */
  readonly ctx: Context
  /** The service under test. */
  readonly service: AcpAgentService
}

/**
 * Mount the agent registry and the external agent service.
 * @param config - the external agent's deployment configuration.
 * @returns the mounted service and its context.
 */
async function setup(config: Record<string, unknown> = {}): Promise<Harness> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AcpAgentService, {
    endpoint: 'http://127.0.0.1:1/acp',
    headers: {},
    id: 'vela',
    name: 'Vela',
    provider: 'vela',
    model: 'vela-model',
    permission: 'reject',
    ...config,
  })
  return { ctx, service: ctx.get('acpAgents') as AcpAgentService }
}

describe('AcpAgentService roster', () => {
  it('lists the native agent and the configured external agent', async () => {
    const { service } = await setup()

    const roster = await service.remoteExportList()

    expect(roster.agents).toEqual([
      { id: NATIVE_AGENT_ID, name: 'Native agent', kind: 'native' },
      {
        id: 'vela',
        name: 'Vela',
        kind: 'external',
        provider: 'vela',
        model: 'vela-model',
      },
    ])
  })

  it('falls back to the default identity and omits the route a deployment left unset', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const service = new AcpAgentService(ctx, { endpoint: 'http://127.0.0.1:1/acp' })

    const roster = await service.remoteExportList()

    expect(roster.agents).toEqual([
      { id: NATIVE_AGENT_ID, name: 'Native agent', kind: 'native' },
      { id: 'vela', name: 'Vela', kind: 'external' },
    ])
  })
})

describe('AcpAgentService binding', () => {
  it('reports the native agent for a Session that never bound an external agent', async () => {
    const { service } = await setup()
    const agent = await stubAgent('unbound')

    await expect(service.remoteExportBinding(agent)).resolves.toEqual({
      sessionId: agent.id,
      agent: NATIVE_AGENT_ID,
    })
  })

  it('reports the external agent a Session is bound to', async () => {
    const { service } = await setup()
    const agent = await stubAgent('bound')

    await service.remoteExportSelect(agent, 'vela')

    await expect(service.remoteExportBinding(agent)).resolves.toEqual({
      sessionId: agent.id,
      agent: 'vela',
    })
  })
})

describe('AcpAgentService select', () => {
  it('commits the binding record and attaches the external turn owner', async () => {
    const { ctx, service } = await setup()
    const agent = await stubAgent('selected')

    const binding = await service.remoteExportSelect(agent, 'vela')

    expect(binding).toEqual({ sessionId: agent.id, agent: 'vela' })
    expect((await service.remoteExportBinding(agent)).agent).toBe('vela')
    expect(agent.session.snapshotEvents().map(event => event.type)).toContain(BINDING_RECORD)
    expect(hasTurnOwner(ctx, agent.id)).toBe(true)
  })

  it('refuses an agent identity that is not in the roster', async () => {
    const { service } = await setup()
    const agent = await stubAgent('unknown')
    const before = agent.session.seq

    await expect(service.remoteExportSelect(agent, 'ghost')).rejects.toMatchObject({
      code: 'acp-agent/not-found',
      details: { agent: 'ghost', available: [NATIVE_AGENT_ID, 'vela'] },
    })
    expect(agent.session.seq).toBe(before)
    expect((await service.remoteExportBinding(agent)).agent).toBe(NATIVE_AGENT_ID)
  })

  it('refuses a Session that already started a turn', async () => {
    const { service } = await setup()
    const agent = await stubAgent('locked')
    agent.session.append('turn/start', { turn: 1 })
    const before = agent.session.seq

    await expect(service.remoteExportSelect(agent, 'vela')).rejects.toMatchObject({
      code: 'acp-agent/locked',
      details: { sessionId: agent.id, agent: 'vela' },
    })
    expect(agent.session.seq).toBe(before)
    expect((await service.remoteExportBinding(agent)).agent).toBe(NATIVE_AGENT_ID)
  })

  it('attaches the external turn owner to an agent that was bound before it appeared', async () => {
    const { ctx, service } = await setup()
    const agent = await stubAgent('bound-before')
    await service.remoteExportSelect(agent, 'vela')

    await ctx.agents.register(agent)

    expect(hasTurnOwner(ctx, agent.id)).toBe(true)
  })

  it('releases the external turn owner when the agent leaves the registry', async () => {
    const { ctx, service } = await setup()
    const agent = await stubAgent('disposed')
    const dispose = await ctx.agents.register(agent)
    await service.remoteExportSelect(agent, 'vela')
    expect(hasTurnOwner(ctx, agent.id)).toBe(true)

    await dispose()

    expect(hasTurnOwner(ctx, agent.id)).toBe(false)
  })

  it('detaches the external turn owner when the Session returns to the native agent', async () => {
    const { ctx, service } = await setup()
    const agent = await stubAgent('back-to-native')
    await service.remoteExportSelect(agent, 'vela')
    expect(hasTurnOwner(ctx, agent.id)).toBe(true)

    await service.remoteExportSelect(agent, NATIVE_AGENT_ID)

    expect(hasTurnOwner(ctx, agent.id)).toBe(false)
    expect(await service.remoteExportBinding(agent)).toEqual({
      sessionId: agent.id,
      agent: NATIVE_AGENT_ID,
    })
  })

  it('attaches the external turn owner with the defaults the deployment left unset', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AcpAgentService, {})
    const service = ctx.get('acpAgents') as AcpAgentService
    const agent = await stubAgent('defaults')

    await service.remoteExportSelect(agent, 'vela')

    expect(hasTurnOwner(ctx, agent.id)).toBe(true)
  })

  it('reports the transport close to the turn owner it attached', async () => {
    const server = await startMockAcpServer({ hang: true })
    const { ctx, service } = await setup({ endpoint: server.url })
    const agent = await stubAgent('transport-close')
    await service.remoteExportSelect(agent, 'vela')
    const turnOwner = ctx.agents.turnOwnerOf(agent.id) as AcpTurnOwner
    try {
      const running = turnOwner.runTurn({
        agent,
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
        claim: () => [],
      })
      await server.promptReceived

      server.kill()

      await expect(running).rejects.toThrow()
      const ends = agent.session.snapshotEvents().filter(event => event.type === 'turn/end')
      expect(ends).toHaveLength(1)
      expect(ends[0]?.data.reason).toEqual({ kind: 'interrupted' })
    } finally {
      await server.close()
    }
  })
})
