/**
 * AgentDirectoryResolver (`ctx.agentDirectories`): the owner of the per-session
 * {@link AgentDirectory} instances. The composer's agent picker resolves its
 * Session's directory through this service, which keeps the roster, the
 * binding, and the selection one shared state.
 *
 * The directory reads and writes through the `acpAgents` Remote namespace the
 * Host serves; a composition that mounts no such namespace reports an
 * unavailable failure instead of pretending the Session has no agents.
 */
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
// Type-only: the Client Session registry merge (`ctx.sessions`).
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { TypertRemoteNamespaceMap } from '@deepseek-ai/dsh-typert-protocol'
// Type-only: the generated `acpAgents` namespace the contract owner emits.
import type {} from '@deepseek-ai/dsh-acp-agent/remote'
import { WeakMapWithValues } from '@deepseek-ai/dsh-util-values'
import type { AcpAgentBinding, AcpAgentRoster } from '../types.ts'
import { AgentDirectory } from './directory.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The per-session agent directories of the composer picker. */
    agentDirectories: AgentDirectoryResolver
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The composition mounts no `acpAgents` Remote namespace. */
    'client-ui-agent-selection/unavailable': { readonly sessionId: SessionId }
  }
}

/** The picker needs both parts of a resident Session before it can own a directory. */
class AgentDirectoryError extends HarnessError {
  constructor(readonly sessionId: SessionId, readonly missing: 'scope' | 'binding') {
    super(
      `client-ui-agent-selection: session "${String(sessionId)}" resolved no ${missing}`,
      'AGENT_DIRECTORY_SESSION_UNAVAILABLE',
    )
    this.name = 'AgentDirectoryError'
  }
}

/** The Cordis service key of the mounted `acpAgents` Remote namespace. */
const NAMESPACE_SERVICE = 'remote:acpAgents'

/** The mounted `acpAgents` namespace, as the owner's generated contribution declares it. */
type AcpAgentsRemote = TypertRemoteNamespaceMap['acpAgents']

/** The `ctx.agentDirectories` agent directory service. */
export class AgentDirectoryResolver extends Service {
  static inject = ['sessions', 'remote']

  private readonly directories = new WeakMapWithValues<SessionBinding, AgentDirectory>()

  /**
   * @param ctx - the owning root context (the service registers itself as `agentDirectories`).
   */
  constructor(ctx: Context) {
    super(ctx, 'agentDirectories')
  }

  /**
   * Resolve the Session's shared agent directory (lazy; the scope disposer
   * removes and disposes it). Unknown sessions fail loud.
   * @param sessionId - the owning session.
   * @returns the resident directory the picker renders from.
   * @throws {AgentDirectoryError} if the Session has no scope or binding.
   */
  directoryFor(sessionId: SessionId): AgentDirectory {
    const sessions = this.ctx.sessions
    const actx = sessions.scope(sessionId)
    if (actx === undefined) throw new AgentDirectoryError(sessionId, 'scope')
    const binding = sessions.binding(sessionId)
    if (binding === undefined) throw new AgentDirectoryError(sessionId, 'binding')
    const existing = this.directories.get(binding)
    if (existing !== undefined) return existing
    const directory = new AgentDirectory(
      async () => await this.list(sessionId),
      async () => await this.binding(sessionId),
      async agentId => await this.select(sessionId, agentId),
    )
    this.directories.set(binding, directory)
    actx.effect(() => () => {
      directory.dispose()
      this.directories.delete(binding)
    }, 'client-ui-agent-selection: session directory')
    return directory
  }

  /**
   * The mounted `acpAgents` namespace, or undefined when the composition mounts none.
   * @returns the namespace service, or undefined.
   */
  private namespace(): AcpAgentsRemote | undefined {
    return this.ctx.get(NAMESPACE_SERVICE)
  }

  /**
   * The failure a composition without the namespace answers with.
   * @param sessionId - the Session the call belonged to.
   * @returns the Remote failure the directory records.
   */
  private unavailable(sessionId: SessionId): RemoteError<'client-ui-agent-selection/unavailable'> {
    return new RemoteError(
      'client-ui-agent-selection/unavailable',
      'The Host serves no acpAgents Remote namespace',
      { sessionId },
    )
  }

  /**
   * Read the roster of selectable agents.
   * @param sessionId - the Session the read belonged to.
   * @returns the roster, or the failure a composition without the namespace answers with.
   */
  private async list(sessionId: SessionId): Promise<RemoteResult<AcpAgentRoster>> {
    const namespace = this.namespace()
    if (namespace === undefined) return { ok: false, error: this.unavailable(sessionId) }
    return await namespace.list()
  }

  /**
   * Read the agent one Session is bound to.
   * @param sessionId - the Session whose binding is read.
   * @returns the bound agent identity, or the failure a composition without the namespace answers with.
   */
  private async binding(sessionId: SessionId): Promise<RemoteResult<AcpAgentBinding>> {
    const namespace = this.namespace()
    if (namespace === undefined) return { ok: false, error: this.unavailable(sessionId) }
    return await namespace.binding(sessionId)
  }

  /**
   * Bind one Session to one agent.
   * @param sessionId - the Session whose agent changes.
   * @param agentId - the agent identity to bind.
   * @returns the committed binding, or the failure a composition without the namespace answers with.
   */
  private async select(sessionId: SessionId, agentId: string): Promise<RemoteResult<AcpAgentBinding>> {
    const namespace = this.namespace()
    if (namespace === undefined) return { ok: false, error: this.unavailable(sessionId) }
    return await namespace.select(sessionId, agentId)
  }
}
