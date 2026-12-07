/**
 * Tests for the connection's own transport-close reporting.
 *
 * The ACP SDK's connection promise never rejects, so the failure branch of
 * the close report is only reachable through a connection whose close promise
 * fails. The SDK client app is replaced here to supply one.
 */

import type { AppOptions, ClientConnection, ClientContext } from '@agentclientprotocol/sdk'
import { describe, expect, it, vi } from 'vitest'
import { AcpAgentClient } from '../src/acp-client.ts'

/** The close promise the mocked SDK client app hands to the connection. */
const fake = vi.hoisted(() => ({ closed: undefined as Promise<void> | undefined }))

vi.mock('@agentclientprotocol/sdk', async (importOriginal) => {
  const original = await importOriginal<typeof import('@agentclientprotocol/sdk')>()
  const makeConnection = (closed: Promise<void> | undefined): ClientConnection => {
    const agent: ClientContext = Object.create(original.ClientContext.prototype)
    Object.assign(agent, { request: async () => ({}), notify: async () => {} })
    return {
      agent,
      closed: closed as Promise<void>,
      signal: new AbortController().signal,
      close: () => {},
    }
  }
  const createApp = (options?: AppOptions) => {
    const app = original.client(options)
    app.connect = (() => makeConnection(fake.closed)) as typeof app.connect
    return app
  }
  return { ...original, client: createApp }
})

describe('AcpAgentClient transport close', () => {
  it('reports the failure that closed the transport', async () => {
    fake.closed = Promise.reject(new Error('the transport failed'))
    const closed: string[] = []

    AcpAgentClient.connect(
      { endpoint: 'http://127.0.0.1:1/acp', headers: {}, permission: 'reject' },
      { onUpdate: () => {}, onClosed: (detail) => { closed.push(detail ?? 'closed') } },
    )

    await vi.waitFor(() => { expect(closed).toHaveLength(1) })
    expect(closed[0]).toBe('Error: the transport failed')
  })
})
