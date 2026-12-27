/**
 * The external session owner: the connection to one external ACP agent and
 * the opaque session identity that agent owns.
 *
 * @module @deepseek-ai/dsh-experimental-acp-agent/session-owner
 */

import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ContentBlock as AcpContentBlock, SessionUpdate, StopReason } from '@agentclientprotocol/sdk'
import { AcpAgentClient } from './acp-client.ts'
import { EXTERNAL_SESSION_RECORD, type AcpPermissionPolicy } from './types.ts'

/** The settings one external session owner runs with. */
export interface AcpSessionOwnerOptions {
  /** The ACP endpoint URL of the external agent. */
  readonly endpoint: string
  /** Headers sent with every request to the endpoint. */
  readonly headers: Readonly<Record<string, string>>
  /** How permission requests from the external agent are answered. */
  readonly permission: AcpPermissionPolicy
  /** The Session that records the external session reference. */
  readonly session: Session
  /** The external reference at the same projection cut as the selected binding. */
  readonly externalSessionId: string | undefined
  /** The workspace directory the external session runs in. */
  readonly cwd: string
  /** Reports that the transport ended before the external agent answered. */
  readonly onClosed: (detail?: string) => void
}

/**
 * The connection to one external ACP agent and the session it owns.
 *
 * The owner recovers the external session it recorded before, so a refreshed
 * harness continues the same external conversation. Closing the owner closes
 * the transport; the external agent keeps its own persistent state.
 */
export class AcpSessionOwner {
  private readonly options: AcpSessionOwnerOptions
  private client: AcpAgentClient | undefined
  private externalSessionId: string | undefined
  private ready: Promise<string> | undefined
  private sink: ((update: SessionUpdate) => void) | undefined

  /**
   * @param options - the endpoint settings, the Session that records the
   *   external reference, and the transport-close callback.
   */
  constructor(options: AcpSessionOwnerOptions) {
    this.options = options
    this.externalSessionId = options.externalSessionId
  }

  /** The external session identity this owner recovered, if any. */
  get sessionId(): string | undefined {
    return this.externalSessionId
  }

  /**
   * Open the connection and adopt the external session, recovering the
   * recorded one when the Session already reached the external agent.
   * @returns the external session identity.
   */
  async ensureSession(): Promise<string> {
    this.ready ??= this.open().catch((error: unknown) => {
      this.ready = undefined
      throw error
    })
    return await this.ready
  }

  /**
   * Submit one prompt to the external session.
   * @param sink - receives every session update the external agent reports.
   * @param prompt - the prompt blocks.
   * @returns the terminal reason the external agent reported.
   */
  async prompt(sink: (update: SessionUpdate) => void, prompt: readonly AcpContentBlock[]): Promise<StopReason> {
    const sessionId = await this.ensureSession()
    const client = this.client
    if (client === undefined) throw new Error('the external agent connection is closed')
    this.sink = sink
    try {
      return await client.prompt(sessionId, prompt)
    } finally {
      this.sink = undefined
    }
  }

  /**
   * Ask the external agent to cancel its running turn.
   */
  async cancel(): Promise<void> {
    const client = this.client
    const sessionId = this.externalSessionId
    if (client === undefined || sessionId === undefined) return
    await client.cancel(sessionId)
  }

  /**
   * Close the transport. The external agent keeps its own persistent state.
   */
  close(): void {
    this.client?.close()
    this.client = undefined
    this.ready = undefined
  }

  /**
   * Open the connection and adopt the external session.
   * @returns the external session identity.
   */
  private async open(): Promise<string> {
    const client = AcpAgentClient.connect({
      endpoint: this.options.endpoint,
      headers: this.options.headers,
      permission: this.options.permission,
    }, {
      onUpdate: (update) => { this.sink?.(update.update) },
      onClosed: (detail) => {
        this.client = undefined
        this.ready = undefined
        this.options.onClosed(detail)
      },
    })
    this.client = client
    await client.initialize()
    const recovered = this.externalSessionId
    if (recovered !== undefined) {
      await client.loadSession(recovered, this.options.cwd)
      return recovered
    }
    const sessionId = await client.newSession(this.options.cwd)
    this.externalSessionId = sessionId
    appendPluginRecord(this.options.session, EXTERNAL_SESSION_RECORD, { sessionId })
    return sessionId
  }
}
