// @vitest-environment jsdom
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { AgentDirectoryResolver } from '../src/client/service.ts'
import type { AcpAgentBinding, AcpAgentRoster } from '../src/types.ts'

/** The roster the Host serves. */
const roster: AcpAgentRoster = {
  agents: [
    { id: 'native', name: 'Native agent', kind: 'native' },
    { id: 'vela', name: 'Vela', kind: 'external' },
  ],
}

describe('AgentDirectoryResolver', () => {
  it('calls the Host Remote with the Session id and the chosen agent id', async () => {
    const runtime = await SlotTestRuntime.create()
    onTestFinished(() => runtime.dispose())
    const sessionId = brandString<SessionId>('agent-resolver')
    await runtime.sessions.add({ id: sessionId })
    await runtime.sessions.retainFor(runtime.ctx, sessionId).ready

    const list = vi.fn(async () => ({ ok: true as const, value: roster }))
    const binding = vi.fn(async (id: SessionId) => ({ ok: true as const, value: { sessionId: id, agent: 'native' } satisfies AcpAgentBinding }))
    const select = vi.fn(async (id: SessionId, agentId: string) => ({
      ok: true as const,
      value: { sessionId: id, agent: agentId } satisfies AcpAgentBinding,
    }))
    runtime.remote.provideNamespaces({ acpAgents: { list, binding, select } })

    await runtime.ctx.plugin(AgentDirectoryResolver)
    const resolver = runtime.ctx.get('agentDirectories') as AgentDirectoryResolver
    const directory = resolver.directoryFor(sessionId)

    await directory.load()
    expect(list).toHaveBeenCalledTimes(1)
    expect(binding).toHaveBeenCalledWith(sessionId)
    expect(directory.store.getSnapshot().current).toBe('native')

    await directory.choose('vela')
    expect(select).toHaveBeenCalledWith(sessionId, 'vela')
    expect(directory.store.getSnapshot().current).toBe('vela')
  })

  it('reports an unavailable namespace instead of an empty roster', async () => {
    const runtime = await SlotTestRuntime.create()
    onTestFinished(() => runtime.dispose())
    const sessionId = brandString<SessionId>('agent-resolver-missing')
    await runtime.sessions.add({ id: sessionId })
    await runtime.sessions.retainFor(runtime.ctx, sessionId).ready

    await runtime.ctx.plugin(AgentDirectoryResolver)
    const resolver = runtime.ctx.get('agentDirectories') as AgentDirectoryResolver
    const directory = resolver.directoryFor(sessionId)

    const state = await directory.load()
    expect(state.status).toBe('error')
    expect(state.failure?.code).toBe('client-ui-agent-selection/unavailable')
  })
})
