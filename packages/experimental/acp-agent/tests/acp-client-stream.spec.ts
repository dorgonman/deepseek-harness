/**
 * Tests for the client-side ACP connection's own buffering rules, driven over
 * an in-memory ACP stream so the exact order of the agent's updates is known.
 *
 * The Streamable HTTP transport delivers one session's updates on that
 * session's own stream, so the real transport never interleaves an update
 * before the session identity is known. The in-memory stream does, which is
 * what the connection's buffering contract describes.
 */

import type { AnyMessage, SessionUpdate, Stream } from '@agentclientprotocol/sdk'
import { describe, expect, it, vi } from 'vitest'
import { AcpAgentClient, type AcpClientUpdate } from '../src/acp-client.ts'

/** The stream the mocked HTTP transport hands to the client. */
const transport = vi.hoisted(() => ({ stream: undefined as Stream | undefined }))

vi.mock('@agentclientprotocol/sdk/experimental/http-client', () => ({
  createHttpStream: () => transport.stream,
}))

/** One scripted ACP peer that answers the client's requests in order. */
interface FakePeer {
  /** The stream the client connects to. */
  readonly stream: Stream
  /** The methods the client requested, in order. */
  readonly requests: string[]
  /** Push one session update to the client. */
  update(sessionId: string, update: SessionUpdate): void
  /** End the transport. */
  close(): void
}

/**
 * Build one scripted ACP peer.
 * @param results - the result each agent method answers with.
 * @returns the peer and its stream.
 */
function createPeer(results: Readonly<Record<string, unknown>>): FakePeer {
  const requests: string[] = []
  let controller!: ReadableStreamDefaultController<AnyMessage>
  const readable = new ReadableStream<AnyMessage>({
    start(streamController) { controller = streamController },
  })
  const writable = new WritableStream<AnyMessage>({
    write(message) {
      if (!('method' in message) || !('id' in message)) return
      requests.push(message.method)
      const result = results[message.method]
      if (result === undefined) return
      controller.enqueue({ jsonrpc: '2.0', id: message.id, result })
    },
  })
  return {
    stream: { readable, writable },
    requests,
    update(sessionId: string, update: SessionUpdate): void {
      controller.enqueue({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
    },
    close(): void { controller.close() },
  }
}

/**
 * Connect one client to the scripted peer.
 * @param peer - the scripted peer.
 * @returns the connected client, the updates it reported, and its close reports.
 */
function connect(peer: FakePeer): {
  client: AcpAgentClient
  updates: AcpClientUpdate[]
  closed: string[]
} {
  transport.stream = peer.stream
  const updates: AcpClientUpdate[] = []
  const closed: string[] = []
  const client = AcpAgentClient.connect(
    { endpoint: 'http://127.0.0.1:1/acp', headers: {}, permission: 'reject' },
    {
      onUpdate: (update) => { updates.push(update) },
      onClosed: (detail) => { closed.push(detail ?? 'closed') },
    },
  )
  return { client, updates, closed }
}

/** One streamed assistant text update. */
function chunk(text: string): SessionUpdate {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
}

describe('AcpAgentClient update buffering', () => {
  it('delivers the updates that arrived before the session identity was known', async () => {
    const peer = createPeer({ 'session/new': { sessionId: 'external-1' } })
    const { client, updates } = connect(peer)

    peer.update('external-1', chunk('early'))
    await client.newSession('/workspace')

    expect(updates).toEqual([{ sessionId: 'external-1', update: chunk('early') }])
  })

  it('drops a buffered update that belongs to another session', async () => {
    const peer = createPeer({ 'session/new': { sessionId: 'external-1' } })
    const { client, updates } = connect(peer)

    peer.update('other-session', chunk('foreign'))
    await client.newSession('/workspace')

    expect(updates).toEqual([])
  })

  it('ignores an update that belongs to another session once the identity is known', async () => {
    const peer = createPeer({ 'session/new': { sessionId: 'external-1' } })
    const { client, updates } = connect(peer)
    await client.newSession('/workspace')

    peer.update('other-session', chunk('foreign'))
    peer.update('external-1', chunk('mine'))
    await vi.waitFor(() => { expect(updates).toHaveLength(1) })

    expect(updates).toEqual([{ sessionId: 'external-1', update: chunk('mine') }])
  })

  it('reports that the transport ended', async () => {
    const peer = createPeer({})
    const { closed } = connect(peer)

    peer.close()

    await vi.waitFor(() => { expect(closed).toHaveLength(1) })
    expect(closed[0]).toBe('closed')
  })
})
