/**
 * Tests for the turn owner that runs one Session's turns on an external ACP
 * agent, driven end to end against a local mock agent that speaks ACP over
 * Streamable HTTP.
 */

import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentTurnContext, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionEventType } from '@deepseek-ai/dsh-session'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { AcpSessionOwner } from '../src/session-owner.ts'
import { AcpTurnOwner } from '../src/turn-owner.ts'
import { EXTERNAL_SESSION_RECORD } from '../src/records.ts'
import { startMockAcpServer, type MockAcpServer } from './mock-acp-http-server.ts'
import { stubAgent } from './session.ts'

/** Build one user message the turn owner claims. */
function userMessage(text: string): UserMessage {
  return {
    id: MessageId(`user-${text}`),
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  }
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

/** One turn owner wired to the mock endpoint. */
interface TurnHarness {
  /** The context the owner dispatches its agent events through. */
  readonly ctx: Context
  /** The agent whose session records the turn. */
  readonly agent: Agent
  /** The turn owner under test. */
  readonly turnOwner: AcpTurnOwner
  /** The live assistant-stream frames the owner published. */
  readonly frames: AssistantStreamFrame[]
  /** The errors the owner reported. */
  readonly errors: unknown[]
}

/**
 * Wire one turn owner to the mock endpoint.
 * @param server - the mock endpoint.
 * @returns the wired harness.
 */
async function makeTurnHarness(server: MockAcpServer): Promise<TurnHarness> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  const agent = await stubAgent(ctx, 'turn-owner')
  const frames: AssistantStreamFrame[] = []
  const errors: unknown[] = []
  ctx.on('agent/assistant-stream', ({ frame }) => { frames.push(frame) })
  ctx.on('agent/error', ({ error }) => { errors.push(error) })
  const owner = new AcpSessionOwner({
    endpoint: server.url,
    headers: {},
    permission: 'reject',
    session: agent.session,
    externalSessionId: undefined,
    cwd: '/workspace',
    onClosed: () => { turnOwner?.transportClosed() },
  })
  const turnOwner = new AcpTurnOwner({
    ctx,
    agent,
    owner,
    provider: 'vela',
    model: 'vela-model',
  })
  onTestFinished(() => { owner.close() })
  return { ctx, agent, turnOwner, frames, errors }
}

/**
 * Build one turn context over the claimed input.
 * @param agent - the agent whose turn runs.
 * @param signal - the cancellation signal of the turn.
 * @param messages - the claimed input.
 * @returns the turn context.
 */
function makeTurnContext(
  agent: Agent,
  signal: AbortSignal,
  messages: readonly UserMessage[],
  turn = 1,
): AgentTurnContext {
  return {
    agent,
    turn,
    step: 1,
    signal,
    claim: () => messages,
  }
}

