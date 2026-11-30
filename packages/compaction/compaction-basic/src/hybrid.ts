/**
 * Route-priced, chunked summarizer for the resident 27B route (DSH-BUG-0014).
 *
 * The Basic engine sizes one summary call to the summarizer window and sends the
 * whole selected region. A resident native route renders the same content denser
 * than the token-meter estimate (measured 1.21x for the chunk envelope, 1.26x
 * raw content, 2.84x pure CJK), so a single oversized call is refused before
 * generation — or, if the window is lowered to fit, the provider clamps the
 * completion cap to one token and the "summary" is a single truncated token.
 *
 * This backend keeps the Basic engine's selection, retention and commit path and
 * overrides the sole `summarize()` hook: it splits the replayed surface into
 * turn-aligned chunks that fit the route price, summarizes each chunk with the
 * configured target, and returns the combined checkpoint text.
 *
 * @module @deepseek-ai/dsh-compaction-basic/hybrid
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import { BlockAssembler, LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, Message, RequestMessage, TokenUsage } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type {} from '@deepseek-ai/dsh-token-meter'
import { resolveTargetPolicy } from './config.ts'
import { COMPACTION_INSTRUCTION } from './summarizer.ts'
import type { SummarizationInput, SummaryResult } from './summarizer.ts'
import type { ResolvedTargetPolicy } from './types.ts'

const INSTRUCTION_MESSAGE = deepFreeze({
  role: 'user',
  content: [{ type: 'text', text: COMPACTION_INSTRUCTION }],
} as const) as unknown as Message

/** One dispatched summary chunk, kept for the logger and the checkpoint receipt. */
export interface HybridSummaryChunk {
  readonly index: number
  readonly messages: number
  readonly estimatedInputTokens: number
  readonly maxTokens: number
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
    case 'max-tokens': {
      const error = new Error('summarization truncated at the token cap (incomplete checkpoint)') as Error & { code?: string }
      error.code = 'MAX_TOKENS'
      return error
    }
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
export function turnGroups(messages: readonly Message[]): Message[][] {
  const groups: Message[][] = []
  for (const message of messages) {
    if (message.role === 'user' || groups.length === 0) groups.push([message])
    else groups.at(-1)!.push(message)
  }
  return groups
}

export default class HybridCompactionEngine extends BasicCompactionEngine {
  protected override async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    const config = this.config
    const target = config.summarizationProvider === ''
      ? conversationTarget(agent)
      : { provider: config.summarizationProvider, model: config.summarizationModel }
    if (target === undefined) {
      throw new Error(
        'hybrid compaction: no summarization target; set summarizationProvider/summarizationModel '
        + 'or route one request first',
      )
    }
    const policy = resolveTargetPolicy(config, target)
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    const window = info.context?.contextWindow
    if (window === undefined) {
      throw new Error(`hybrid compaction: no context capacity for ${target.provider}/${target.model}`)
    }
    const maxTokens = policy.maxTokens
    const budget = summarizerInputBudget(window, maxTokens, policy)
    if (budget <= 0) {
      throw new Error(
        `hybrid compaction: ${window}-token summarizer window leaves no input budget for a ${maxTokens}-token summary`,
      )
    }
    const meter = this.ctx.tokenMeter
    const instructionTokens = meter.estimateMessage(INSTRUCTION_MESSAGE as never)
    const chunks: RequestMessage[][] = []
    let current: RequestMessage[] = []
    let currentTokens = 0
    for (const group of turnGroups(input.messages)) {
      const rendered = renderTranscript(group)
      const tokens = meter.estimateMessage(rendered)
      if (current.length > 0 && instructionTokens + currentTokens + tokens > budget) {
        chunks.push(current)
        current = []
        currentTokens = 0
      }
      current.push(rendered)
      currentTokens += tokens
    }
    if (current.length > 0) chunks.push(current)
    if (chunks.length === 0) throw new Error('hybrid compaction: no messages to summarize')

