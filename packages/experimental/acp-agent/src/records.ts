/**
 * Durable records the external ACP agent integration owns: the agent bound to
 * a Session, and the opaque external session reference that recovers it.
 *
 * @module @deepseek-ai/dsh-experimental-acp-agent/records
 */

import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { Session } from '@deepseek-ai/dsh-session'
import { BINDING_RECORD, EXTERNAL_SESSION_RECORD } from './types.ts'

/**
 * Read the agent bound to a Session. The latest binding record in the log
 * wins, so a Session that returned to the native model loop binds to no agent.
 * @param session - the Session whose log is read.
 * @returns the bound agent identity, or undefined when the Session runs the native model loop.
 */
export function readBoundAgentId(session: Session): string | undefined {
  let bound: string | undefined
  for (const event of session.snapshotEvents()) {
    const record = pluginRecordOf(event)
    if (record?.type !== BINDING_RECORD) continue
    const agentId = readAgentId(record.data)
    if (agentId === undefined) continue
    // A record that names no agent returns the Session to the native model loop.
    bound = agentId ?? undefined
  }
  return bound
}

/**
 * Read the opaque external session reference a Session recorded.
 * @param session - the Session whose log is read.
 * @returns the external session identity, or undefined when the Session never reached an external agent.
 */
export function readExternalSessionId(session: Session): string | undefined {
  let external: string | undefined
  for (const event of session.snapshotEvents()) {
    const record = pluginRecordOf(event)
    if (record?.type !== EXTERNAL_SESSION_RECORD) continue
    const sessionId = readSessionId(record.data)
    if (sessionId === undefined) continue
    external = sessionId
  }
  return external
}

/**
 * Validate the payload of one binding record.
 * @param data - the record payload as committed.
 * @returns the bound agent identity, null when the record returns the Session to
 *   the native model loop, or undefined when the payload names no agent.
 */
function readAgentId(data: unknown): string | null | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const agentId = (data as { readonly agentId?: unknown }).agentId
  if (agentId === null) return null
  if (typeof agentId !== 'string' || agentId.length === 0) return undefined
  return agentId
}

/**
 * Validate the payload of one external session record.
 * @param data - the record payload as committed.
 * @returns the external session identity, or undefined when the payload names no session.
 */
function readSessionId(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const sessionId = (data as { readonly sessionId?: unknown }).sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  return sessionId
}
