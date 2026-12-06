/**
 * Regression tests for the client-side ACP event translation.
 *
 * The fixtures are synthetic ACP v1 payloads shaped like the Vela bridge's
 * wire traffic. Every test drives one translated turn and reads the durable
 * session log.
 */

import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { joinAssistantStreamText } from '@deepseek-ai/dsh-llm'
import {
  Session,
  type SessionEvent,
  type SessionEventType,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { AcpTurnInFlightError, AcpTurnTranslator, turnEndReason } from '../src/client.ts'
import {
  STOP_REASONS,
  imageChunk,
  messageChunk,
  thoughtChunk,
  toolCall,
  toolCallContentUpdate,
  toolCallProgress,
  toolCallRawOutputUpdate,
  toolCallUpdate,
  usageUpdate,
} from './fixtures/vela-acp.ts'

/** Build one detached session that receives a translated turn. */
function makeSession(id: string): Session {
  return Session.create(brandString<SessionId>(id))
}

/** Read the durable events of one type from a session log. */
function eventsOfType<T extends SessionEventType>(
  session: Session,
  type: T,
): readonly SessionEvent<T>[] {
  return session.snapshotEvents().filter(
    (event): event is SessionEvent<T> => event.type === type,
  )
}

/** Build one translator over a fresh session, with a deterministic clock. */
function makeTranslator(session: Session, frames: AssistantStreamFrame[] = []): AcpTurnTranslator {
  return new AcpTurnTranslator({
    session,
    provider: 'vela',
    model: 'vela-served-model',
    publishFrame: frame => frames.push(frame),
    now: () => 1_000,
  })
}

describe('acp client turn translation', () => {
  it('streams ACP message chunks into one ordered text stream without duplicate text', () => {
    const session = makeSession('stream')
    const frames: AssistantStreamFrame[] = []
    const translator = makeTranslator(session, frames)
    translator.begin(1, 1)

    for (const text of ['Hel', 'lo', ' world']) {
      translator.apply({ kind: 'update', update: messageChunk(text) })
    }
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    const messages = eventsOfType(session, 'assistant/message')
    expect(messages).toHaveLength(1)
    expect(messages[0]?.data.message.content).toEqual([{ type: 'text', text: 'Hello world' }])
    expect(joinAssistantStreamText(messages[0]?.data.stream ?? [])).toBe('Hello world')

    const chunks = frames.flatMap(frame => frame.type === 'chunk' ? [frame.chunk] : [])
    expect(chunks).toEqual([
      { type: 'text-delta', index: 0, text: 'Hel' },
      { type: 'text-delta', index: 0, text: 'lo' },
      { type: 'text-delta', index: 0, text: ' world' },
    ])
    expect(frames.map(frame => frame.type)).toEqual(['start', 'chunk', 'chunk', 'chunk', 'end'])
  })

  it('maps an agent thought chunk to durable reasoning content', () => {
    const session = makeSession('thought')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: thoughtChunk('weighing options') })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    const messages = eventsOfType(session, 'assistant/message')
    expect(messages[0]?.data.message.content).toEqual([{ type: 'reasoning', text: 'weighing options' }])
  })

  it('correlates tool-call start and update by the original opaque tool call id', () => {
    const session = makeSession('tool')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({
      kind: 'update',
      update: toolCall('vela-call-7', 'list files', { path: '.' }),
    })
    translator.apply({
      kind: 'update',
      update: toolCallUpdate('vela-call-7', 'completed', 'a.txt'),
    })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    const calls = eventsOfType(session, 'tool/call')
    const results = eventsOfType(session, 'tool/result')
    expect(calls).toHaveLength(1)
    expect(results).toHaveLength(1)
    expect(calls[0]?.data.callId).toBe('vela-call-7')
    expect(calls[0]?.data.name).toBe('list files')
    expect(calls[0]?.data.arguments).toBe('{"path":"."}')
    expect(results[0]?.data.message.toolCallId).toBe('vela-call-7')
    expect(results[0]?.data.message.content).toEqual([{ type: 'text', text: 'a.txt' }])
    expect(results[0]?.sourceEventSeqs).toEqual([calls[0]?.seq])

    // The durable call event follows an assistant message that advertises the
    // same call id, name, and arguments.
    const advertised = eventsOfType(session, 'assistant/message')
      .flatMap(event => event.data.message.content)
      .find(block => block.type === 'tool-call')
    expect(advertised).toEqual({
      type: 'tool-call',
      id: 'vela-call-7',
      name: 'list files',
      arguments: '{"path":"."}',
    })
    const order = session.snapshotEvents().map(event => event.type)
    expect(order.indexOf('assistant/message')).toBeLessThan(order.indexOf('tool/call'))
    expect(order.indexOf('tool/call')).toBeLessThan(order.indexOf('tool/result'))
  })

  it('records a failed tool call as an error result', () => {
    const session = makeSession('tool-failed')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: toolCall('vela-call-8', 'read file', {}) })
    translator.apply({ kind: 'update', update: toolCallUpdate('vela-call-8', 'failed') })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    const results = eventsOfType(session, 'tool/result')
    expect(results[0]?.data.message.isError).toBe(true)
    expect(results[0]?.data.error).toEqual({ name: 'AcpToolCallFailed', code: 'ACP_TOOL_CALL_FAILED' })
  })

  it('closes a tool call the external agent never finished', () => {
    const session = makeSession('tool-unfinished')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: toolCall('vela-call-9', 'read file', {}) })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    const results = eventsOfType(session, 'tool/result')
    expect(results).toHaveLength(1)
    expect(results[0]?.data.message.isError).toBe(true)
  })

  it('ignores a tool-call update that matches no reported tool call', () => {
    const session = makeSession('tool-unmatched')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({
      kind: 'update',
      update: toolCallUpdate('vela-call-absent', 'completed', 'orphan'),
    })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    expect(eventsOfType(session, 'tool/call')).toHaveLength(0)
    expect(eventsOfType(session, 'tool/result')).toHaveLength(0)
  })

  it('emits exactly one terminal event and drops signals that arrive after it', () => {
    const session = makeSession('terminal')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: messageChunk('answer') })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })
    translator.apply({ kind: 'update', update: messageChunk('late text') })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.cancelled })

    const ends = eventsOfType(session, 'turn/end')
    expect(ends).toHaveLength(1)
    expect(ends[0]?.data.reason).toEqual({ kind: 'completed' })
    expect(eventsOfType(session, 'assistant/message')).toHaveLength(1)
    expect(eventsOfType(session, 'step/end')).toHaveLength(1)
  })

  it('separates a completed turn from a cancelled one', () => {
    const completed = makeSession('completed')
    const completedTranslator = makeTranslator(completed)
    completedTranslator.begin(1, 1)
    completedTranslator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    const cancelled = makeSession('cancelled')
    const cancelledTranslator = makeTranslator(cancelled)
    cancelledTranslator.begin(1, 1)
    cancelledTranslator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.cancelled })

    expect(eventsOfType(completed, 'turn/end')[0]?.data.reason).toEqual({ kind: 'completed' })
    expect(eventsOfType(cancelled, 'turn/end')[0]?.data.reason).toEqual({
      kind: 'aborted',
      reason: { kind: 'user' },
    })
  })

  it('reports a transport disconnect before the terminal as interrupted', () => {
    const session = makeSession('disconnect')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: messageChunk('partial') })
    translator.apply({ kind: 'transport-closed' })

    const ends = eventsOfType(session, 'turn/end')
    expect(ends).toHaveLength(1)
    expect(ends[0]?.data.reason).toEqual({ kind: 'interrupted' })
    expect(ends[0]?.data.reason).not.toEqual({ kind: 'completed' })
  })

  it('reports a transport disconnect during a cancellation as cancelled', () => {
    const session = makeSession('disconnect-cancelled')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.cancel()
    translator.apply({ kind: 'transport-closed' })

    expect(eventsOfType(session, 'turn/end')[0]?.data.reason).toEqual({
      kind: 'aborted',
      reason: { kind: 'user' },
    })
  })

  it('refuses an overlapping turn on the same session', () => {
    const session = makeSession('overlap')
    const translator = makeTranslator(session)
    translator.begin(1, 1)

    expect(() => { translator.begin(2, 1) }).toThrow(AcpTurnInFlightError)
    expect(() => { translator.begin(2, 1) }).toThrow('a prompt is already in flight for this session')

    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })
    expect(() => { translator.begin(2, 2) }).not.toThrow()
    expect(eventsOfType(session, 'turn/start')).toHaveLength(2)
  })

  it('rejects a signal that arrives before a turn is open', () => {
    const session = makeSession('no-turn')
    const translator = makeTranslator(session)
    expect(() => {
      translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })
    }).toThrow('no ACP turn is in flight')
  })

  it('maps every ACP terminal reason to a durable turn-end reason', () => {
    expect(turnEndReason(STOP_REASONS.completed)).toEqual({ kind: 'completed' })
    expect(turnEndReason(STOP_REASONS.maxTokens)).toEqual({ kind: 'max-tokens' })
    expect(turnEndReason(STOP_REASONS.cancelled)).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
    expect(turnEndReason(STOP_REASONS.refusal)).toEqual({
      kind: 'error',
      error: { message: 'the external agent refused the turn', code: 'ACP_REFUSAL' },
    })
    expect(turnEndReason('max_turn_requests')).toEqual({
      kind: 'error',
      error: {
        message: 'the external agent reached its turn-request ceiling',
        code: 'ACP_MAX_TURN_REQUESTS',
      },
    })
  })

  it('reports whether one turn is open', () => {
    const session = makeSession('open-state')
    const translator = makeTranslator(session)
    expect(translator.open).toBe(false)
    translator.begin(1, 1)
    expect(translator.open).toBe(true)
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })
    expect(translator.open).toBe(false)
  })

  it('ignores updates that carry no durable DSH event', () => {
    const session = makeSession('no-event')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: usageUpdate() })
    translator.apply({ kind: 'update', update: imageChunk() })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    expect(eventsOfType(session, 'assistant/message')).toHaveLength(0)
    expect(eventsOfType(session, 'turn/end')).toHaveLength(1)
  })

  it('translates with the default clock and without a frame publisher', () => {
    const session = makeSession('defaults')
    const translator = new AcpTurnTranslator({ session, provider: 'vela', model: 'vela-served-model' })
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: messageChunk('answer') })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    const messages = eventsOfType(session, 'assistant/message')
    expect(messages[0]?.data.message.content).toEqual([{ type: 'text', text: 'answer' }])
  })

  it('keeps a tool call open while the external agent reports progress', () => {
    const session = makeSession('tool-progress')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: toolCall('vela-call-10', 'read file', {}) })
    translator.apply({ kind: 'update', update: toolCallProgress('vela-call-10', 'partial') })
    expect(eventsOfType(session, 'tool/result')).toHaveLength(0)

    translator.apply({ kind: 'update', update: toolCallUpdate('vela-call-10', 'completed', 'whole') })
    const results = eventsOfType(session, 'tool/result')
    expect(results).toHaveLength(1)
    expect(results[0]?.data.message.content).toEqual([{ type: 'text', text: 'whole' }])
  })

  it('ignores a repeated tool call start', () => {
    const session = makeSession('tool-repeated')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: toolCall('vela-call-11', 'read file', {}) })
    translator.apply({ kind: 'update', update: toolCall('vela-call-11', 'read file', {}) })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    expect(eventsOfType(session, 'tool/call')).toHaveLength(1)
    expect(eventsOfType(session, 'tool/result')).toHaveLength(1)
  })

  it('records a reported tool name and keeps a reported argument string verbatim', () => {
    const session = makeSession('tool-named')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({
      kind: 'update',
      update: toolCall('vela-call-12', 'Read file.txt', '{"path":"file.txt"}', 'read_file'),
    })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    const calls = eventsOfType(session, 'tool/call')
    expect(calls[0]?.data.name).toBe('read_file')
    expect(calls[0]?.data.arguments).toBe('{"path":"file.txt"}')
  })

  it('falls back to the reported tool title when the reported name is empty', () => {
    const session = makeSession('tool-empty-name')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: toolCall('vela-call-13', 'Read file.txt', {}, '') })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    expect(eventsOfType(session, 'tool/call')[0]?.data.name).toBe('Read file.txt')
  })

  it('records a tool call without reported input as an empty argument object', () => {
    const session = makeSession('tool-no-input')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: toolCall('vela-call-14', 'read file', undefined) })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    expect(eventsOfType(session, 'tool/call')[0]?.data.arguments).toBe('{}')
  })

  it('keeps only the text content of a reported tool result', () => {
    const session = makeSession('tool-content')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: toolCall('vela-call-15', 'read file', {}) })
    translator.apply({
      kind: 'update',
      update: toolCallContentUpdate('vela-call-15', 'completed', [
        { type: 'diff', path: '/tmp/a.txt', newText: 'new' },
        { type: 'terminal', terminalId: 'terminal-1' },
        { type: 'content', content: { type: 'image', data: 'AAAA', mimeType: 'image/png' } },
        { type: 'content', content: { type: 'text', text: 'body' } },
      ]),
    })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    const results = eventsOfType(session, 'tool/result')
    expect(results[0]?.data.message.content).toEqual([{ type: 'text', text: 'body' }])
  })

  it('keeps a tool output that the harness reports only as raw output', () => {
    const session = makeSession('tool-raw-output')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: toolCall('vela-call-16', 'bash: cmd: ls', { cmd: 'ls' }) })
    translator.apply({
      kind: 'update',
      update: toolCallRawOutputUpdate('vela-call-16', 'completed', { stdout: 'a.txt', exitCode: 0 }),
    })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    const results = eventsOfType(session, 'tool/result')
    expect(results[0]?.data.message.content).toEqual([
      { type: 'text', text: '{"stdout":"a.txt","exitCode":0}' },
    ])
  })

  it('keeps a raw tool output that is already text', () => {
    const session = makeSession('tool-raw-text')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: toolCall('vela-call-17', 'bash: cmd: ls', { cmd: 'ls' }) })
    translator.apply({
      kind: 'update',
      update: toolCallRawOutputUpdate('vela-call-17', 'completed', 'a.txt\nb.txt'),
    })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    const results = eventsOfType(session, 'tool/result')
    expect(results[0]?.data.message.content).toEqual([{ type: 'text', text: 'a.txt\nb.txt' }])
  })

  it('translates the recorded Vela turn shape', () => {
    const session = makeSession('vela-turn')
    const translator = makeTranslator(session)
    translator.begin(1, 1)
    translator.apply({ kind: 'update', update: messageChunk('Listing') })
    translator.apply({
      kind: 'update',
      update: toolCall('call_7f3a91', 'bash: cmd: ls -la', { cmd: 'ls -la' }),
    })
    translator.apply({
      kind: 'update',
      update: toolCallRawOutputUpdate('call_7f3a91', 'completed', { stdout: 'a.txt\nb.txt', exitCode: 0 }),
    })
    translator.apply({ kind: 'update', update: messageChunk(' two files.') })
    translator.apply({ kind: 'prompt-result', stopReason: STOP_REASONS.completed })

    expect(session.snapshotEvents().map(event => event.type)).toEqual([
      'turn/start',
      'step/start',
      'assistant/message',
      'tool/call',
      'tool/result',
      'assistant/message',
      'step/end',
      'turn/end',
    ])
    const messages = eventsOfType(session, 'assistant/message')
    expect(messages[0]?.data.message.content).toEqual([
      { type: 'text', text: 'Listing' },
      {
        type: 'tool-call',
        id: 'call_7f3a91',
        name: 'bash: cmd: ls -la',
        arguments: '{"cmd":"ls -la"}',
      },
    ])
    expect(messages[1]?.data.message.content).toEqual([{ type: 'text', text: ' two files.' }])
    expect(eventsOfType(session, 'turn/end')[0]?.data.reason).toEqual({ kind: 'completed' })
  })
})
