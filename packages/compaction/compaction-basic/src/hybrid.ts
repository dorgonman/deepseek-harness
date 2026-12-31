/**
 * Hybrid summarizes priced transcript chunks on a fixed route or a passively observed resident.
 * Planning and dispatch share one split allowance. A checkpoint requires every leaf to succeed.
 *
 * @module @deepseek-ai/dsh-compaction-basic/hybrid
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import { BlockAssembler, HarnessError, LlmAttemptId, LlmError } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock, GenerateOptions, LlmRequestAdmission, RequestMessage, RequestUserInput, ResidentCallBinding, TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { estimateContent, ROLE_OVERHEAD } from '@deepseek-ai/dsh-token-meter/estimate'
import { resolveTargetPolicy } from './config.ts'
import { projectToolOutcomes } from './outcomes.ts'
import { HYBRID_INSTRUCTION } from './summarizer.ts'
import type { SummarizationInput, SummaryResult } from './summarizer.ts'
import type { BasicCompactionConfig, ResolvedTargetPolicy } from './types.ts'
import { checkpointIndex, INDEX_PREFIX, recallProjection, type RecallState } from './recall-index.ts'
import { recallTool } from './recall.ts'

const INSTRUCTION_MESSAGE: RequestUserInput = deepFreeze({
  role: 'user',
  content: [{ type: 'text', text: HYBRID_INSTRUCTION }],
})

/** Hybrid only sends text as user input, which has no durable message identity. */
function requestTokens(message: RequestMessage): number {
  return estimateContent(message.content) + ROLE_OVERHEAD
}

const DEFAULT_SPLIT_BUDGET = 24

/** Planning, refused chunks and their descendants share this allowance. */
class SplitBudget {
  private consumed = 0

  constructor(readonly limit: number = DEFAULT_SPLIT_BUDGET) {}

  /** Units left before the invocation must fail closed. */
  get remaining(): number {
    return this.limit - this.consumed
  }

  /** Take one unit; false when the invocation has already split `limit` times. */
  consume(): boolean {
    if (this.consumed >= this.limit) return false
    this.consumed += 1
    return true
  }
}

/**
 * Exact dispatch counters for one compaction invocation.
 *
 * The counters live at the real dispatch site rather than on per-leaf records,
 * so refused parents, a successful left child followed by a failed right
 * child, and a transport retry that ultimately fails are all counted.
 */
class DispatchAccounting {
  /** One invocation, including planned chunks that fail before admission. */
  readonly summaryId = randomUUID()
  /** Provider dispatches actually started; a transport retry is a second dispatch. */
  dispatches = 0
  /** Leaves that returned complete, nonempty summary text. */
  successfulLeaves = 0
  /** Subset of splits triggered by incomplete output, not input refusal. */
  truncationSplits = 0
}

type DispatchDecision = 'leaf' | 'split' | 'retry' | 'stop' | 'split_limit' | 'truncation_limit'
  | 'unsplittable' | 'resident_one_shot' | 'retry_failed' | 'cancelled'

type AdmissionObservers = Map<LlmAttemptId, (receipt: LlmRequestAdmission) => void>

// Observations can be emitted by other plugins. Never log arbitrary correlation strings.
function isDispatchId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

function tokenCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** One stream call, including a refusal with no generation or a failure before pricing. */
class DispatchTrace {
  private admissions = 0
  private admission?: {
    requestId: string
    verdict: LlmRequestAdmission['verdict']
    admissionMs: number
    pricedInputTokens: number | undefined
  }
  private elapsedMs = 0
  private finish?: string
  private usage: TokenUsage | undefined

  constructor(private readonly ctx: Context, private readonly ids: {
    summaryId: string
    dispatch: number
    attemptId: LlmAttemptId
    parentAttemptId: LlmAttemptId | undefined
    retry: boolean
  }) {}

