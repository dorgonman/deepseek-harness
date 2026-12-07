/**
 * The wire contract of the `acpAgents` Remote namespace: the roster of
 * selectable agents, the agent one Session is bound to, and the binding a
 * selection commits.
 *
 * The Host service that serves these endpoints is `AcpAgentService` in
 * `@deepseek-ai/dsh-acp-agent`. This module states the contract the Web
 * picker calls, so the picker, the contract mirror in the Host face, and the
 * package's consumers name one shape.
 *
 * @module @deepseek-ai/dsh-client-ui-agent-selection/types
 */

import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * One selectable agent.
 *
 * The identity and the display name come from the Host's roster; the picker
 * shows both verbatim.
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

/** The roster of selectable agents. */
export interface AcpAgentRoster {
  /** The selectable agents, native agent first. */
  readonly agents: readonly AcpAgentDescriptor[]
}

/** The committed binding of one Session. */
export interface AcpAgentBinding {
  /** The bound Session. */
  readonly sessionId: SessionId
  /** The bound agent identity. */
  readonly agent: string
}

/**
 * The `acpAgents` namespace the Host serves: the roster of selectable
 * agents, the agent one Session is bound to, and the binding a selection
 * commits.
 *
 * Every method answers with a Remote result; a failed call carries the
 * Host's error code and details.
 */
export interface AcpAgentsRemote {
  /**
   * Read the roster of selectable agents.
   * @returns the roster, native agent first.
   */
  list(): Promise<RemoteResult<AcpAgentRoster>>
  /**
   * Read the agent one Session is bound to.
   * @param agentId - the Session whose binding is read.
   * @returns the bound agent identity.
   */
  binding(agentId: SessionId): Promise<RemoteResult<AcpAgentBinding>>
  /**
   * Bind one Session to one agent.
   * @param agentId - the Session whose agent changes.
   * @param targetAgent - the agent identity to bind.
   * @returns the committed binding.
   */
  select(agentId: SessionId, targetAgent: string): Promise<RemoteResult<AcpAgentBinding>>
}
