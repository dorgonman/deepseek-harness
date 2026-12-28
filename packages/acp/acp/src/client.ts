/**
 * Translate ACP updates into Session events and live assistant frames.
 * The caller owns the connection, remote session and prompt admission.
 * A reported tool call records a result without running a local tool.
 *
 * @module @deepseek-ai/dsh-acp/translator
 */

import type {
  ContentBlock as AcpContentBlock,
  SessionUpdate,
  StopReason,
  ToolCall,
  ToolCallContent,
  ToolCallUpdate,
} from '@agentclientprotocol/sdk'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AgentTurnContext, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import {
  AssistantStreamAccumulator,
  BlockAssembler,
  createAssistantMessage,
  createToolResultMessage,
  HarnessError,
  type ContentBlock,
  type LlmAttemptId,
  type StreamChunk,
  type ToolCallId,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq, TurnEndReason } from '@deepseek-ai/dsh-session'

/** Block index of the assistant text block inside one translated message. */
const TEXT_BLOCK_INDEX = 0
/** Block index of the assistant reasoning block inside one translated message. */
const REASONING_BLOCK_INDEX = 1

/**
 * One inbound client-side ACP signal for the open turn.
 *
 * `update` carries one `session/update` notification payload, `prompt-result`
 * carries the `session/prompt` response, and `transport-closed` reports that
 * the connection ended before the prompt produced a response.
 */
export type AcpClientSignal =
  | { readonly kind: 'update'; readonly update: SessionUpdate }
  | { readonly kind: 'prompt-result'; readonly stopReason: StopReason }
  | { readonly kind: 'transport-closed'; readonly detail?: string }

type AcpTurnErrorCode = 'ACP_TURN_IN_FLIGHT' | 'ACP_TURN_NOT_OPEN'

/** The caller requested a transition the current turn state does not allow. */
export class AcpTurnError extends HarnessError {
  override readonly code: AcpTurnErrorCode

  constructor(message: string, code: AcpTurnErrorCode) {
    super(message, code)
    this.name = 'AcpTurnError'
    this.code = code
  }
}

/**
 * Raised when a second turn is admitted on a session that already has one in
 * flight. The message matches the guard the ACP server session applies to its
 * own prompts.
 */
export class AcpTurnInFlightError extends AcpTurnError {
  constructor() {
    super('a prompt is already in flight for this session', 'ACP_TURN_IN_FLIGHT')
    this.name = 'AcpTurnInFlightError'
  }
}

/** Inputs that identify a translated turn, its provider route, and its model. */
export interface AcpTurnTranslatorOptions {
  /** Durable session that receives the translated events. */
  readonly session: Session
  /** Provider route recorded on the translated assistant messages. */
  readonly provider: string
  /** Model id recorded on the translated assistant messages. */
  readonly model: string
  /** Publishes one process-local assistant-stream frame. */
  readonly publishFrame?: (frame: AssistantStreamFrame) => void
  /** Clock used for the durable stream timestamps. */
  readonly now?: () => number
}

/** One advertised ACP tool call and its durable lifecycle state. */
interface TranslatedToolCall {
  /** The opaque ACP tool call id, exactly as the external agent reported it. */
  readonly id: string
  /** The opaque ACP tool call id, branded for the durable vocabulary. */
  readonly callId: ToolCallId
  /** The tool name recorded on the durable call and result events. */
  readonly name: string
  /** The JSON argument string recorded on the durable call event. */
  readonly arguments: string
  /** The seq of the committed `tool/call` event. */
  readonly seq: SessionSeq
  /** The latest tool content the external agent reported for the call. */
  content: ContentBlock[]
}

/**
 * One external ACP session's translated turn.
 *
 * The translator owns the session's single in-flight turn: a second turn is
 * refused while the first one has not reached its terminal event, so one
 * session never carries two overlapping turns. The terminal event is emitted
 * exactly once, and signals that arrive after it are dropped.
 */