describe('AcpTurnOwner', () => {
  it('records one durable assistant message and one terminal turn end', async () => {
    const server = await startMockAcpServer({ text: 'external answer' })
    const { agent, turnOwner } = await makeTurnHarness(server)
    try {
      const context = makeTurnContext(agent, new AbortController().signal, [userMessage('hello')])

      await expect(turnOwner.runTurn(context)).resolves.toBe(false)

      const messages = eventsOfType(agent.session, 'assistant/message')
      expect(messages).toHaveLength(1)
      expect(messages[0]?.data.message.content).toEqual([{ type: 'text', text: 'external answer' }])
      const ends = eventsOfType(agent.session, 'turn/end')
      expect(ends).toHaveLength(1)
      expect(ends[0]?.data.reason).toEqual({ kind: 'completed' })
      expect(agent.session.snapshotEvents().map(event => event.type)).toEqual([
        'turn/start',
        'step/start',
        'user/message',
        'plugin:acp-agent/external-session',
        'assistant/message',
        'step/end',
        'turn/end',
      ])
    } finally {
      await server.close()
    }
  })

  it('publishes the streamed text as live assistant-stream frames', async () => {
    const server = await startMockAcpServer({ text: 'streamed answer' })
    const { agent, turnOwner, frames } = await makeTurnHarness(server)
    try {
      const context = makeTurnContext(agent, new AbortController().signal, [userMessage('hello')])

      await turnOwner.runTurn(context)

      expect(frames.map(frame => frame.type)).toEqual(['start', 'chunk', 'end'])
      const chunks = frames.flatMap(frame => frame.type === 'chunk' ? [frame.chunk] : [])
      expect(chunks).toEqual([{ type: 'text-delta', index: 0, text: 'streamed answer' }])
    } finally {
      await server.close()
    }
  })

  it('records the tool call the external agent reported without executing it', async () => {
    const server = await startMockAcpServer({
      toolCall: { id: 'external-call-1', title: 'read file', output: 'external tool output' },
    })
    const { agent, turnOwner } = await makeTurnHarness(server)
    try {
      const context = makeTurnContext(agent, new AbortController().signal, [userMessage('hello')])

      await turnOwner.runTurn(context)

      const calls = eventsOfType(agent.session, 'tool/call')
      const results = eventsOfType(agent.session, 'tool/result')
      expect(calls).toHaveLength(1)
      expect(calls[0]?.data.callId).toBe('external-call-1')
      expect(calls[0]?.data.name).toBe('read file')
      expect(results).toHaveLength(1)
      // The recorded result is the output the external agent reported: the
      // harness never ran a tool of its own.
      expect(results[0]?.data.message.content).toEqual([{ type: 'text', text: 'external tool output' }])
      expect(results[0]?.data.message.isError).toBe(false)
      const advertised = eventsOfType(agent.session, 'assistant/message')
        .flatMap(event => event.data.message.content)
        .find(block => block.type === 'tool-call')
      expect(advertised).toEqual({
        type: 'tool-call',
        id: 'external-call-1',
        name: 'read file',
        arguments: '{"path":"a.txt"}',
      })
    } finally {
      await server.close()
    }
  })

  it('leaves an already cancelled turn unclaimed', async () => {
    const server = await startMockAcpServer()
    const { agent, turnOwner } = await makeTurnHarness(server)
    try {
      const context = makeTurnContext(agent, AbortSignal.abort(), [userMessage('cancelled')])
      const claim = vi.spyOn(context, 'claim')
      await expect(turnOwner.runTurn(context)).rejects.toMatchObject({ name: 'AbortError' })
      expect(claim).not.toHaveBeenCalled()
      expect(agent.session.snapshotEvents()).toHaveLength(0)
      expect(server.requests).toHaveLength(0)
    } finally {
      await server.close()
    }
  })

  it('ends a cancelled turn as an aborted turn with a user cause', async () => {
    const server = await startMockAcpServer({ hang: true })
    const { agent, turnOwner, errors } = await makeTurnHarness(server)
    try {
      const controller = new AbortController()
      const context = makeTurnContext(agent, controller.signal, [userMessage('hello')])
      const running = turnOwner.runTurn(context)
      await server.promptReceived

      controller.abort()

      await expect(running).rejects.toThrow('the external turn was cancelled')
      const ends = eventsOfType(agent.session, 'turn/end')
      expect(ends).toHaveLength(1)
      expect(ends[0]?.data.reason).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
      expect(errors).toHaveLength(1)
    } finally {
      await server.close()
    }
  })

  it('ends the turn as interrupted when the transport dies mid-turn', async () => {
    const server = await startMockAcpServer({ hang: true })
    const { agent, turnOwner } = await makeTurnHarness(server)
    try {
      const context = makeTurnContext(agent, new AbortController().signal, [userMessage('hello')])
      const running = turnOwner.runTurn(context)
      await server.promptReceived

      server.kill()

      await expect(running).rejects.toThrow()
      const ends = eventsOfType(agent.session, 'turn/end')
      expect(ends).toHaveLength(1)
      expect(ends[0]?.data.reason).toEqual({ kind: 'interrupted' })
      expect(ends[0]?.data.reason).not.toEqual({ kind: 'completed' })
    } finally {
      await server.close()
    }
  })

  it('refuses a claimed input the external prompt cannot carry', async () => {
    const server = await startMockAcpServer()
    const { agent, turnOwner } = await makeTurnHarness(server)
    try {
      const image = userMessage('look')
      const context = makeTurnContext(agent, new AbortController().signal, [{
        ...image,
        content: [{
          type: 'image',
          attachment: {
            attachmentId: AttachmentId('att-1'),
            mediaType: 'image/png',
            bytes: 4,
            width: 1,
            height: 1,
          },
        }],
      }])

      await expect(turnOwner.runTurn(context)).rejects.toThrow(
        'the external agent prompt carries text blocks only, not "image"',
      )
      const ends = eventsOfType(agent.session, 'turn/end')
      expect(ends).toHaveLength(1)
      expect(ends[0]?.data.reason).toEqual({ kind: 'interrupted' })
    } finally {
      await server.close()
    }
  })

  it('reports a failure that is not an error and ends the turn without completing it', async () => {
    const server = await startMockAcpServer()
    const { agent, turnOwner } = await makeTurnHarness(server)
    const prompt = vi.spyOn(AcpSessionOwner.prototype, 'prompt').mockRejectedValue('the agent vanished')
    try {
      const context = makeTurnContext(agent, new AbortController().signal, [userMessage('hello')])

      await expect(turnOwner.runTurn(context)).rejects.toBe('the agent vanished')
      const ends = eventsOfType(agent.session, 'turn/end')
      expect(ends).toHaveLength(1)
      expect(ends[0]?.data.reason).toEqual({ kind: 'interrupted' })
    } finally {
      prompt.mockRestore()
      await server.close()
    }
  })

  it('still settles the turn when the external agent cannot be told to stop', async () => {
    const server = await startMockAcpServer({ hang: true })
    const { agent, turnOwner } = await makeTurnHarness(server)
    const cancel = vi.spyOn(AcpSessionOwner.prototype, 'cancel').mockRejectedValue(new Error('the transport is gone'))
    try {
      const controller = new AbortController()
      const context = makeTurnContext(agent, controller.signal, [userMessage('hello')])
      const running = turnOwner.runTurn(context)
      await server.promptReceived

      controller.abort()

      await expect(running).rejects.toThrow('the external turn was cancelled')
      const ends = eventsOfType(agent.session, 'turn/end')
      expect(ends).toHaveLength(1)
      expect(ends[0]?.data.reason).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
    } finally {
      cancel.mockRestore()
      await server.close()
    }
  })

  it('keeps the external session reference for the turns that follow', async () => {
    const server = await startMockAcpServer({ text: 'external answer' })
    const { agent, turnOwner, frames } = await makeTurnHarness(server)
    try {
      await turnOwner.runTurn(makeTurnContext(agent, new AbortController().signal, [userMessage('first')]))
      const second = makeTurnContext(agent, new AbortController().signal, [userMessage('second')], 2)

      await turnOwner.runTurn(second)

      expect(server.requests.map(request => request.method)).toEqual(['session/new', 'session/prompt', 'session/prompt'])
      const external = agent.session.snapshotEvents().flatMap((event) => {
        const record = pluginRecordOf(event)
        return record?.type === EXTERNAL_SESSION_RECORD ? [record] : []
      })
      expect(external).toHaveLength(1)
      expect(eventsOfType(agent.session, 'turn/end')).toHaveLength(2)
      expect(eventsOfType(agent.session, 'user/message').map(event => event.data)).toEqual([
        userMessage('first'), userMessage('second'),
      ])
      expect(frames.map(frame => frame.revision)).toEqual(frames.map((_, index) => index + 1))
      expect(new Set(frames.map(frame => frame.attemptId)).size).toBe(2)
    } finally {
      await server.close()
    }
  })
})