  async collect(options: GenerateOptions, observers: AdmissionObservers): Promise<BlockAssembler> {
    const assembler = new BlockAssembler()
    const { sessionId } = options
    const started = performance.now()
    observers.set(this.ids.attemptId, (receipt) => {
      if (receipt.sessionId !== sessionId) return
      this.admissions++
      const { requestId, verdict } = receipt
      if (!isDispatchId(requestId) || !['accepted', 'refused', 'unverified'].includes(verdict)) return
      this.admission = {
        requestId, verdict, admissionMs: Math.round(performance.now() - started),
        pricedInputTokens: tokenCount(receipt.price?.inputTokens),
      }
    })
    try {
      for await (const chunk of this.ctx.llm.stream(options, this.ids.attemptId)) {
        assembler.push(chunk)
        if (chunk.type === 'finish') {
          const { kind } = chunk.reason
          this.finish = ['stop', 'tool-calls', 'max-tokens', 'aborted', 'error'].includes(kind) ? kind : 'other'
        }
      }
      return assembler
    } finally {
      this.elapsedMs = Math.round(performance.now() - started)
      this.usage = assembler.usage
      observers.delete(this.ids.attemptId)
    }
  }

  get aborted(): boolean {
    return this.finish === 'aborted'
  }

  classify(error: unknown): ChunkFailureKind {
    // The adapter boundary preserves the abort finish even if it loses the AbortError name.
    const kind = classifyChunkFailure(error)
    return this.aborted && kind === 'unknown' ? 'cancelled' : kind
  }

  report(outcome: ChunkFailureKind | 'success' | 'empty', decision: DispatchDecision): void {
    try {
      this.ctx.logger.debug('compaction: hybrid dispatch result ' + JSON.stringify({
        ...this.ids, admissions: this.admissions, ...this.admissions === 1 ? this.admission : {},
        elapsedMs: this.elapsedMs, finish: this.finish, outcome, decision,
        outputTokens: tokenCount(this.usage?.outputTokens), cacheReadTokens: tokenCount(this.usage?.cacheReadTokens),
      }))
    } catch (_logError) {
      // Diagnostics cannot turn a delivered summary into a failed dispatch or trigger a retry.
    }
  }
}

/** Classified kind of a chunk dispatch failure. */
export type ChunkFailureKind =
  | 'context_refusal'
  | 'output_truncated'
  | 'transport_error'
  | 'auth_error'
  | 'cancelled'
  | 'unknown'

/**
 * Typed terminal failure for a chunk that still cannot be dispatched after
 * every split the invocation-wide budget allows. It carries the accounting
 * observed up to that dispatch, so a caller sees how much work was consumed
 * before fail-closed handling.
 */
export class ChunkIrresolvableError extends HarnessError {
  /**
   * @param failureKind - refusal or truncation classification that survived splitting.
   * @param messageCount - message count of the chunk no further split could rescue.
   * @param dispatchAttempts - provider dispatches consumed by the whole invocation.
   * @param splitBudget - total splits this invocation was allowed to perform.
   */
  constructor(
    readonly failureKind: ChunkFailureKind,
    readonly messageCount: number,
    readonly dispatchAttempts: number,
    readonly splitBudget: number,
  ) {
    super(
      'hybrid compaction: chunk irresolvable after exhausting the shared split budget'
      + ` (${failureKind}; ${messageCount} message(s); ${dispatchAttempts} dispatch attempt(s); `
      + `${splitBudget} split(s) allowed)`,
      'CHUNK_IRRESOLVABLE',
    )
  }
}

/**
 * Typed terminal failure for projected compaction content that cannot be
 * planned into chunks within the summarizer input budget, even after the
 * allowed splits. It is distinct from having no eligible resident route.
 */
export class CompactionPlanError extends HarnessError {
  /** @param message - actionable description of the unsatisfiable input budget. */
  constructor(message = 'hybrid compaction: projected input cannot be split to fit the summarizer input budget') {
    super(message, 'COMPACTION_INPUT_UNFIT')
  }
}

/**
 * Surface the exact dispatch totals on a failure without replacing the error's
 * identity, so callers can still match cancellation or terminal provider
 * failures by their original object and code.
 * @param failure - the value thrown by the compaction invocation.
 * @param accounting - counters observed when the failure escaped.
 * @param signal - cancellation reason takes precedence over a concurrent provider failure.
 * @returns the same error, annotated when it is an extensible Error.
 */