export class AcpTurnTranslator {
  private readonly session: Session
  private readonly provider: string
  private readonly model: string
  private readonly publishFrame: ((frame: AssistantStreamFrame) => void) | undefined
  private readonly now: () => number
  private readonly tools = new Map<string, TranslatedToolCall>()
  private state: 'idle' | 'open' | 'settled' = 'idle'
  private turn = 0
  private step = 0
  private attemptCounter: number
  private revision = 0
  private attemptId: LlmAttemptId | undefined
  private chunkCount = 0
  private accumulator = new AssistantStreamAccumulator()
  private assembler = new BlockAssembler()
  private cancelRequested = false

  /**
   * @param options - the session, provider route, model id, optional frame
   * publisher, and clock.
   */
  constructor(options: AcpTurnTranslatorOptions) {
    this.session = options.session
    this.attemptCounter = options.session.firstLiveSeq
    this.provider = options.provider
    this.model = options.model
    this.publishFrame = options.publishFrame
    this.now = options.now ?? (() => Date.now())
  }

  /** Whether one turn is currently open on the session. */
  get open(): boolean {
    return this.state === 'open'
  }

  /**
   * Open one turn and its single step on the session.
   * @param turn - durable turn number that owns the turn.
   * @param step - durable step number that owns the turn's tool lifecycle.
   * @param input - optional inbox claim. The step consumes the claim and records its messages.
   * @returns messages in the order submitted to the external agent.
   * @throws {AcpTurnInFlightError} when a turn is already in flight.
   */
  begin(turn: number, step: number, input?: Pick<AgentTurnContext, 'claim'>): readonly UserMessage[] {
    if (this.state === 'open') throw new AcpTurnInFlightError()
    this.session.append('turn/start', { turn })
    this.state = 'open'
    this.turn = turn
    this.step = step
    this.cancelRequested = false
    this.tools.clear()
    this.resetAttempt()
    // step/start settles pending inbox claims. Capture input before that event.
    let messages: readonly UserMessage[]
    try {
      messages = input?.claim() ?? []
    } catch (error: unknown) {
      this.state = 'settled'
      this.session.append('turn/end', { turn, reason: { kind: 'interrupted' } })
      throw error
    }
    this.session.append('step/start', { turn, step })
    for (const message of messages) this.session.append('user/message', message, { surfaceOp: 'append' })
    return messages
  }

  /**
   * Record that DSH asked the external agent to cancel the open turn. The
   * harness's own cancellation method still owns the terminal acknowledgement;
   * this only records the intent so a transport that dies during the
   * cancellation is reported as cancelled rather than interrupted.
   */
  cancel(): void {
    this.cancelRequested = true
  }

  /**
   * Apply one inbound ACP signal to the open turn.
   *
   * A signal that arrives after the terminal event is dropped: the turn is
   * closed, and a late update must not reopen it.
   * @param signal - the inbound signal.
   * @throws {AcpTurnError} when no turn is open.
   */
  apply(signal: AcpClientSignal): void {
    if (this.state === 'settled') return
    if (this.state !== 'open') throw new AcpTurnError('no ACP turn is in flight', 'ACP_TURN_NOT_OPEN')
    switch (signal.kind) {
      case 'update':
        this.applyUpdate(signal.update)
        return
      case 'prompt-result':
        this.settle(turnEndReason(signal.stopReason))
        return
      case 'transport-closed':
        this.settle(this.cancelRequested
          ? { kind: 'aborted', reason: { kind: 'user' } }
          : { kind: 'interrupted' })
        return
    }
  }

