/**
 * Tests for the external session owner: the connection to one external ACP
 * agent and the opaque external session identity that agent owns.
 */

import type { Session } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { describe, expect, it, vi } from 'vitest'
import { AcpSessionOwner } from '../src/session-owner.ts'
import { EXTERNAL_SESSION_RECORD } from '../src/records.ts'
import { startMockAcpServer, type MockAcpServer } from './mock-acp-http-server.ts'
import { makeSession, recordedSession } from './session.ts'

/**
 * Build one owner over the mock endpoint.
 * @param server - the mock endpoint.
 * @param session - the session the owner records its reference in.
 * @param externalSessionId - identity recovered by the host projection.
 * @returns the owner and the transport-close reports it made.
 */
function makeOwner(server: MockAcpServer, session: Session, externalSessionId?: string): {
  owner: AcpSessionOwner
  closed: string[]
} {
  const closed: string[] = []
  const owner = new AcpSessionOwner({
    endpoint: server.url,
    headers: {},
    permission: 'reject',
    session,
    externalSessionId,
    cwd: '/workspace',
    onClosed: (detail) => { closed.push(detail ?? 'closed') },
  })
  return { owner, closed }
}

describe('AcpSessionOwner', () => {
  it('records the external session reference it created', async () => {
    const server = await startMockAcpServer()
    const session = await makeSession('created')
    const { owner } = makeOwner(server, session)
    try {
      expect(owner.sessionId).toBeUndefined()

      await expect(owner.ensureSession()).resolves.toBe('mock-external-session')

      expect(owner.sessionId).toBe('mock-external-session')
      expect(server.requests.map(request => request.method)).toEqual(['session/new'])
      const records = session.snapshotEvents().flatMap((event) => {
        const record = pluginRecordOf(event)
        return record?.type === EXTERNAL_SESSION_RECORD ? [record] : []
      })
      expect(records).toHaveLength(1)
      expect(records[0]?.data).toEqual({ sessionId: 'mock-external-session' })
    } finally {
      owner.close()
      await server.close()
    }
  })

  it('recovers the external session it recorded instead of creating a new one', async () => {
    const server = await startMockAcpServer()
    const { session, read } = await recordedSession('recovered')
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, { sessionId: 'recorded-session' })
    const { owner } = makeOwner(server, session, read().externalSessionId ?? undefined)
    try {
      await expect(owner.ensureSession()).resolves.toBe('recorded-session')

      expect(server.requests.map(request => request.method)).toEqual(['session/load'])
      expect(server.requests[0]?.params).toMatchObject({ sessionId: 'recorded-session', cwd: '/workspace' })
    } finally {
      owner.close()
      await server.close()
    }
  })

  it('records the external session reference once and reuses it on the next turn', async () => {
    const server = await startMockAcpServer()
    const { session, read } = await recordedSession('reused')
    const first = makeOwner(server, session)
    try {
      await first.owner.ensureSession()

      const second = makeOwner(server, session, read().externalSessionId ?? undefined)
      try {
        await expect(second.owner.ensureSession()).resolves.toBe('mock-external-session')
      } finally {
        second.owner.close()
      }

      const records = session.snapshotEvents().flatMap((event) => {
        const record = pluginRecordOf(event)
        return record?.type === EXTERNAL_SESSION_RECORD ? [record] : []
      })
      expect(records).toHaveLength(1)
      expect(server.requests.map(request => request.method)).toEqual(['session/new', 'session/load'])
    } finally {
      first.owner.close()
      await server.close()
    }
  })

  it('opens the connection once for the turns that follow', async () => {
    const server = await startMockAcpServer()
    const session = await makeSession('one-connection')
    const { owner } = makeOwner(server, session)
    try {
      await owner.ensureSession()
      await owner.ensureSession()

      expect(server.requests.map(request => request.method)).toEqual(['session/new'])
    } finally {
      owner.close()
      await server.close()
    }
  })

  it('reports the updates the external agent streams during a prompt', async () => {
    const server = await startMockAcpServer({ text: 'streamed answer' })
    const session = await makeSession('prompt')
    const { owner } = makeOwner(server, session)
    try {
      const updates: string[] = []

      await expect(owner.prompt((update) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          updates.push(update.content.text)
        }
      }, [{ type: 'text', text: 'hello' }])).resolves.toBe('end_turn')

      expect(updates).toEqual(['streamed answer'])
    } finally {
      owner.close()
      await server.close()
    }
  })

  it('cancels the running turn of the external session', async () => {
    const server = await startMockAcpServer({ hang: true })
    const session = await makeSession('cancel')
    const { owner } = makeOwner(server, session)
    try {
      await owner.ensureSession()

      await owner.cancel()

      expect(server.requests.map(request => request.method)).toContain('session/cancel')
    } finally {
      owner.close()
      await server.close()
    }
  })

  it('cancels nothing before the connection opened', async () => {
    const server = await startMockAcpServer()
    const session = await makeSession('cancel-early')
    const { owner } = makeOwner(server, session)
    try {
      await owner.cancel()

      expect(server.requests).toHaveLength(0)
    } finally {
      owner.close()
      await server.close()
    }
  })

  it('refuses to prompt on a connection that is not open', async () => {
    const server = await startMockAcpServer()
    const session = await makeSession('closed')
    const { owner } = makeOwner(server, session)
    const ensure = vi.spyOn(AcpSessionOwner.prototype, 'ensureSession').mockResolvedValue('external-1')
    try {
      await expect(owner.prompt(() => {}, [{ type: 'text', text: 'hello' }]))
        .rejects.toThrow('the external agent connection is closed')
    } finally {
      ensure.mockRestore()
      owner.close()
      await server.close()
    }
  })

  it('closes the transport it opened', async () => {
    const server = await startMockAcpServer()
    const session = await makeSession('closed-transport')
    const { owner } = makeOwner(server, session)
    try {
      await owner.ensureSession()

      owner.close()

      await expect(owner.ensureSession()).resolves.toBe('mock-external-session')
      expect(server.requests.map(request => request.method)).toEqual(['session/new', 'session/load'])
    } finally {
      owner.close()
      await server.close()
    }
  })

  it('reports the failure when the connection cannot be opened', async () => {
    const session = await makeSession('unreachable')
    const owner = new AcpSessionOwner({
      // Nothing listens on this port, so the connection cannot be opened.
      endpoint: 'http://127.0.0.1:1/acp',
      headers: {},
      permission: 'reject',
      session,
      externalSessionId: undefined,
      cwd: '/workspace',
      onClosed: () => {},
    })
    try {
      await expect(owner.ensureSession()).rejects.toThrow()

      // The failed attempt released the cached connection, so the next turn
      // opens one again instead of reusing the rejected promise.
      await expect(owner.ensureSession()).rejects.toThrow()
      expect(owner.sessionId).toBeUndefined()
    } finally {
      owner.close()
    }
  })

  it('reports that the transport ended before the external agent answered', async () => {
    const server = await startMockAcpServer({ hang: true })
    const session = await makeSession('transport-ended')
    const { owner, closed } = makeOwner(server, session)
    try {
      await owner.ensureSession()
      void owner.prompt(() => {}, [{ type: 'text', text: 'hello' }]).catch(() => {})

      server.kill()

      await vi.waitFor(() => { expect(closed.length).toBeGreaterThan(0) })
      expect(owner.sessionId).toBe('mock-external-session')
    } finally {
      owner.close()
      await server.close()
    }
  })
})
