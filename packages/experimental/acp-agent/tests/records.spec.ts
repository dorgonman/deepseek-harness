/**
 * Tests for the durable records the external ACP agent integration owns.
 *
 * The records are the only durable state the integration keeps: the agent one
 * Session is bound to, and the opaque external session reference that recovers
 * the external conversation. Both are read back from a Session log.
 */

import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { describe, expect, it } from 'vitest'
import { readBoundAgentId, readExternalSessionId } from '../src/records.ts'
import { BINDING_RECORD, EXTERNAL_SESSION_RECORD } from '../src/types.ts'
import { makeSession } from './session.ts'

describe('readBoundAgentId', () => {
  it('reads no agent from a session log without records', async () => {
    expect(readBoundAgentId(await makeSession('empty'))).toBeUndefined()
  })

  it('reads the agent a binding record names', async () => {
    const session = await makeSession('bound')
    appendPluginRecord(session, BINDING_RECORD, { agentId: 'vela' })

    expect(readBoundAgentId(session)).toBe('vela')
  })

  it('reads no agent from a binding record that names the native agent', async () => {
    const session = await makeSession('native')
    appendPluginRecord(session, BINDING_RECORD, { agentId: null })

    expect(readBoundAgentId(session)).toBeUndefined()
  })

  it('lets the latest binding record win', async () => {
    const session = await makeSession('latest')
    appendPluginRecord(session, BINDING_RECORD, { agentId: 'vela' })
    appendPluginRecord(session, BINDING_RECORD, { agentId: 'other' })

    expect(readBoundAgentId(session)).toBe('other')
  })

  it('lets a binding record that returns the session to the native agent win', async () => {
    const session = await makeSession('back-to-native')
    appendPluginRecord(session, BINDING_RECORD, { agentId: 'vela' })
    appendPluginRecord(session, BINDING_RECORD, { agentId: null })

    expect(readBoundAgentId(session)).toBeUndefined()
  })

  it('ignores a binding record whose payload is malformed', async () => {
    const session = await makeSession('malformed')
    appendPluginRecord(session, BINDING_RECORD, { agentId: 42 } as never)
    appendPluginRecord(session, BINDING_RECORD, { agentId: '' } as never)
    appendPluginRecord(session, BINDING_RECORD, 'vela' as never)
    appendPluginRecord(session, BINDING_RECORD, null as never)

    expect(readBoundAgentId(session)).toBeUndefined()
  })

  it('ignores the records of another plugin and the ordinary session events', async () => {
    const session = await makeSession('other-records')
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, { sessionId: 'external-1' })
    session.append('turn/start', { turn: 1 })

    expect(readBoundAgentId(session)).toBeUndefined()
  })
})

describe('readExternalSessionId', () => {
  it('reads no session from a session log without records', async () => {
    expect(readExternalSessionId(await makeSession('empty'))).toBeUndefined()
  })

  it('reads the external session an external-session record names', async () => {
    const session = await makeSession('external')
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, { sessionId: 'external-1' })

    expect(readExternalSessionId(session)).toBe('external-1')
  })

  it('lets the latest external-session record win', async () => {
    const session = await makeSession('latest-external')
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, { sessionId: 'external-1' })
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, { sessionId: 'external-2' })

    expect(readExternalSessionId(session)).toBe('external-2')
  })

  it('ignores an external-session record whose payload is malformed', async () => {
    const session = await makeSession('malformed-external')
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, { sessionId: 42 } as never)
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, { sessionId: '' } as never)
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, 'external-1' as never)
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, null as never)

    expect(readExternalSessionId(session)).toBeUndefined()
  })

  it('ignores the records of another plugin and the ordinary session events', async () => {
    const session = await makeSession('other-external-records')
    appendPluginRecord(session, BINDING_RECORD, { agentId: 'vela' })
    session.append('turn/start', { turn: 1 })

    expect(readExternalSessionId(session)).toBeUndefined()
  })
})