function annotateDispatchFailure(failure: unknown, accounting: DispatchAccounting, signal?: AbortSignal): unknown {
  const error: unknown = signal?.aborted ? signal.reason : failure
  if (!(error instanceof Error) || accounting.dispatches === 0) return error
  if (!Object.isExtensible(error) || 'dispatchAttempts' in error) return error
  Object.defineProperty(error, 'dispatchAttempts', {
    value: accounting.dispatches,
    enumerable: false,
    configurable: true,
  })
  // A cancelled turn keeps its original surface and message; the info log
  // still reports the attempts consumed before cancellation.
  const cancelled = signal?.aborted || classifyChunkFailure(error) === 'cancelled'
  if (!cancelled && Object.getOwnPropertyDescriptor(error, 'message')?.writable === true) {
    error.message += ` [hybrid compaction: ${accounting.dispatches} dispatch attempt(s) consumed]`
  }
  return error
}

/**
 * Classify a thrown error into one of the five recognized failure categories.
 *
 * The classification is intentionally conservative: anything that is not an
 * explicit match falls through to `unknown` so callers can rethrow it safely.
 *
 * @param error - the value caught from a chunk dispatch attempt.
 * @returns the failure kind for routing decisions.
 */
export function classifyChunkFailure(error: unknown): ChunkFailureKind {
  if (error instanceof Error && error.name === 'AbortError') return 'cancelled'
  if (!(error instanceof HarnessError)) return 'unknown'
  switch (error.code) {
    case 'AUTH':
    case 'UNAUTHORIZED':
    case 'FORBIDDEN':
    case 'INVALID_CREDENTIAL':
      return 'auth_error'
    case 'ABORTED': return 'cancelled'
    case 'CONTEXT_WINDOW_EXCEEDED': return 'context_refusal'
    case 'TRANSPORT': return 'transport_error'
    case 'MAX_TOKENS': return 'output_truncated'
    default: return 'unknown'
  }
}

/**
 * Token-meter estimate one chunk may use inside the summarizer window, priced
 * by the route's measured render factor and provider context safety margin.
 * @param window - summarizer window in provider tokens.
 * @param maxTokens - completion cap reserved inside that window.
 * @param policy - resolved summarizer policy carrying the route price.
 * @returns estimated input tokens one chunk may use; zero when nothing fits.
 */
export function summarizerInputBudget(
  window: number,
  maxTokens: number,
  policy: Pick<ResolvedTargetPolicy, 'summarizerInputPriceFactor' | 'summarizerContextSafetyTokens'>,
): number {
  const usable = window - maxTokens - policy.summarizerContextSafetyTokens
  if (usable <= 0) return 0
  return Math.floor(usable / policy.summarizerInputPriceFactor)
}

/** Map a terminal finish to the fail-closed error the Basic engine expects. */
function finishError(assembler: BlockAssembler): Error | undefined {
  const finish = assembler.finish
  switch (finish.kind) {
    case 'error':
    case 'aborted':
      return LlmError.fromFailure(finish.failure)
    case 'max-tokens':
      return new HarnessError('summarization truncated at the token cap (incomplete checkpoint)', 'MAX_TOKENS')
    default:
      return undefined
  }
}

/**
 * Split the replayed surface into turn-aligned message groups.
 * A user message starts a new turn; the returned groups never split a turn.
 * @param messages - replayed conversation prefix in surface order.
 * @returns contiguous groups that each begin with a user message when possible.
 */
export function turnGroups(messages: readonly RequestMessage[]): RequestMessage[][] {
  const groups: RequestMessage[][] = []
  for (const message of messages) {
    if (message.role === 'user' || groups.length === 0) {
      groups.push([message])
    } else {
      const last = groups[groups.length - 1]
      if (last !== undefined) last.push(message)
    }
  }
  return groups
}

interface SummaryTarget {
  provider: string
  model: string
  binding?: ResidentCallBinding
  selection?: { node: string; reason: 'pinned-node' | 'first-eligible' }
  window?: number
  plan?: { chunks: RequestMessage[][]; splitBudget: SplitBudget }
}

// Rebuild reference blocks from trusted session links. Never ask the model to transcribe old indexes.
function withoutPriorIndex(input: SummarizationInput): SummarizationInput {
  const messages = input.messages.map((message) => {
    if (message.role !== 'user' || message.source?.kind !== 'compact-checkpoint') return message
    const block = message.content.at(-2)
    if (block?.type !== 'text' || !block.text.startsWith(INDEX_PREFIX)) return message
    return { ...message, content: message.content.filter(item => item !== block) }
  })
  return { ...input, messages }
}

