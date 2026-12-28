/**
 * Client-side ACP connection to one external agent endpoint.
 *
 * The connection owns the transport and the remote session identity. It does
 * not own the turn: the caller submits prompts and reads the updates this
 * client reports.
 *
 * @module @deepseek-ai/dsh-acp-agent/client
 */

import {
  client as createAcpClientApp,
  methods,
  PROTOCOL_VERSION,
  type ClientConnection,
  type ClientContext,
  type ContentBlock as AcpContentBlock,
  type SessionUpdate,
  type StopReason,
} from '@agentclientprotocol/sdk'
import { createHttpStream } from '@agentclientprotocol/sdk/experimental/http-client'
import type { AcpPermissionPolicy } from './types.ts'

/** One session update reported by the external agent. */
export interface AcpClientUpdate {
  /** The external session the update belongs to. */
  readonly sessionId: string
  /** The update payload. */
  readonly update: SessionUpdate
}

/** The connection settings of one external agent endpoint. */
export interface AcpClientSettings {
  /** The ACP endpoint URL of the external agent. */
  readonly endpoint: string
  /** Headers sent with every request to the endpoint. */
  readonly headers: Readonly<Record<string, string>>
  /** How permission requests from the external agent are answered. */
  readonly permission: AcpPermissionPolicy
}

/** The callbacks one client reports through. */
export interface AcpClientHandlers {
  /** One session update reported by the external agent. */
  readonly onUpdate: (update: AcpClientUpdate) => void
  /** The transport ended before the external agent answered. */
  readonly onClosed: (detail?: string) => void
}

/** The mutable state the connection handlers share with the client. */
interface AcpClientState {
  /** The external session identity, once the session call answered. */
  sessionId: string | undefined
  /** The updates that arrived before the session identity was known. */
  readonly buffered: AcpClientUpdate[]
  /** Whether the transport already ended. */
  closed: boolean
}

/**
 * One ACP connection to an external agent.
 *
 * The external agent may report updates before the call that created the
 * session answers. Those updates are buffered until the session identity is
 * known, then the ones belonging to that session are delivered in order.
 */
export class AcpAgentClient {
  private readonly agent: ClientContext
  private readonly connection: ClientConnection
  private readonly handlers: AcpClientHandlers
  private readonly state: AcpClientState

  private constructor(connection: ClientConnection, handlers: AcpClientHandlers, state: AcpClientState) {
    this.agent = connection.agent
    this.connection = connection
    this.handlers = handlers
    this.state = state
  }

  /**
   * Open a connection to the configured endpoint.
   * @param settings - the endpoint, its headers, and the permission policy.
   * @param handlers - the update and transport-close callbacks.
   * @returns the connected client.
   */
  static connect(settings: AcpClientSettings, handlers: AcpClientHandlers): AcpAgentClient {
    const state: AcpClientState = { sessionId: undefined, buffered: [], closed: false }
    const app = createAcpClientApp({ name: 'deepseek-harness-acp-agent' })
      .onNotification(methods.client.session.update, ({ params }) => {
        if (state.closed) return
        const update: AcpClientUpdate = { sessionId: params.sessionId, update: params.update }
        if (state.sessionId === undefined) {
          state.buffered.push(update)
          return
        }
        if (state.sessionId !== update.sessionId) return
        handlers.onUpdate(update)
      })
      .onRequest(methods.client.session.requestPermission, ({ params }) => {
        if (state.closed || state.sessionId !== params.sessionId || settings.permission !== 'allow') {
          return Promise.resolve({ outcome: { outcome: 'cancelled' } })
        }
        const allow = params.options.find(option => option.kind === 'allow_once' || option.kind === 'allow_always')
        if (allow === undefined) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
        return Promise.resolve({ outcome: { outcome: 'selected', optionId: allow.optionId } })
      })
    const connection = app.connect(createHttpStream(settings.endpoint, { headers: { ...settings.headers } }))
    const client = new AcpAgentClient(connection, handlers, state)
    void connection.closed.then(
      () => { state.closed = true; handlers.onClosed() },
      (error: unknown) => { state.closed = true; handlers.onClosed(String(error)) },
    )
    return client
  }

  /**
   * Negotiate the protocol version with the external agent.
   * @returns the agent's initialize response.
   */
  async initialize(): Promise<unknown> {
    return await this.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    })
  }

  /**
   * Create the external session and adopt its identity.
   * @param cwd - the workspace directory the external session runs in.
   * @returns the external session identity.
   */
  async newSession(cwd: string): Promise<string> {
    const response = await this.agent.request(methods.agent.session.new, { cwd, mcpServers: [] })
    this.adopt(response.sessionId)
    return response.sessionId
  }

  /**
   * Load an existing external session and adopt its identity.
   * @param sessionId - the external session identity to recover.
   * @param cwd - the workspace directory the external session runs in.
   */
  async loadSession(sessionId: string, cwd: string): Promise<void> {
    await this.agent.request(methods.agent.session.load, { sessionId, cwd, mcpServers: [] })
    this.adopt(sessionId)
  }

  /**
   * Submit one prompt to the external session.
   * @param sessionId - the external session identity.
   * @param prompt - the prompt blocks.
   * @returns the terminal reason the external agent reported.
   */
  async prompt(sessionId: string, prompt: readonly AcpContentBlock[]): Promise<StopReason> {
    const response = await this.agent.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [...prompt],
    })
    return response.stopReason
  }

  /**
   * Ask the external agent to cancel its running turn.
   * @param sessionId - the external session identity.
   */
  async cancel(sessionId: string): Promise<void> {
    await this.agent.notify(methods.agent.session.cancel, { sessionId })
  }

  /**
   * Close the transport. The external agent keeps its own persistent state.
   */
  close(): void {
    if (this.state.closed) return
    this.state.closed = true
    this.state.buffered.length = 0
    this.connection.close()
  }

  /**
   * Adopt the external session identity and deliver the updates that arrived
   * before it was known.
   * @param sessionId - the external session identity.
   */
  private adopt(sessionId: string): void {
    this.state.sessionId = sessionId
    const buffered = this.state.buffered.splice(0, this.state.buffered.length)
    for (const update of buffered) {
      if (update.sessionId !== sessionId) continue
      this.handlers.onUpdate(update)
    }
  }
}
