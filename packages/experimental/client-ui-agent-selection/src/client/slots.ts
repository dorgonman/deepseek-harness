/** The composer agent picker's injected business face. */
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { AcpAgentBinding } from '../types.ts'
import type { AgentDirectoryState } from './directory.ts'

/** Injected business face of the composer agent picker. */
export interface AgentSelectInjected {
  /** The Session's shared agent directory store. */
  readonly directory: SnapshotStore<AgentDirectoryState>
  /** Ensure the roster and the current binding are read. */
  readonly load: () => void
  /**
   * Bind the Session to one agent.
   * @param agentId - the agent identity to bind.
   * @returns the Host's answer, or undefined when this Session cannot bind an agent.
   */
  readonly select: (agentId: string) => Promise<RemoteResult<AcpAgentBinding> | undefined>
}
