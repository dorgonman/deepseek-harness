/**
 * Host contract mirror of the `acpAgents` Remote namespace.
 *
 * The Host service that serves these endpoints is `AcpAgentService` in
 * `@deepseek-ai/dsh-acp-agent`; this package adds no Host behavior of its
 * own. The mirror exists so the Typert generator emits this package's
 * `./remote` artifact: the Web picker mounts that contribution and calls the
 * same `acpAgents` endpoints the ACP agent service exports.
 *
 * The class is never instantiated. A Host composition that loaded it would
 * claim the `acpAgents` namespace the ACP agent service owns, and the
 * generator would then publish two owners of one wire namespace.
 *
 * The `select` endpoint names the chosen agent in the wire field
 * `targetAgent`, because the wire field `agentId` already carries the
 * Session identity the `agent` lookup resolves. The Host service names its
 * second parameter `targetAgent` today, which keeps the two wire fields
 * apart.
 *
 * @module @deepseek-ai/dsh-client-ui-agent-selection
 */

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
// Type-only: the `agent` lookup and Context declarations the Remote methods resolve through.
import type {} from '@deepseek-ai/dsh-agent/types'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { AcpAgentBinding, AcpAgentRoster } from './types.ts'

/** The Host service that serves this namespace; the mirror declares its contract only. */
const SERVED_BY = '@deepseek-ai/dsh-acp-agent'

/**
 * The `acpAgents` contract the Web picker calls.
 *
 * Every method is a declaration: the ACP agent service answers these
 * endpoints on the Host, and no composition instantiates this class.
 */
export class AcpAgentPickerContract extends TypertRemoteService {
  /**
   * @param ctx - the Host context the contract would bind to.
   */
  constructor(ctx: Context) {
    super(ctx, 'acpAgents')
  }

  /**
   * Read the roster of selectable agents.
   * @returns the roster the ACP agent service serves.
   * @throws Error when a composition instantiates this contract.
   */
  @Remote('list')
  async remoteExportList(): Promise<AcpAgentRoster> {
    throw new Error(`client-ui-agent-selection: the acpAgents namespace is served by ${SERVED_BY}`)
  }

  /**
   * Read the agent one Session is bound to.
   * @param agent - the Session whose binding is read.
   * @returns the bound agent identity.
   * @throws Error when a composition instantiates this contract.
   */
  @Remote('binding')
  async remoteExportBinding(agent: Agent): Promise<AcpAgentBinding> {
    throw new Error(`client-ui-agent-selection: the acpAgents namespace is served by ${SERVED_BY} (session ${String(agent.id)})`)
  }

  /**
   * Bind one Session to one agent.
   * @param agent - the Session whose agent changes.
   * @param targetAgent - the agent identity to bind.
   * @returns the committed binding.
   * @throws Error when a composition instantiates this contract.
   */
  @Remote('select')
  async remoteExportSelect(agent: Agent, targetAgent: string): Promise<AcpAgentBinding> {
    throw new Error(
      `client-ui-agent-selection: the acpAgents namespace is served by ${SERVED_BY} (session ${String(agent.id)}, agent ${targetAgent})`,
    )
  }
}
