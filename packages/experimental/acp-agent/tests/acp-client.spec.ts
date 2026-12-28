/**
 * Tests for the client-side ACP connection against a local mock agent that
 * speaks ACP over Streamable HTTP.
 */

import { describe, expect, it } from 'vitest'
import { AcpAgentClient, type AcpClientUpdate } from '../src/acp-client.ts'
import { startMockAcpServer, type MockAcpServer } from './mock-acp-http-server.ts'

/** One connected client and the updates it reported. */
interface ConnectedClient {
  /** The connected client. */
  readonly client: AcpAgentClient
  /** The updates the client reported. */
  readonly updates: AcpClientUpdate[]
  /** The transport-close reports the client made. */
  readonly closed: string[]
}

/**
 * Connect one client to the mock endpoint and negotiate the protocol.
 * @param server - the mock endpoint.
 * @returns the connected client and its reports.
 */
async function connect(server: MockAcpServer): Promise<ConnectedClient> {
  const updates: AcpClientUpdate[] = []
  const closed: string[] = []
  const client = AcpAgentClient.connect(
    { endpoint: server.url, headers: {}, permission: 'reject' },
    {
      onUpdate: (update) => { updates.push(update) },
      onClosed: (detail) => { closed.push(detail ?? 'closed') },
    },
  )
  await client.initialize()
  return { client, updates, closed }
}

describe('AcpAgentClient over Streamable HTTP', () => {
  it('negotiates the protocol version and creates the external session', async () => {
    const server = await startMockAcpServer()
    const { client } = await connect(server)
    try {
      await expect(client.newSession(process.cwd())).resolves.toBe('mock-external-session')
      expect(server.requests.map(request => request.method)).toEqual(['session/new'])
    } finally {
      client.close()
      await server.close()
    }
  })

  it('reports the terminal reason the external agent answered with', async () => {
    const server = await startMockAcpServer({ text: 'external answer', stopReason: 'max_tokens' })
    const { client, updates } = await connect(server)
    try {
      const sessionId = await client.newSession(process.cwd())

      await expect(client.prompt(sessionId, [{ type: 'text', text: 'hello' }])).resolves.toBe('max_tokens')
      expect(updates).toEqual([{
        sessionId: 'mock-external-session',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'external answer' } },
      }])
    } finally {
      client.close()
      await server.close()
    }
  })

  it('loads an external session it recovered instead of creating a new one', async () => {
    const server = await startMockAcpServer()
    const { client } = await connect(server)
    try {
      await client.loadSession('recovered-session', process.cwd())

      expect(server.requests.map(request => request.method)).toEqual(['session/load'])
    } finally {
      client.close()
      await server.close()
    }
  })

  it('cancels the running turn of the external session', async () => {
    const server = await startMockAcpServer({ hang: true })
    const { client } = await connect(server)
    try {
      const sessionId = await client.newSession(process.cwd())
      const prompt = client.prompt(sessionId, [{ type: 'text', text: 'hello' }])

      await client.cancel(sessionId)

      await expect(prompt).resolves.toBe('cancelled')
      expect(server.requests.map(request => request.method)).toContain('session/cancel')
    } finally {
      client.close()
      await server.close()
    }
  })

  it('answers a permission request with cancelled under the reject policy', async () => {
    const server = await startMockAcpServer({
      permissionOptions: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
    })
    const { client } = await connect(server)
    try {
      const sessionId = await client.newSession(process.cwd())

      await expect(client.prompt(sessionId, [{ type: 'text', text: 'hello' }])).resolves.toBe('cancelled')
    } finally {
      client.close()
      await server.close()
    }
  })

  it('answers a permission request with the allow option under the allow policy', async () => {
    const server = await startMockAcpServer({
      permissionOptions: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
    })
    const updates: AcpClientUpdate[] = []
    const client = AcpAgentClient.connect(
      { endpoint: server.url, headers: {}, permission: 'allow' },
      { onUpdate: (update) => { updates.push(update) }, onClosed: () => {} },
    )
    await client.initialize()
    try {
      const sessionId = await client.newSession(process.cwd())

      await expect(client.prompt(sessionId, [{ type: 'text', text: 'hello' }])).resolves.toBe('end_turn')
      expect(updates).toHaveLength(1)
    } finally {
      client.close()
      await server.close()
    }
  })

  it('rejects a permission request for a different session even when allow is configured', async () => {
    const previousSessionId = 'another-session'
    const server = await startMockAcpServer({
      permissionSessionId: previousSessionId,
      permissionOptions: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
    })
    const client = AcpAgentClient.connect(
      { endpoint: server.url, headers: {}, permission: 'allow' },
      { onUpdate: () => {}, onClosed: () => {} },
    )
    try {
      await client.initialize()
      // Streamable HTTP delivers permission requests on the named session's SSE stream.
      // Keep that stream open while the client adopts the new session.
      await client.loadSession(previousSessionId, '/workspace')
      const sessionId = await client.newSession('/workspace')
      expect(sessionId).not.toBe(previousSessionId)
      await expect(client.prompt(sessionId, [{ type: 'text', text: 'hello' }])).resolves.toBe('cancelled')
    } finally {
      client.close()
      await server.close()
    }
  })

  it('answers a permission request with cancelled when the agent offers no allow option', async () => {
    const server = await startMockAcpServer({
      permissionOptions: [{ optionId: 'no', name: 'Reject', kind: 'reject_once' }],
    })
    const client = AcpAgentClient.connect(
      { endpoint: server.url, headers: {}, permission: 'allow' },
      { onUpdate: () => {}, onClosed: () => {} },
    )
    await client.initialize()
    try {
      const sessionId = await client.newSession(process.cwd())

      await expect(client.prompt(sessionId, [{ type: 'text', text: 'hello' }])).resolves.toBe('cancelled')
    } finally {
      client.close()
      await server.close()
    }
  })

  it('reports that the transport ended before the external agent answered', async () => {
    const server = await startMockAcpServer({ hang: true })
    const { client, closed } = await connect(server)
    try {
      const sessionId = await client.newSession(process.cwd())
      void client.prompt(sessionId, [{ type: 'text', text: 'hello' }]).catch(() => {})

      server.kill()

      await expect.poll(() => closed.length, { timeout: 5000 }).toBeGreaterThan(0)
    } finally {
      client.close()
      await server.close()
    }
  })

  it('closes the transport it opened', async () => {
    const server = await startMockAcpServer()
    const { client } = await connect(server)
    try {
      const sessionId = await client.newSession(process.cwd())

      client.close()

      await expect(client.prompt(sessionId, [{ type: 'text', text: 'hello' }])).rejects.toThrow()
    } finally {
      await server.close()
    }
  })
})
