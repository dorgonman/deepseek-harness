/**
 * Tests for the durable records the external ACP agent integration owns.
 *
 * The records are the only durable state the integration keeps: the agent one
 * Session is bound to, and the opaque external session reference that recovers
 * the external conversation. Both are read back from a Session log.
 */

import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { describe, expect, it } from 'vitest'
import { BINDING_RECORD, EXTERNAL_SESSION_RECORD } from '../src/records.ts'
import { recordedSession } from './session.ts'

describe('projected agent binding', () => {
  it('reads no agent from a session log without records', async () => {
    expect((await recordedSession('empty')).read().agentId).toBeNull()
  })

  it('reads the agent a binding record names', async () => {
    const { session, read } = await recordedSession('bound')
    appendPluginRecord(session, BINDING_RECORD, { agentId: 'vela' })

    expect(read().agentId).toBe('vela')
  })

  it('reads no agent from a binding record that names the native agent', async () => {
    const { session, read } = await recordedSession('native')
    appendPluginRecord(session, BINDING_RECORD, { agentId: null })

    expect(read().agentId).toBeNull()
  })

  it('lets the latest binding record win', async () => {
    const { session, read } = await recordedSession('latest')
    appendPluginRecord(session, BINDING_RECORD, { agentId: 'vela' })
    appendPluginRecord(session, BINDING_RECORD, { agentId: 'other' })

    expect(read().agentId).toBe('other')
  })

  it('lets a binding record that returns the session to the native agent win', async () => {
    const { session, read } = await recordedSession('back-to-native')
    appendPluginRecord(session, BINDING_RECORD, { agentId: 'vela' })
    appendPluginRecord(session, BINDING_RECORD, { agentId: null })

    expect(read().agentId).toBeNull()
  })

  it('ignores a binding record whose payload is malformed', async () => {
    const { session, read } = await recordedSession('malformed')
    appendPluginRecord(session, BINDING_RECORD, { agentId: 42 } as never)
    appendPluginRecord(session, BINDING_RECORD, { agentId: '' })
    appendPluginRecord(session, BINDING_RECORD, 'vela' as never)
    appendPluginRecord(session, BINDING_RECORD, null as never)

    expect(read().agentId).toBeNull()
  })

  it('ignores the records of another plugin and the ordinary session events', async () => {
    const { session, read } = await recordedSession('other-records')
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, { sessionId: 'external-1' })
    session.append('turn/start', { turn: 1 })

    expect(read().agentId).toBeNull()
  })
})

describe('projected external reference', () => {
  it('reads no session from a session log without records', async () => {
    expect((await recordedSession('empty')).read().externalSessionId).toBeNull()
  })

  it('reads the external session an external-session record names', async () => {
    const { session, read } = await recordedSession('external')
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, { sessionId: 'external-1' })

    expect(read().externalSessionId).toBe('external-1')
  })

  it('lets the latest external-session record win', async () => {
    const { session, read } = await recordedSession('latest-external')
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, { sessionId: 'external-1' })
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, { sessionId: 'external-2' })

    expect(read().externalSessionId).toBe('external-2')
  })

  it('ignores an external-session record whose payload is malformed', async () => {
    const { session, read } = await recordedSession('malformed-external')
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, { sessionId: 42 } as never)
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, { sessionId: '' })
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, 'external-1' as never)
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, null as never)

    expect(read().externalSessionId).toBeNull()
  })

  it('ignores the records of another plugin and the ordinary session events', async () => {
    const { session, read } = await recordedSession('other-external-records')
    appendPluginRecord(session, BINDING_RECORD, { agentId: 'vela' })
    session.append('turn/start', { turn: 1 })

    expect(read().externalSessionId).toBeNull()
  })
})

it('preserves independent latest valid values across replay and native unbinding', async () => {
  const live = await recordedSession('live')
  appendPluginRecord(live.session, BINDING_RECORD, { agentId: 'vela' })
  appendPluginRecord(live.session, EXTERNAL_SESSION_RECORD, { sessionId: 'original' })
  appendPluginRecord(live.session, BINDING_RECORD, { agentId: '' })
  appendPluginRecord(live.session, EXTERNAL_SESSION_RECORD, { sessionId: 42 } as never)
  expect(live.read()).toEqual({ agentId: 'vela', externalSessionId: 'original' })
  const replay = await recordedSession('replay', await live.session.readEvents())
  expect(replay.read()).toEqual(live.read())
  for (const { session } of [live, replay]) {
    appendPluginRecord(session, BINDING_RECORD, { agentId: null })
    appendPluginRecord(session, EXTERNAL_SESSION_RECORD, { sessionId: 'later' })
  }
  expect(replay.read()).toEqual({ agentId: null, externalSessionId: 'later' })
  expect(replay.read()).toEqual(live.read())
})