    const requested: HybridSummaryChunk[] = []
    const rawOutput: ContentBlock[] = []
    let usage: TokenUsage | undefined
    for (const [index, messages] of chunks.entries()) {
      const estimate = instructionTokens + messages.reduce(
        (total, message) => total + meter.estimateMessage(message), 0,
      )
      requested.push({ index, messages: messages.length, estimatedInputTokens: estimate, maxTokens })
      const dispatched = await this.dispatchChunks(agent, target, messages, maxTokens, signal)
      requested.push(...dispatched.chunks)
      rawOutput.push(...dispatched.blocks)
      if (dispatched.usage !== undefined) usage = mergeUsage(usage, dispatched.usage)
    }
    const summary = rawOutput.filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => ({ ...block }))
    if (!summary.some(block => block.text.trim().length > 0)) {
      throw new Error('hybrid compaction: summarizer produced no summary text')
    }
    this.ctx.logger.info(`compaction: hybrid summarized ${requested.length} chunk(s) `
      + JSON.stringify(requested))
    return {
      summary,
      rawOutput,
      llmStreamCall: true,
      provider: target.provider,
      model: target.model,
      maxTokens,
      ...usage === undefined ? {} : { usage },
    }
  }

  /**
   * Summarize one priced chunk, splitting it when the native route refuses the
   * rendered prompt as too large.
   *
   * The route's render density depends on the content class (measured 1.21x for
   * English, up to 2.84x for CJK), so a price factor is not an upper bound. On a
   * context refusal the chunk is halved along its turn boundary and both halves
   * are retried; a single-message chunk is rethrown because it cannot shrink.
   *
   * @param agent - agent whose session the auxiliary calls belong to.
   * @param target - configured summarizer route.
   * @param messages - one priced chunk of rendered turns.
   * @param maxTokens - completion cap reserved in the route window.
   * @param signal - current turn cancellation.
   * @returns the emitted text blocks, summed usage, and the split descendants.
   */
  private async dispatchChunks(
    agent: Agent,
    target: { provider: string; model: string },
    messages: RequestMessage[],
    maxTokens: number,
    signal: AbortSignal | undefined,
  ): Promise<{ blocks: ContentBlock[]; usage: TokenUsage | undefined; chunks: HybridSummaryChunk[] }> {
    const attempt = async (part: RequestMessage[]): Promise<{ blocks: ContentBlock[]; usage: TokenUsage | undefined }> => {
      const options: GenerateOptions = {
        provider: target.provider,
        model: target.model,
        messages: [...part, INSTRUCTION_MESSAGE],
        // Tools and tool history stay off the auxiliary request: a resident
        // native route accepts message roles only, and the summary is text.
        maxTokens,
        sessionId: agent.session.id,
        purpose: 'compaction',
        ...signal === undefined ? {} : { signal },
      }
      const assembler = new BlockAssembler()
      for await (const chunk of this.ctx.llm.stream(options)) assembler.push(chunk)
      const error = finishError(assembler)
      if (error !== undefined) throw error
      return { blocks: assembler.blocks(), usage: assembler.usage }
    }
    try {
      const result = await attempt(messages)
      const estimate = messages.reduce((total, message) => total + this.ctx.tokenMeter.estimateMessage(message), 0)
      return {
        ...result,
        chunks: [{ index: 0, messages: messages.length, estimatedInputTokens: estimate, maxTokens }],
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : ''
      // A route refusal (rendered prompt too large) and a truncated summary both
      // mean the chunk is too big for its 1024-token answer: shrink and retry.
      const retryable = /exceed the configured native context|context_exceeded|truncated at the token cap|MAX_TOKENS|connection error/i.test(message)
      if (!retryable) throw error
      const parts = splitChunk(messages)
      if (parts === undefined) throw error
      const left = await this.dispatchChunks(agent, target, parts[0], maxTokens, signal)
      const right = await this.dispatchChunks(agent, target, parts[1], maxTokens, signal)
      return {
        blocks: [...left.blocks, ...right.blocks],
        usage: left.usage === undefined ? right.usage : right.usage === undefined ? left.usage : mergeUsage(left.usage, right.usage),
        chunks: [
          ...left.chunks.map(chunk => ({ ...chunk, index: 0 })),
          ...right.chunks.map(chunk => ({ ...chunk, index: 1 })),
        ],
      }
    }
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
  const at = cut > text.length / 4 ? cut : Math.floor(text.length / 2)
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
export function renderTranscript(messages: readonly Message[]): RequestMessage {
  const lines = ['Session history excerpt:'];
  for (const message of messages) {
    const parts: string[] = [];
    for (const block of message.content) {
      if (block.type === 'text') parts.push(block.text)
      else if (block.type === 'tool-call') parts.push(`[tool call ${block.name}] ${block.arguments}`)
      else if (block.type === 'reasoning') parts.push('[reasoning omitted]')
      else parts.push(`[${block.type}]`)
    }
    if (parts.length > 0) lines.push('', '### ' + message.role, parts.join('\n'));
  }
  return { role: 'user', content: [{ type: 'text', text: lines.join('\n') }] };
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

/** The route recorded by the latest assistant message, then the request header, then the agent options. */
function conversationTarget(agent: Agent): { provider: string; model: string } | undefined {
  const header = agent.session.requestHeader()?.config
  if (header !== undefined && header.provider !== '' && header.model !== '') {
    return { provider: header.provider, model: header.model }
  }
  const { provider, model } = agent.options
  if (provider !== undefined && provider !== '' && model !== undefined && model !== '') {
    return { provider, model }
  }
  return undefined
}