  /** Route one `session/update` payload to its durable translation. */
  private applyUpdate(update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        this.pushContent(update.content, 'text-delta', TEXT_BLOCK_INDEX)
        return
      case 'agent_thought_chunk':
        this.pushContent(update.content, 'reasoning-delta', REASONING_BLOCK_INDEX)
        return
      case 'tool_call':
        this.startToolCall(update)
        return
      case 'tool_call_update':
        this.updateToolCall(update)
        return
      // Plans, modes, usage, and compaction carry no DSH event in this slice.
      default:
        return
    }
  }

  /** Fold one ACP content block into the current assistant attempt. */
  private pushContent(
    content: AcpContentBlock,
    chunkType: 'text-delta' | 'reasoning-delta',
    index: number,
  ): void {
    if (content.type !== 'text' || content.text.length === 0) return
    const chunk: StreamChunk = chunkType === 'text-delta'
      ? { type: 'text-delta', index, text: content.text }
      : { type: 'reasoning-delta', index, text: content.text }
    this.openAttempt()
    const timed = this.accumulator.push({ time: this.now(), chunk })
    this.assembler.push(timed.chunk)
    this.publish({
      type: 'chunk',
      attemptId: this.attemptId as LlmAttemptId,
      revision: this.nextRevision(),
      index: this.chunkCount,
      time: timed.time,
      chunk: timed.chunk,
    })
    this.chunkCount += 1
  }

  /** Advertise and start one tool call reported by the external agent. */
  private startToolCall(update: ToolCall): void {
    if (this.tools.has(update.toolCallId)) return
    const name = toolCallName(update)
    const args = toolCallArguments(update.rawInput)
    const callId = brandString<ToolCallId>(update.toolCallId)
    // The durable call event must follow an assistant message that advertises
    // the same call id, name, and arguments.
    this.commitAssistantMessage([{ type: 'tool-call', id: callId, name, arguments: args }])
    const call = this.session.append('tool/call', {
      turn: this.turn,
      step: this.step,
      callId,
      name,
      arguments: args,
    })
    this.tools.set(update.toolCallId, {
      id: update.toolCallId,
      callId,
      name,
      arguments: args,
      seq: call.seq,
      content: [],
    })
  }

  /** Fold one tool-call update into the open tool lifecycle. */
  private updateToolCall(update: ToolCallUpdate): void {
    const pending = this.tools.get(update.toolCallId)
    if (pending === undefined) return
    const content = toolResultContent(update.content, update.rawOutput)
    if (content.length > 0) pending.content = content
    if (update.status === 'completed' || update.status === 'failed') {
      this.settleToolCall(pending, update.status === 'failed')
    }
  }

  /** Commit one durable tool result and close that tool's lifecycle. */
  private settleToolCall(call: TranslatedToolCall, isError: boolean): void {
    this.tools.delete(call.id)
    this.session.append('tool/result', {
      turn: this.turn,
      step: this.step,
      message: createToolResultMessage({ callId: call.callId, content: call.content, isError }),
      ...isError ? { error: { name: 'AcpToolCallFailed', code: 'ACP_TOOL_CALL_FAILED' } } : {},
    }, {
      surfaceOp: 'append',
      sourceEventSeqs: [call.seq],
    })
  }

  /**
   * Commit the pending assistant message, close the step, and emit the single
   * terminal turn event.
   */
  private settle(reason: TurnEndReason): void {
    // A tool call the external agent never finished is closed as failed: a
    // turn may not end with an unresolved tool lifecycle.
    for (const call of [...this.tools.values()]) {
      this.settleToolCall(call, true)
    }
    this.commitAssistantMessage([])
    this.session.append('step/end', { turn: this.turn, step: this.step })
    this.session.append('turn/end', { turn: this.turn, reason })
    this.state = 'settled'
  }

  /**
   * Commit the pending assistant content and any advertised tool call as one
   * durable assistant message.
   * @param extra - the content blocks that follow the streamed content.
   * @returns the committed event seq, or undefined when there was nothing to
   * commit.
   */
  private commitAssistantMessage(extra: readonly ContentBlock[]): SessionSeq | undefined {
    const blocks = [...this.assembler.blocks(), ...extra]
    const stream = [...this.accumulator.snapshot()]
    if (blocks.length === 0) {
      this.resetAttempt()
      return undefined
    }
    this.openAttempt()
    const committed = this.session.append('assistant/message', {
      turn: this.turn,
      step: this.step,
      message: createAssistantMessage({
        content: blocks,
        source: { provider: this.provider, model: this.model },
      }),
      stream,
    }, { surfaceOp: 'append' })
    this.publish({
      type: 'end',
      attemptId: this.attemptId as LlmAttemptId,
      revision: this.nextRevision(),
      index: this.chunkCount,
      outcome: { kind: 'committed', eventType: 'assistant/message', seq: committed.seq },
    })
    this.resetAttempt()
    return committed.seq
  }

  /** Open the attempt that carries the next streamed chunk or message. */
  private openAttempt(): void {
    if (this.attemptId !== undefined) return
    this.attemptCounter += 1
    this.attemptId = brandString<LlmAttemptId>(`${this.session.id}:${this.attemptCounter}`)
    this.chunkCount = 0
    this.publish({
      type: 'start',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      turn: this.turn,
      step: this.step,
    })
  }

  /** Start the next attempt's stream state. */
  private resetAttempt(): void {
    this.attemptId = undefined
    this.chunkCount = 0
    this.accumulator = new AssistantStreamAccumulator()
    this.assembler = new BlockAssembler()
  }

  /** Allocate the next monotone frame revision. */
  private nextRevision(): number {
    this.revision += 1
    return this.revision
  }

  /** Publish one live frame when the caller owns a publisher. */
  private publish(frame: AssistantStreamFrame): void {
    this.publishFrame?.(frame)
  }
}

