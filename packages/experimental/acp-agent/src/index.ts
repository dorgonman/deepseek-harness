/**
 * External ACP agent integration: bind a Session to an external agent and run
 * that agent's turns there.
 *
 * @module @deepseek-ai/dsh-experimental-acp-agent
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { acpRecords, type AcpRecords } from './records.ts'
import { AcpSessionOwner } from './session-owner.ts'
import { AcpTurnOwner } from './turn-owner.ts'
import { BINDING_RECORD, type AcpAgentBinding, type AcpAgentDescriptor, type AcpAgentRoster } from './types.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The requested agent identity is not in the roster. */
    'acp-agent/not-found': { readonly agent: string; readonly available: readonly string[] }
    /** The Session already started a turn and keeps its agent. */
    'acp-agent/locked': { readonly sessionId: SessionId; readonly agent: string }
  }
}

/** The identity of the harness's own agent, which runs the selected model. */
export const NATIVE_AGENT_ID = 'native'

/** The configuration of the external ACP agent this plugin drives. */
export interface Config {
  /** The ACP endpoint URL of the external agent. */
  endpoint?: string
  /** Headers sent with every request to the endpoint. */
  headers?: Record<string, string>
  /** The identity the external agent is selected by. */
  id?: string
  /** The display name of the external agent. */
  name?: string
  /** The provider route recorded on the external agent's messages. */
  provider?: string
  /** The model id recorded on the external agent's messages. */
  model?: string
  /** How permission requests from the external agent are answered. */
  permission?: 'reject' | 'allow'
}

/**
 * The external ACP agent service: the roster of selectable agents, the
 * binding of a Session to one of them, and the owners that run the bound
 * Sessions' turns.
 */
export class AcpAgentService extends TypertRemoteService {
  static inject = ['agents', 'sessionProjections']
  static Config: z<Config> = z.object({
    endpoint: z.string(),
    headers: z.dict(z.string()),
    id: z.string().default('vela'),
    name: z.string().default('Vela'),
    provider: z.string().default('vela'),
    model: z.string().default('vela'),
    permission: z.union([z.const('reject'), z.const('allow')]).default('reject'),
  })

  private records!: ProjectionHandle<AcpRecords>
  private readonly owners = new Map<SessionId, { readonly turnOwner: AcpTurnOwner; readonly dispose: () => void }>()

  /**
   * @param ctx - the Host context carrying the agent registry.
   * @param config - the external agent's endpoint and identity.
   */
  constructor(ctx: Context, public readonly config: Config) {
    super(ctx, 'acpAgents')
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    this.records = await ctx.sessionProjections.register(acpRecords)
    ctx.on('agent/created', ({ agent }) => { this.attach(agent) })
    ctx.on('agent/disposed', ({ agent }) => { this.detach(agent.id) })
  }

  /**
   * Read the roster of selectable agents.
   * @returns the native agent and the configured external agent.
   */
  @Remote('list')
  remoteExportList(): Promise<AcpAgentRoster> {
    const externalId = this.config.id ?? 'vela'
    const agents: AcpAgentDescriptor[] = [
      { id: NATIVE_AGENT_ID, name: 'Native agent', kind: 'native' },
      {
        id: externalId,
        name: this.config.name ?? 'Vela',
        kind: 'external',
        ...this.config.provider === undefined ? {} : { provider: this.config.provider },
        ...this.config.model === undefined ? {} : { model: this.config.model },
      },
    ]
    return Promise.resolve({ agents })
  }

  /**
   * Read the agent one Session is bound to.
   * @param agent - the bound Session's agent.
   * @returns the bound agent identity.
   */
  @Remote('binding')
  // oxlint-disable-next-line typescript/require-await -- Projection read failures must reject the Remote call.
  async remoteExportBinding(agent: Agent): Promise<AcpAgentBinding> {
    return { sessionId: agent.id, agent: this.records.stateOf(agent.session).agentId ?? NATIVE_AGENT_ID }
  }

  /**
   * Bind one Session to one agent.
   *
   * A Session that already started a turn keeps its agent: the external agent
   * owns the whole conversation, and a half-external conversation would split
   * the context across two agents.
   * @param agent - the Session's agent.
   * @param targetAgent - the agent identity to bind.
   * @returns the committed binding.
   * @throws RemoteError `acp-agent/locked` when the Session already started a turn,
   *   or `acp-agent/not-found` for an unknown agent identity.
   */
  @Remote('select')
  // oxlint-disable-next-line typescript/require-await -- Keep validation and append synchronous while returning denials as rejections.
  async remoteExportSelect(agent: Agent, targetAgent: string): Promise<AcpAgentBinding> {
    const externalId = this.config.id ?? 'vela'
    if (targetAgent !== externalId && targetAgent !== NATIVE_AGENT_ID) {
      throw new RemoteError('acp-agent/not-found', `Unknown agent: ${targetAgent}`, {
        agent: targetAgent,
        available: [NATIVE_AGENT_ID, externalId],
      })
    }
    const boundary = this.ctx.agents.turnBoundaryOf(agent.session)
    if (boundary.lastTurn > 0) {
      throw new RemoteError('acp-agent/locked', 'This session has already started', {
        sessionId: agent.id,
        agent: targetAgent,
      })
    }
    appendPluginRecord(agent.session, BINDING_RECORD, { agentId: targetAgent === NATIVE_AGENT_ID ? null : targetAgent })
    this.attach(agent)
    return { sessionId: agent.id, agent: targetAgent }
  }

  /**
   * Attach the external turn owner to an agent whose Session is bound to the
   * external agent, and detach it from every other agent.
   * @param agent - the live agent.
   */
  private attach(agent: Agent): void {
    const externalId = this.config.id ?? 'vela'
    const { agentId, externalSessionId } = this.records.stateOf(agent.session)
    if (agentId !== externalId) {
      this.detach(agent.id)
      return
    }
    if (this.owners.has(agent.id)) return
    const owner = new AcpSessionOwner({
      endpoint: this.config.endpoint ?? '',
      headers: this.config.headers ?? {},
      permission: this.config.permission ?? 'reject',
      session: agent.session,
      externalSessionId: externalSessionId ?? undefined,
      cwd: agent.session.header.cwd ?? process.cwd(),
      onClosed: () => { turnOwner.transportClosed() },
    })
    const turnOwner = new AcpTurnOwner({
      ctx: this.ctx,
      agent,
      owner,
      provider: this.config.provider ?? externalId,
      model: this.config.model ?? externalId,
    })
    const detach = this.ctx.agents.setTurnOwner(agent.id, turnOwner)
    this.owners.set(agent.id, {
      turnOwner,
      dispose: () => { detach(); owner.close() },
    })
  }

  /**
   * Release the external turn owner of one agent.
   * @param sessionId - the agent's identity.
   */
  private detach(sessionId: SessionId): void {
    const owned = this.owners.get(sessionId)
    if (owned === undefined) return
    this.owners.delete(sessionId)
    owned.dispose()
  }
}

export default AcpAgentService
