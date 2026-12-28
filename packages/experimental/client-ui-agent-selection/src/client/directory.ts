/**
 * Per-session agent directory: the roster of selectable agents, the agent the
 * Session is bound to, and the selection that commits a new binding.
 *
 * One Session owns one directory; the picker renders it, and the resolver
 * disposes it with the Session's scope.
 */
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { RemoteFailure, RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { AcpAgentBinding, AcpAgentDescriptor, AcpAgentRoster } from '../types.ts'

/** The failure the Host answered the latest failed operation with. */
export interface AgentDirectoryFailure {
  /** The Remote error code the Host answered with. */
  readonly code: string
  /** The Remote error message the Host answered with. */
  readonly message: string
}

/** The directory snapshot the picker renders from. */
export interface AgentDirectoryState {
  /** The selectable agents, native agent first. */
  agents: readonly AcpAgentDescriptor[]
  /** The bound agent identity; null while the binding is unresolved. */
  current: string | null
  /** The lifecycle of the in-flight operation. */
  status: 'idle' | 'loading' | 'ready' | 'selecting' | 'error'
  /** The agent whose selection is in flight; null when none is. */
  pending: string | null
  /** The failure of the latest failed operation; null when none. */
  failure: AgentDirectoryFailure | null
}

/**
 * The failure a Remote error carries, as the directory records it.
 * @param error - the Remote failure the Host answered with.
 * @returns the code and message the picker reports.
 */
function failureOf(error: RemoteFailure): AgentDirectoryFailure {
  return { code: error.code, message: error.message }
}

/** One Session's agent directory; disposed with the Session's scope. */
export class AgentDirectory {
  /** The shared snapshot the picker renders from (uSES-safe store). */
  readonly store: SnapshotStore<AgentDirectoryState> = createSnapshotStore<AgentDirectoryState>({
    agents: [], current: null, status: 'idle', pending: null, failure: null,
  })

  /** The latest operation wins; an older answer never overwrites a newer one. */
  private generation = 0
  private disposed = false

  private isCurrent(generation: number): boolean {
    return !this.disposed && this.generation === generation
  }

  /**
   * @param list - read the roster of selectable agents.
   * @param binding - read the agent this Session is bound to.
   * @param select - bind this Session to one agent.
   */
  constructor(
    private readonly list: () => Promise<RemoteResult<AcpAgentRoster>>,
    private readonly binding: () => Promise<RemoteResult<AcpAgentBinding>>,
    private readonly select: (agentId: string) => Promise<RemoteResult<AcpAgentBinding>>,
  ) {}

  /**
   * Read the roster and the current binding.
   *
   * A failed roster read leaves the roster empty; a failed binding read
   * leaves the roster and reports the failure.
   * @returns the directory state after the read settled.
   */
  async load(): Promise<AgentDirectoryState> {
    const generation = ++this.generation
    this.store.update((state) => { state.status = 'loading'; state.failure = null })
    const roster = await this.list()
    if (!this.isCurrent(generation)) return this.store.getSnapshot()
    if (!roster.ok) {
      this.store.update((state) => { state.status = 'error'; state.failure = failureOf(roster.error) })
      return this.store.getSnapshot()
    }
    this.store.update((state) => { state.agents = roster.value.agents })
    const bound = await this.binding()
    if (!this.isCurrent(generation)) return this.store.getSnapshot()
    if (!bound.ok) {
      this.store.update((state) => { state.status = 'error'; state.failure = failureOf(bound.error) })
      return this.store.getSnapshot()
    }
    this.store.update((state) => {
      state.current = bound.value.agent
      state.status = 'ready'
      state.failure = null
    })
    return this.store.getSnapshot()
  }

  /**
   * Bind the Session to one agent.
   *
   * A refused selection keeps the roster and the current binding, and records
   * the failure; a Session that already started a turn keeps its agent.
   * @param agentId - the agent identity to bind.
   * @returns the Host's answer, including the original Remote failure.
   */
  async choose(agentId: string): Promise<RemoteResult<AcpAgentBinding>> {
    const generation = ++this.generation
    this.store.update((state) => {
      state.status = 'selecting'
      state.pending = agentId
      state.failure = null
    })
    const result = await this.select(agentId)
    if (!this.isCurrent(generation)) return result
    if (!result.ok) {
      this.store.update((state) => {
        state.status = 'error'
        state.pending = null
        state.failure = failureOf(result.error)
      })
      return result
    }
    this.store.update((state) => {
      state.status = 'ready'
      state.pending = null
      state.current = result.value.agent
      state.failure = null
    })
    return result
  }

  /** Scope teardown: late settlements lose write access to the store. */
  dispose(): void {
    this.disposed = true
  }
}