/**
 * Map one ACP terminal reason to the durable turn-end vocabulary.
 *
 * `cancelled` is the only distinct cancelled state: it maps to an aborted
 * turn with a user cause, so it never reads as a completed turn. DSH has no
 * refusal or turn-request-ceiling turn-end kind, so both are recorded as an
 * error whose code carries the exact wire reason.
 * @param reason - the terminal reason from the `session/prompt` response.
 * @returns the durable turn-end reason.
 */
export function turnEndReason(reason: StopReason): TurnEndReason {
  switch (reason) {
    case 'end_turn':
      return { kind: 'completed' }
    case 'max_tokens':
      return { kind: 'max-tokens' }
    case 'cancelled':
      return { kind: 'aborted', reason: { kind: 'user' } }
    case 'refusal':
      return {
        kind: 'error',
        error: { message: 'the external agent refused the turn', code: 'ACP_REFUSAL' },
      }
    case 'max_turn_requests':
      return {
        kind: 'error',
        error: { message: 'the external agent reached its turn-request ceiling', code: 'ACP_MAX_TURN_REQUESTS' },
      }
    // ACP StopReason is a closed wire union, but a future SDK could add a
    // variant; an unknown terminal reason is never reported as completed.
    /* v8 ignore next 2 -- the installed SDK has no further stop reason. */
    default:
      return { kind: 'error', error: { message: 'the external agent ended the turn with an unknown reason', code: 'ACP_UNKNOWN_STOP_REASON' } }
  }
}

/**
 * Resolve the durable tool name of one reported tool call.
 * @param call - the reported tool call.
 * @returns the tool name, preferring the reported name over the display title.
 */
function toolCallName(call: { readonly title: string; readonly name?: string | null }): string {
  const reported = call.name
  if (typeof reported === 'string' && reported.length > 0) return reported
  return call.title
}

/**
 * Resolve the durable argument string of one reported tool call.
 * @param rawInput - the reported raw input.
 * @returns the JSON argument string; a reported string is kept verbatim.
 */
function toolCallArguments(rawInput: unknown): string {
  if (rawInput === undefined || rawInput === null) return '{}'
  if (typeof rawInput === 'string') return rawInput
  return JSON.stringify(rawInput)
}

/**
 * Map reported tool content into durable content blocks.
 *
 * Only text content maps: ACP image, audio, and resource blocks need the
 * attachment store, and ACP diff and terminal blocks have no durable
 * equivalent. Raw output supplies one text block when no text was reported.
 * @param content - the reported tool content.
 * @param rawOutput - the reported raw tool output.
 * @returns the durable content blocks, in order.
 */
function toolResultContent(
  content: readonly ToolCallContent[] | null | undefined,
  rawOutput: unknown,
): ContentBlock[] {
  const blocks: ContentBlock[] = []
  for (const item of content ?? []) {
    if (item.type !== 'content') continue
    if (item.content.type !== 'text') continue
    blocks.push({ type: 'text', text: item.content.text })
  }
  if (blocks.length > 0) return blocks
  if (rawOutput === undefined || rawOutput === null) return blocks
  blocks.push({
    type: 'text',
    text: typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput),
  })
  return blocks
}
