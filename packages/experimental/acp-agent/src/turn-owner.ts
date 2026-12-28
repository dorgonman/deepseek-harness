/**
 * The turn owner that runs one Session's turns on an external ACP agent.
 *
 * The external agent owns its own reasoning loop. This owner claims the
 * pending input, submits it as one ACP prompt, and records what the external
 * agent reports in the Session's own event vocabulary.
 *
 * @module @deepseek-ai/dsh-acp-agent/turn-owner
 */

import type { Context } from '@deepseek-ai/cordis'
import { emitAgentEvent } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentTurnContext, AgentTurnOwner } from '@deepseek-ai/dsh-agent'
import { AcpTurnTranslator } from '@deepseek-ai/dsh-acp/translator'
import { HarnessError, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock as AcpContentBlock, StopReason } from '@agentclientprotocol/sdk'
import { AcpAgentError } from './error.ts'
import type { AcpSessionOwner } from './session-owner.ts'

/** The settings one external turn owner runs with. */
export interface AcpTurnOwnerOptions {
  /** The context that dispatches the agent's events. */
  readonly ctx: Context
  /** The agent whose turns this owner runs. */
  readonly agent: Agent
  /** The external session owner that carries the prompt. */
  readonly owner: AcpSessionOwner
  /** The provider route recorded on the external agent's messages. */
  readonly provider: string
  /** The model id recorded on the external agent's messages. */
  readonly model: string
}

/**
 * One external agent's turn, translated into the Session's event vocabulary.
 *
 * The turn ends exactly once: the external agent's terminal reason settles it,
 * a cancelled turn ends as an aborted turn with a user cause, and a transport
 * that dies first ends it as interrupted.
 */
export class AcpTurnOwner implements AgentTurnOwner {
  private readonly options: AcpTurnOwnerOptions
  private readonly translator: AcpTurnTranslator

  /**
   * @param options - the agent, the external session owner, and the route the
   *   external agent's messages are recorded under.
   */
  constructor(options: AcpTurnOwnerOptions) {
    this.options = options
    this.translator = new AcpTurnTranslator({
      session: options.agent.session,
      provider: options.provider,
      model: options.model,
      publishFrame: (frame) => {
        emitAgentEvent(options.ctx, options.agent, 'agent/assistant-stream', { frame })
      },
    })
  }

  /**
   * Run one turn on the external agent.
   * @param context - the agent, the turn and step numbers, the cancellation
   *   signal, and the claim of the pending input.
   * @returns whether another turn follows immediately.
   */
  async runTurn(context: AgentTurnContext): Promise<boolean> {
    context.signal.throwIfAborted()
    const translator = this.translator
    const messages = translator.begin(context.turn, context.step, context)
    try {
      const prompt = toAcpPrompt(messages)
      const stopReason = await this.submit(context.signal, prompt)
      translator.apply({ kind: 'prompt-result', stopReason })
    } catch (error: unknown) {
      translator.apply({ kind: 'transport-closed', detail: errorMessage(error) })
      emitAgentEvent(this.options.ctx, this.options.agent, 'agent/error', {
        turn: context.turn,
        step: context.step,
        error,
      })
      throw error
    }
    const inbox = this.options.agent.inbox
    return inbox.nextTurn.length > 0 || inbox.nextStep.length > 0
  }

  /**
   * Settle the open turn as interrupted when the transport died.
   */
  transportClosed(): void {
    if (this.translator.open) this.translator.apply({ kind: 'transport-closed' })
  }

  /**
   * Submit one prompt and wait for the external agent's terminal reason.
   * @param signal - the turn's cancellation signal.
   * @param prompt - the prompt blocks.
   * @returns the terminal reason the external agent reported.
   */
  private async submit(signal: AbortSignal, prompt: readonly AcpContentBlock[]): Promise<StopReason> {
    const aborted = Promise.withResolvers<never>()
    const onAbort = (): void => {
      this.translator.cancel()
      const error = new HarnessError('the external turn was cancelled', 'ABORTED')
      error.name = 'AbortError'
      aborted.reject(error)
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    try {
      const submitted = this.options.owner.prompt((update) => {
        if (!signal.aborted) this.translator.apply({ kind: 'update', update })
      }, prompt, signal)
      return await Promise.race([aborted.promise, submitted])
    } catch (error: unknown) {
      if (signal.aborted) {
        // The original cancellation owns the outcome even if notification fails.
        await this.options.owner.cancel().catch(() => undefined)
        this.options.owner.close()
      }
      throw error
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

/**
 * Translate the claimed input into the external agent's prompt blocks.
 * @param messages - the claimed input messages.
 * @returns the prompt blocks, in message order.
 * @throws {AcpAgentError} when a message carries a block the external prompt cannot carry.
 */
function toAcpPrompt(messages: readonly UserMessage[]): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = []
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type !== 'text') {
        throw new AcpAgentError(
          `the external agent prompt carries text blocks only, not "${block.type}"`,
          'ACP_AGENT_UNSUPPORTED_PROMPT_BLOCK',
        )
      }
      blocks.push({ type: 'text', text: block.text })
    }
  }
  return blocks
}

/**
 * Describe one failure for the interrupted turn's detail.
 * @param error - the failure.
 * @returns the failure's message.
 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
