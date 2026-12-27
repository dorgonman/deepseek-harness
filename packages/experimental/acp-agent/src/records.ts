/**
 * Durable records the external ACP agent integration owns: the agent bound to
 * a Session, and the opaque external session reference that recovers it.
 *
 * @module @deepseek-ai/dsh-experimental-acp-agent/records
 */

import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { z } from 'zod'
import { BINDING_RECORD, EXTERNAL_SESSION_RECORD } from './types.ts'

const stateSchema = z.object({
  agentId: z.string().min(1).nullable(),
  externalSessionId: z.string().min(1).nullable(),
}).strict()

/** The last valid binding and external reference, kept private to the host. */
export type AcpRecords = Readonly<z.infer<typeof stateSchema>>

/** Returning to the native loop clears only the binding, preserving the recorded external reference. */
export const acpRecords: ProjectionDefinition<'acpAgentRecords', AcpRecords> = {
  key: 'acpAgentRecords',
  stateVersion: 1,
  stateSchema,
  init: () => ({ agentId: null, externalSessionId: null }),
  apply(state, event) {
    const record = pluginRecordOf(event)
    if (record?.type === BINDING_RECORD) {
      const agentId = readAgentId(record.data)
      return agentId === undefined || agentId === state.agentId ? state : { ...state, agentId }
    }
    if (record?.type === EXTERNAL_SESSION_RECORD) {
      const externalSessionId = readSessionId(record.data)
      return externalSessionId === undefined || externalSessionId === state.externalSessionId
        ? state : { ...state, externalSessionId }
    }
    return state
  },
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
