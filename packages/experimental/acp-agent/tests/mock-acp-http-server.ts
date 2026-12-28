/**
 * A local mock ACP agent served over Streamable HTTP.
 *
 * `@deepseek-ai/dsh-acp-agent` drives an external agent over ACP's
 * Streamable HTTP transport, so the client-level tests need an endpoint that
 * speaks it. This fixture runs the SDK's own `AcpServer` over a loopback HTTP
 * listener and scripts the agent side: the text it streams, the tool call it
 * reports, whether it waits for a cancel, and the session updates it pushes
 * before the client knows the session identity.
 *
 * It is not a test spec: the specs start it through {@link startMockAcpServer}.
 *
 * @module @deepseek-ai/dsh-acp-agent/tests/mock-acp-http-server
 */

import { createServer } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import {
  agent as createAcpAgentApp,
  methods,
  PROTOCOL_VERSION,
  type PermissionOption,
  type PromptResponse,
  type SessionUpdate,
  type StopReason,
} from '@agentclientprotocol/sdk'
import { createNodeHttpHandler } from '@agentclientprotocol/sdk/experimental/node'
import { AcpServer } from '@agentclientprotocol/sdk/experimental/server'

/** One session update the mock agent pushes to the client. */
export interface MockAcpUpdate {
  /** The external session the update belongs to. */
  readonly sessionId: string
  /** The update text the agent streams. */
  readonly text: string
}

/** The scripted behaviour of one mock agent. */
export interface MockAcpOptions {
  /** The external session identity the agent creates. */
  readonly sessionId?: string
  /** The assistant text the agent streams during a prompt. */
  readonly text?: string
  /** The terminal reason the agent reports for a prompt. */
  readonly stopReason?: StopReason
  /** The tool call the agent reports before its text. */
  readonly toolCall?: {
    /** The opaque tool call identity the agent owns. */
    readonly id: string
    /** The reported tool title. */
    readonly title: string
    /** The tool output the agent reports. */
    readonly output: string
  }
  /** Whether the agent never answers a prompt on its own. */
  readonly hang?: boolean
  /** The permission options the agent offers when it asks for permission. */
  readonly permissionOptions?: readonly PermissionOption[]
  /** Overrides the session named by a permission request. */
  readonly permissionSessionId?: string
  /** Updates the agent pushes while it initializes, before the client knows the session identity. */
  readonly earlyUpdates?: readonly MockAcpUpdate[]
  /** Updates the agent pushes while it answers a prompt. */
  readonly promptUpdates?: readonly MockAcpUpdate[]
}

/** One request the mock agent received. */
export interface MockAcpRequest {
  /** The ACP method name. */
  readonly method: string
  /** The request params, as the agent received them. */
  readonly params: unknown
}

/** The running mock endpoint. */
export interface MockAcpServer {
  /** The endpoint URL the client connects to. */
  readonly url: string
  /** Every request the agent received, in order. */
  readonly requests: readonly MockAcpRequest[]
  /** Resolves once a prompt reaches the agent. */
  readonly promptReceived: Promise<void>
  /** Stop the endpoint and release its listener. */
  close(): Promise<void>
  /** Destroy every open socket, so the client sees the transport die. */
  kill(): void
}

/**
 * Start one mock ACP agent on a loopback HTTP port.
 * @param options - the scripted agent behaviour.
 * @returns the running endpoint.
 */
export async function startMockAcpServer(options: MockAcpOptions = {}): Promise<MockAcpServer> {
  const sessionId = options.sessionId ?? 'mock-external-session'
  const requests: MockAcpRequest[] = []
  let announcePrompt: (() => void) | undefined
  const promptReceived = new Promise<void>((resolve) => { announcePrompt = resolve })
  let cancelPrompt: ((reason: StopReason) => void) | undefined

  const agentApp = createAcpAgentApp({ name: 'dsh-acp-agent-mock-agent' })
    .onRequest(methods.agent.initialize, async ({ client }) => {
      for (const early of options.earlyUpdates ?? []) {
        await client.notify(methods.client.session.update, {
          sessionId: early.sessionId,
          update: messageChunk(early.text),
        })
      }
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { loadSession: true },
      }
    })
    .onRequest(methods.agent.session.new, ({ params }) => {
      requests.push({ method: methods.agent.session.new, params })
      return { sessionId }
    })
    .onRequest(methods.agent.session.load, ({ params }) => {
      requests.push({ method: methods.agent.session.load, params })
      return {}
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      requests.push({ method: methods.agent.session.prompt, params })
      announcePrompt?.()
      if (options.permissionOptions !== undefined) {
        const decision = await client.request(methods.client.session.requestPermission, {
          sessionId: options.permissionSessionId ?? params.sessionId,
          toolCall: { toolCallId: 'mock-permission', title: 'mock side effect' },
          options: [...options.permissionOptions],
        })
        if (decision.outcome.outcome === 'cancelled') return { stopReason: 'cancelled' }
      }
      const toolCall = options.toolCall
      if (toolCall !== undefined) {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: toolCall.id,
            title: toolCall.title,
            status: 'in_progress',
            kind: 'execute',
            rawInput: { path: 'a.txt' },
          },
        })
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: toolCall.id,
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: toolCall.output } }],
          },
        })
      }
      for (const update of options.promptUpdates ?? []) {
        await client.notify(methods.client.session.update, {
          sessionId: update.sessionId,
          update: messageChunk(update.text),
        })
      }
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: messageChunk(options.text ?? 'mock external answer'),
      })
      if (options.hang !== true) return { stopReason: options.stopReason ?? 'end_turn' }
      return await new Promise<PromptResponse>((resolve) => {
        cancelPrompt = (reason: StopReason) => { resolve({ stopReason: reason }) }
      })
    })
    .onNotification(methods.agent.session.cancel, ({ params }) => {
      requests.push({ method: methods.agent.session.cancel, params })
      cancelPrompt?.('cancelled')
    })

  const acpServer = new AcpServer({ agent: agentApp })
  const sockets = new Set<Socket>()
  const httpServer = createServer(createNodeHttpHandler(acpServer))
  httpServer.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.on('close', () => { sockets.delete(socket) })
  })
  await new Promise<void>((resolve) => { httpServer.listen(0, '127.0.0.1', resolve) })
  const address = httpServer.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${address.port}/acp`,
    requests,
    promptReceived,
    async close(): Promise<void> {
      await acpServer.close()
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error === undefined) resolve()
          else reject(error)
        })
      })
    },
    kill(): void {
      for (const socket of sockets) socket.destroy()
    },
  }
}

/**
 * Build one streamed assistant text update.
 * @param text - the chunk text.
 * @returns the `session/update` payload for that chunk.
 */
function messageChunk(text: string): SessionUpdate {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
}
