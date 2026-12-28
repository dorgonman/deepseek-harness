import { describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { AgentDirectory } from '../src/client/directory.ts'
import type { AcpAgentBinding, AcpAgentRoster } from '../src/types.ts'

/** The Session the directory belongs to. */
const sessionId = brandString<SessionId>('agent-directory')

/** The roster the Host serves. */
const roster: AcpAgentRoster = {
  agents: [
    { id: 'native', name: 'Native agent', kind: 'native' },
    { id: 'vela', name: 'Vela', kind: 'external' },
  ],
}

describe('AgentDirectory', () => {
  it('reads the roster and the agent the Session is bound to', async () => {
    const list = vi.fn(async () => ({ ok: true as const, value: roster }))
    const binding = vi.fn(async () => ({ ok: true as const, value: { sessionId, agent: 'native' } satisfies AcpAgentBinding }))
    const directory = new AgentDirectory(list, binding, vi.fn())

    const state = await directory.load()
    expect(list).toHaveBeenCalledTimes(1)
    expect(binding).toHaveBeenCalledTimes(1)
    expect(state.agents).toHaveLength(2)
    expect(state.current).toBe('native')
    expect(state.status).toBe('ready')
    expect(state.failure).toBeNull()
  })

  it('commits the chosen agent and shows it as the current one', async () => {
    const select = vi.fn(async (agentId: string) => ({ ok: true as const, value: { sessionId, agent: agentId } satisfies AcpAgentBinding }))
    const directory = new AgentDirectory(
      async () => ({ ok: true as const, value: roster }),
      async () => ({ ok: true as const, value: { sessionId, agent: 'native' } satisfies AcpAgentBinding }),
      select,
    )
    await directory.load()

    const result = await directory.choose('vela')
    expect(select).toHaveBeenCalledWith('vela')
    expect(result.ok).toBe(true)
    const state = directory.store.getSnapshot()
    expect(state.current).toBe('vela')
    expect(state.status).toBe('ready')
    expect(state.pending).toBeNull()
  })

  it('keeps the bound agent when the selection is refused', async () => {
    const directory = new AgentDirectory(
      async () => ({ ok: true as const, value: roster }),
      async () => ({ ok: true as const, value: { sessionId, agent: 'native' } satisfies AcpAgentBinding }),
      async () => ({ ok: false as const, error: new RemoteError('gateway/internal', 'This session has already started', {}) }),
    )
    await directory.load()

    const result = await directory.choose('vela')
    expect(result.ok).toBe(false)
    const state = directory.store.getSnapshot()
    expect(state.current).toBe('native')
    expect(state.status).toBe('error')
    expect(state.failure).toEqual({ code: 'gateway/internal', message: 'This session has already started' })
  })

  it('reports a failed roster read without a binding', async () => {
    const directory = new AgentDirectory(
      async () => ({ ok: false as const, error: new RemoteError('gateway/internal', 'The roster is unavailable', {}) }),
      async () => ({ ok: true as const, value: { sessionId, agent: 'native' } satisfies AcpAgentBinding }),
      vi.fn(),
    )

    const state = await directory.load()
    expect(state.agents).toEqual([])
    expect(state.current).toBeNull()
    expect(state.status).toBe('error')
    expect(state.failure?.message).toBe('The roster is unavailable')
  })
})
