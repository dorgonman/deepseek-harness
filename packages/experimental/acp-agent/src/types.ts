/**
 * Public types of the external ACP agent integration: the deployment
 * configuration, the agent roster the Web picker reads, and the durable
 * records the integration owns.
 *
 * @module @deepseek-ai/dsh-experimental-acp-agent/types
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * Plugin record type of the agent bound to a Session. The latest record in the
 * log wins: a record naming no agent returns the Session to the native model
 * loop.
 */
export const BINDING_RECORD = 'plugin:acp-agent/binding'

/**
 * Plugin record type of the opaque external session reference. The external
 * agent owns the session; the harness stores only the reference that recovers
 * it.
 */
export const EXTERNAL_SESSION_RECORD = 'plugin:acp-agent/external-session'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** The agent bound to the Session; the latest record in the log wins. */
    'plugin:acp-agent/binding': { readonly agentId: string | null }
    /** The opaque external session reference owned by the external agent. */
    'plugin:acp-agent/external-session': { readonly sessionId: string }
  }
}

/**
 * How the client answers the external agent's permission requests.
 *
 * `reject` cancels every request, so the external agent runs without tools.
 * `allow` grants the first one-shot or always-allow option the external agent
 * offers. The harness never widens the external agent's own tool policy.
 */
export type AcpPermissionPolicy = 'reject' | 'allow'

/**
 * The deployment configuration of one external ACP agent.
 */
export interface AcpAgentConfig {
  /** The ACP endpoint of the external agent. */
  endpoint?: string
  /** Headers sent with every request to the endpoint. */
  headers?: Record<string, string>
  /** The identity the agent is selected by in the Web picker. */
  id?: string
  /** The display name of the agent in the Web picker. */
  name?: string
  /** The provider route recorded on the external agent's messages. */
  provider?: string
  /** The model id recorded on the external agent's messages. */
  model?: string
  /** How permission requests from the external agent are answered. */
  permission?: AcpPermissionPolicy
}

/**
 * One selectable agent.
 */
export interface AcpAgentDescriptor {
  /** The identity the agent is selected by. */
  readonly id: string
  /** The display name shown in the picker. */
  readonly name: string
  /** Whether the agent runs inside the harness or behind an external endpoint. */
  readonly kind: 'native' | 'external'
  /** The provider route recorded on the external agent's messages. */
  readonly provider?: string
  /** The model id recorded on the external agent's messages. */
  readonly model?: string
}

/**
 * The roster of selectable agents.
 */
export interface AcpAgentRoster {
  /** The selectable agents, native first. */
  readonly agents: readonly AcpAgentDescriptor[]
}

/**
 * The request that binds one Session to one agent.
 */
export interface AcpAgentBindingRequest {
  /** The Session whose agent changes. */
  readonly sessionId: SessionId
  /** The agent identity to bind. */
  readonly agent: string
}

/**
 * The committed binding of one Session.
 */
export interface AcpAgentBinding {
  /** The bound Session. */
  readonly sessionId: SessionId
  /** The bound agent identity. */
  readonly agent: string
}