/** Summarizes turn-aligned chunks and commits a checkpoint after every required call succeeds. */
export default class HybridCompactionEngine extends BasicCompactionEngine {
  private readonly recall?: Promise<ProjectionHandle<RecallState>>
  private readonly observers: AdmissionObservers = new Map()

  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    super(ctx, { ...config, pressureBackoffSteps: config.pressureBackoffSteps ?? 4 })
    // One listener for the engine. Retries reuse the attempt ID but never overlap.
    this.ctx.on('llm/request-admission', (receipt) => {
      if (receipt.purpose !== 'compaction' || receipt.attemptId === undefined) return
      this.observers.get(receipt.attemptId)?.(receipt)
    })
    if (this.config.toolRecall) {
      this.recall = this.ctx.sessionProjections.register(recallProjection)
      const tool = recallTool(this.recall)
      this.ctx.inject(['tools'], (scope) => { scope.tools.register(tool) })
    }
  }

  protected override async [Service.init](): Promise<void> {
    await Promise.all([super[Service.init](), this.recall])
  }

  /** Hybrid projects outcomes for the summary only, including on failed selection. */
  protected override get chunked(): boolean {
    return true
  }

  /**
   * Pack projected turn groups into dispatches that fit the summarizer budget,
   * line-splitting an otherwise oversized rendered transcript with the same
   * split rules as dispatch. Returns `undefined` when the content cannot be
   * planned to fit within the shared split budget.
   * @param messages - projected conversation messages in surface order.
   * @param budget - estimated input tokens available per dispatch, including the instruction.
   * @param instructionTokens - the instruction's estimated tokens.
   * @param splitBudget - invocation-wide split allowance to consume.
   * @returns planned chunks, or `undefined` when no content can fit.
   */
  private planChunks(
    messages: readonly RequestMessage[],
    budget: number,
    instructionTokens: number,
    splitBudget: SplitBudget,
  ): RequestMessage[][] | undefined {
    if (budget <= instructionTokens) return undefined
    const maxChunkBody = budget - instructionTokens
    const chunks: RequestMessage[][] = []
    let current: RequestMessage[] = []
    let currentTokens = 0

    const splitToFit = (message: RequestMessage, tokens: number): RequestMessage[] | undefined => {
      if (tokens <= maxChunkBody) return [message]
      const parts = splitChunk([message])
      if (parts === undefined) return undefined
      if (!splitBudget.consume()) return undefined
      const pieces: RequestMessage[] = []
      for (const side of parts) {
        const only = side[0]
        if (only === undefined) return undefined
        const fitted = splitToFit(only, requestTokens(only))
        if (fitted === undefined) return undefined
        pieces.push(...fitted)
      }
      return pieces
    }

    // A system prefix is not an independent turn. Keep it with the first
    // exchange when they fit, so a refusal cannot retry just the prefix.
    const groups = turnGroups(messages)
    const [prefix, firstTurn] = groups
    if (prefix?.every(message => message.role === 'system') && firstTurn !== undefined) {
      const initial = renderTranscript([...prefix, ...firstTurn])
      const tokens = requestTokens(initial)
      if (tokens <= maxChunkBody) {
        current.push(initial)
        currentTokens = tokens
        groups.splice(0, 2)
      }
    }
    for (const group of groups) {
      const rendered = renderTranscript(group)
      const tokens = requestTokens(rendered)
      if (instructionTokens + currentTokens + tokens <= budget) {
        current.push(rendered)
        currentTokens += tokens
        continue
      }
      if (tokens <= maxChunkBody) {
        if (current.length > 0) chunks.push(current)
        current = [rendered]
        currentTokens = tokens
        continue
      }
      if (current.length > 0) {
        chunks.push(current)
        current = []
        currentTokens = 0
      }
      const pieces = splitToFit(rendered, tokens)
      if (pieces === undefined) return undefined
      for (const piece of pieces) chunks.push([piece])
    }
    if (current.length > 0) chunks.push(current)
    return chunks.length === 0 ? undefined : chunks
  }

  private async selectTarget(input: SummarizationInput, agent: Agent, signal?: AbortSignal): Promise<SummaryTarget | undefined> {
    const config = this.config
    signal?.throwIfAborted()
    if (!config.residentRoutes) {
      const conversation = await this.resolveConversationTarget(agent)
      const route = conversation === undefined ? config : resolveTargetPolicy(config, conversation)
      if (route.summarizationProvider === '') return conversation
      return { provider: route.summarizationProvider, model: route.summarizationModel }
    }
    const chat = agent.session.requestHeader()?.config ?? await this.resolveConversationTarget(agent)
    // A retired node pin must never turn into an unpinned summary request.
    if (chat && (!chat.model
      || (chat.model.includes('~') && !/^[A-Za-z0-9_-]{1,100}~[a-z][a-z0-9-]{0,62}$/.test(chat.model))
      || (chat.provider === 'kinf-litellm' && /^[A-Za-z0-9_-]+@[a-z][a-z0-9-]*$/.test(chat.model)))) {
      throw new LlmError('invalid node selector for resident compaction', 'INVALID_CONFIG')
    }
    const pin = chat?.model.split('~')[1]
    const instruction = requestTokens(INSTRUCTION_MESSAGE)
    let contentBlocked = false
    for (const route of config.residentRoutes) {
      if (pin && pin !== 'auto' && pin !== route.node) continue
      signal?.throwIfAborted()
      const { provider } = route
      const candidate = await this.ctx.llm.observeResident(provider, signal)
      signal?.throwIfAborted()
      if (!candidate) continue
      if (candidate.binding.nodeId !== route.nodeId) {
        throw new LlmError('resident node identity differs from the registered route', 'INVALID_RESPONSE')
      }
      const { model, binding, contextWindow: window } = candidate
      const policy = resolveTargetPolicy(config, { provider, model })
      const budget = summarizerInputBudget(window, policy.maxTokens, policy)
      if (candidate.maxOutput < policy.maxTokens || budget <= instruction) continue
      const splitBudget = new SplitBudget()
      const chunks = this.planChunks(input.messages, budget, instruction, splitBudget)
      if (chunks === undefined) {
        contentBlocked = true
        continue
      }
      this.ctx.logger.info(`compaction: selected eligible resident ${provider}/${model} on ${route.node} `
        + `at ${binding.hostGeneration}/${binding.residentGeneration} in configured order`)
      return {
        provider, model, binding, window, plan: { chunks, splitBudget },
        selection: {
          node: route.node,
          reason: pin && pin !== 'auto' ? 'pinned-node' : 'first-eligible',
        },
      }
    }
    if (contentBlocked) {
      throw new CompactionPlanError('resident summarizer exists but projected content cannot be planned within its input budget')
    }
    signal?.throwIfAborted()
    if (config.residentFallback === 'conversation') {
      const fallback = await this.resolveConversationTarget(agent)
      if (fallback !== undefined) {
        this.ctx.logger.info(`compaction: no eligible resident; falling back to conversation model ${fallback.provider}/${fallback.model}`)
        return { provider: fallback.provider, model: fallback.model }
      }
    }
    throw new LlmError('no eligible text resident in the allowed node scope', 'MODEL_PENDING')
  }

  protected override async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    const config = this.config
    // Price and dispatch the same excerpt. The live surface and ordinary Chat never see it.
    const clean = this.recall ? withoutPriorIndex(input) : input
    const projected = projectToolOutcomes(clean, this.ctx.get('toolResultPruner')?.config.tailChars)
    const target = await this.selectTarget(projected, agent, signal)
    signal?.throwIfAborted()
    if (target === undefined) {
      throw new HarnessError(
        'hybrid compaction: no summarization target; set summarizationProvider/summarizationModel '
        + 'or route one request first',
        'COMPACTION_TARGET_REQUIRED',
      )
    }
    const policy = resolveTargetPolicy(config, target)
    const window = target.window ?? (await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)).context?.contextWindow
    if (window === undefined) {
      throw new HarnessError(`hybrid compaction: no context capacity for ${target.provider}/${target.model}`, 'COMPACTION_CAPACITY_REQUIRED')
    }
    signal?.throwIfAborted()
    const maxTokens = policy.maxTokens
    const budget = summarizerInputBudget(window, maxTokens, policy)
    if (budget <= 0) {
      throw new CompactionPlanError(
        `hybrid compaction: ${window}-token summarizer window leaves no input budget for a ${maxTokens}-token summary`,
      )
    }
    const instructionTokens = requestTokens(INSTRUCTION_MESSAGE)
    const splitBudget = target.plan?.splitBudget ?? new SplitBudget()
    const chunks = target.plan?.chunks ?? this.planChunks(projected.messages, budget, instructionTokens, splitBudget)
    if (chunks === undefined) {
      if (projected.messages.length === 0) throw new CompactionPlanError('hybrid compaction: no messages to summarize')
      throw new CompactionPlanError()
    }

    const accounting = new DispatchAccounting()
    const rawOutput: ContentBlock[] = []
    let usage: TokenUsage | undefined
    try {
      for (const messages of chunks) {
        const dispatched = await this.dispatchChunks(
          agent, target, messages, maxTokens, budget, splitBudget, accounting, signal,
        )
        rawOutput.push(...dispatched.blocks)
        if (dispatched.usage !== undefined) usage = mergeUsage(usage, dispatched.usage)
      }
      signal?.throwIfAborted()
      const summary = rawOutput.filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
        .map(block => ({ ...block }))
      if (target.selection && target.binding) {
        const { nodeId, instance, hostGeneration, residentGeneration, servingVariantId,
          servingVariantRevision, targetConfigRevision } = target.binding
        this.ctx.logger.info('compaction: resident summary served ' + JSON.stringify({
          ...target.selection, provider: target.provider, model: target.model, nodeId, instance,
          hostGeneration, residentGeneration, servingVariantId, servingVariantRevision, targetConfigRevision,
        }))
      }
      const plannedChunks = chunks.length
      this.ctx.logger.info(`compaction: hybrid summarized ${plannedChunks} planned chunk(s), `
        + `${accounting.dispatches} total attempt(s), ${accounting.successfulLeaves} successful leaf/leaves`)
      const toolIndex = this.recall && input.shadowedSeqs
        ? checkpointIndex((await this.recall).stateOf(agent.session), input.shadowedSeqs) : undefined
      signal?.throwIfAborted()
      return {
        summary,
        ...toolIndex === undefined ? {} : { toolIndex },
        rawOutput,
        // A multi-dispatch aggregate cannot be replayed as one provider call.
        ...accounting.dispatches === 1 ? { llmStreamCall: true as const } : {},
        provider: target.provider,
        model: target.model,
        maxTokens,
        ...usage === undefined ? {} : { usage },
      }
    } catch (error: unknown) {
      // A failed compaction must still expose exactly how many dispatches it
      // consumed, including refused parents and retries that never produced a
      // chunk record.
      this.ctx.logger.info(`compaction: hybrid dispatch stopped after ${accounting.dispatches} total attempt(s), `
        + `${accounting.successfulLeaves} successful leaf/leaves, ${splitBudget.limit - splitBudget.remaining} split(s)`)
      throw annotateDispatchFailure(error, accounting, signal)
    }
  }

  /**
   * Summarize one priced chunk.
   *
   * Failure routing:
   * - `context_refusal` or `output_truncated`: split the chunk and retry each
   *   half within the invocation-wide `splitBudget`. Only output truncation
   *   also consumes `maxTruncationSplits`. Once that allowance is spent, the
   *   next truncation fails the whole summary without dispatching children.
   * - `transport_error`: re-dispatch the **same** chunk without splitting.
   *   Transport failures are not content problems; splitting on them would
   *   silently lose the second half when only the first half succeeds before
   *   the next drop.  Transport retry is a single attempt; if it fails again
   *   the latest error (not the first) is thrown so terminal AUTH/abort is
   *   preserved.
   * - `auth_error` or `cancelled`: propagate immediately without retry or
   *   split.  An authentication failure cannot be resolved by content changes,
   *   and a cancelled signal must not trigger further dispatches.
   * - `unknown`: propagate without retry or split.
   *
   * @param agent - agent whose session the auxiliary calls belong to.
   * @param target - configured summarizer route.
   * @param messages - one priced chunk of rendered turns.
   * @param maxTokens - completion cap reserved in the route window.
   * @param budget - input allowance including the instruction, also enforced on retry descendants.
   * @param splitBudget - the one split allowance shared by this compaction invocation.
   * @param accounting - exact dispatch counters shared by the whole invocation.
   * @param signal - current turn cancellation.
   * @param parentAttemptId - chunk that split to produce this child, absent on planned chunks.
   * @returns output blocks and summed usage across successful leaves.
   */
  private async dispatchChunks(
    agent: Agent,
    target: SummaryTarget,
    messages: RequestMessage[],
    maxTokens: number,
    budget: number,
    splitBudget: SplitBudget,
    accounting: DispatchAccounting,
    signal: AbortSignal | undefined,
    parentAttemptId?: LlmAttemptId,
  ): Promise<{ blocks: ContentBlock[]; usage: TokenUsage | undefined }> {
    signal?.throwIfAborted()

    const cost = messages.reduce((sum, message) => sum + requestTokens(message), requestTokens(INSTRUCTION_MESSAGE))
    if (cost > budget) throw new CompactionPlanError()
    const attemptId = LlmAttemptId(randomUUID())
    const start = (retry: boolean) => new DispatchTrace(this.ctx, {
      summaryId: accounting.summaryId, dispatch: ++accounting.dispatches, attemptId, parentAttemptId, retry,
    })
    const attempt = async (trace: DispatchTrace): Promise<{ blocks: ContentBlock[]; usage: TokenUsage | undefined }> => {
      // The identical construction is used by the first dispatch and the
      // transport retry, so the retry request is byte-for-byte the same
      // provider, model, rendered messages, cap, session, and purpose.
      const options: GenerateOptions = {
        provider: target.provider,
        model: target.model,
        messages: [...messages, INSTRUCTION_MESSAGE],
        // Tools and tool history stay off the auxiliary request: a resident
        // native route accepts message roles only, and the summary is text.
        maxTokens,
        sessionId: agent.session.id,
        purpose: 'compaction',
        ...target.binding === undefined ? {} : { residentBinding: target.binding },
        ...signal === undefined ? {} : { signal },
      }
      const assembler = await trace.collect(options, this.observers)
      const error = finishError(assembler)
      if (error !== undefined) throw error
      return { blocks: assembler.blocks(), usage: assembler.usage }
    }

    let result: { blocks: ContentBlock[]; usage: TokenUsage | undefined }
    let trace = start(false)
    try {
      result = await attempt(trace)
    } catch (error: unknown) {
      const kind = trace.classify(error)
      if ((trace.aborted || signal?.aborted) && kind !== 'cancelled') {
        trace.report(kind, 'cancelled')
        throw error
      }
      switch (kind) {
        case 'cancelled':
        case 'auth_error':
        case 'unknown':
          trace.report(kind, 'stop')
          throw error

        case 'transport_error': {
          if (target.binding) {
            // Delivery may already have consumed the one-shot quote.
            trace.report(kind, 'resident_one_shot')
            throw error
          }
          trace.report(kind, 'retry')
          trace = start(true)
          try {
            result = await attempt(trace)
          } catch (retryError: unknown) {
            trace.report(trace.classify(retryError), 'retry_failed')
            throw retryError
          }
          break
        }

        case 'context_refusal':
        case 'output_truncated': {
          if (splitBudget.remaining <= 0) {
            trace.report(kind, 'split_limit')
            throw new ChunkIrresolvableError(kind, messages.length, accounting.dispatches, splitBudget.limit)
          }
          // A short input can still exhaust the output cap. Preserve MAX_TOKENS
          // and the dispatch count rather than bisecting down to tiny excerpts.
          if (kind === 'output_truncated' && accounting.truncationSplits >= this.config.maxTruncationSplits) {
            trace.report(kind, 'truncation_limit')
            throw error
          }
          const parts = splitChunk(messages)
          if (parts === undefined) {
            trace.report(kind, 'unsplittable')
            throw error
          }
          splitBudget.consume()
          if (kind === 'output_truncated') accounting.truncationSplits += 1
          trace.report(kind, 'split')
          signal?.throwIfAborted()
          const left = await this.dispatchChunks(
            agent, target, parts[0], maxTokens, budget, splitBudget, accounting, signal, attemptId,
          )
          signal?.throwIfAborted()
          const right = await this.dispatchChunks(
            agent, target, parts[1], maxTokens, budget, splitBudget, accounting, signal, attemptId,
          )
          return {
            blocks: [...left.blocks, ...right.blocks],
            usage: right.usage === undefined ? left.usage : mergeUsage(left.usage, right.usage),
          }
        }
      }
    }

    // A successful sibling must not hide an incomplete or non-text result.
    if (result.blocks.some(block => block.type === 'image' || block.type === 'tool-call')) {
      trace.report('unknown', 'stop')
      throw new LlmError('hybrid compaction requires a text summary', 'UNSUPPORTED_CONTENT')
    }
    const textBlocks = result.blocks.filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    if (!textBlocks.some(block => block.text.trim().length > 0)) {
      trace.report('empty', 'stop')
      throw new HarnessError('hybrid compaction: leaf chunk produced no summary text', 'COMPACTION_EMPTY_SUMMARY')
    }
    trace.report('success', 'leaf')
    accounting.successfulLeaves += 1
    return result
  }
}

/**
 * Split one chunk into two smaller chunks for a retry.
 * Prefers a message boundary; a single oversized transcript is split on a line
 * boundary so a long turn can still be summarized in pieces.
 * @param messages - the chunk that a route refused or truncated.
 * @returns two smaller chunks, or undefined when no split is possible.
 */
function splitChunk(messages: RequestMessage[]): [RequestMessage[], RequestMessage[]] | undefined {
  if (messages.length >= 2) {
    const half = Math.ceil(messages.length / 2)
    return [messages.slice(0, half), messages.slice(half)]
  }
  const only = messages[0]
  if (only === undefined || only.content.length !== 1 || only.content[0]?.type !== 'text') return undefined
  const text = only.content[0].text
  if (text.length < 2_000) return undefined
  const cut = text.lastIndexOf('\n', Math.floor(text.length / 2))
  let at = cut > text.length / 4 ? cut : Math.floor(text.length / 2)
  // Keep a supplementary character intact when no newline is near the midpoint.
  if (text.charCodeAt(at) >= 0xdc00 && text.charCodeAt(at) <= 0xdfff) at -= 1
  return [
    [{ role: 'user', content: [{ type: 'text', text: text.slice(0, at) }] }],
    [{ role: 'user', content: [{ type: 'text', text: text.slice(at) }] }],
  ]
}

/**
 * Render one turn as a single user message with plain text only.
 * A resident native route accepts message roles but not tool calls or tool
 * results as structured content, so the region is replayed as a transcript.
 * @param messages - one turn-aligned group of the replayed surface.
 * @returns a user message whose text is the rendered transcript.
 */
export function renderTranscript(messages: readonly RequestMessage[]): RequestMessage {
  const lines = ['Session history excerpt:']
  for (const message of messages) {
    const parts: string[] = []
    for (const block of message.content) {
      if (block.type === 'text') parts.push(block.text)
      else if (block.type === 'tool-call') parts.push(`[tool call ${block.name} id ${block.id}] ${block.arguments}`)
      else if (block.type === 'reasoning') parts.push('[reasoning omitted]')
      else parts.push(`[${block.type}]`)
    }
    let role: string = message.role
    if (message.role === 'tool') {
      role = `tool ${message.toolCallId}`
      if (message.isError) role += ' error'
    }
    if (parts.length > 0) lines.push('', '### ' + role, parts.join('\n'))
  }
  return { role: 'user', content: [{ type: 'text', text: lines.join('\n') }] }
}

/** Sum two provider usage records field by field, keeping optional counters absent. */
function mergeUsage(total: TokenUsage | undefined, next: TokenUsage): TokenUsage {
  if (total === undefined) return next
  return {
    inputTokens: total.inputTokens + next.inputTokens,
    outputTokens: total.outputTokens + next.outputTokens,
    ...total.totalTokens === undefined && next.totalTokens === undefined
      ? {} : { totalTokens: (total.totalTokens ?? 0) + (next.totalTokens ?? 0) },
    ...total.cacheReadTokens === undefined && next.cacheReadTokens === undefined
      ? {} : { cacheReadTokens: (total.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0) },
    ...total.cacheWriteTokens === undefined && next.cacheWriteTokens === undefined
      ? {} : { cacheWriteTokens: (total.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0) },
  }
}
