/**
 * The turn owner that runs one Session's turns on an external ACP agent.
 *
 * The external agent owns its own reasoning loop. This owner claims the
 * pending input, submits it as one ACP prompt, and records what the external
 * agent reports in the Session's own event vocabulary.
 *
 * @module @deepseek-ai/dsh-experimental-acp-agent/turn-owner
 */

import type { Context } from '@deepseek-ai/cordis'
import { emitAgentEvent } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentTurnContext, AgentTurnOwner } from '@deepseek-ai/dsh-agent'
import { AcpTurnTranslator } from '@deepseek-ai/dsh-acp'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock as AcpContentBlock, StopReason } from '@agentclientprotocol/sdk'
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
  private current: AcpTurnTranslator | undefined

  /**
   * @param options - the agent, the external session owner, and the route the
   *   external agent's messages are recorded under.
   */
  constructor(options: AcpTurnOwnerOptions) {
    this.options = options
  }

  /**
   * Run one turn on the external agent.
   * @param context - the agent, the turn and step numbers, the cancellation
   *   signal, and the claim of the pending input.
   * @returns whether another turn follows immediately.
   */
  async runTurn(context: AgentTurnContext): Promise<boolean> {
    const translator = new AcpTurnTranslator({
      session: this.options.agent.session,
      provider: this.options.provider,
      model: this.options.model,
      publishFrame: (frame) => {
        emitAgentEvent(this.options.ctx, this.options.agent, 'agent/assistant-stream', { frame })
      },
    })
    translator.begin(context.turn, context.step)
    this.current = translator
    try {
      const prompt = toAcpPrompt(context.claim())
      const stopReason = await this.submit(context, prompt, translator)
      translator.apply({ kind: 'prompt-result', stopReason })
    } catch (error: unknown) {
      translator.apply({ kind: 'transport-closed', detail: errorMessage(error) })
      emitAgentEvent(this.options.ctx, this.options.agent, 'agent/error', {
        turn: context.turn,
        step: context.step,
        error,
      })
      throw error
    } finally {
      this.current = undefined
    }
    const inbox = this.options.agent.inbox
    return inbox.nextTurn.length > 0 || inbox.nextStep.length > 0
  }

  /**
   * Settle the open turn as interrupted when the transport died.
   */
  transportClosed(): void {
    this.current?.apply({ kind: 'transport-closed' })
  }

  /**
   * Submit one prompt and wait for the external agent's terminal reason.
   * @param context - the turn's cancellation signal.
   * @param prompt - the prompt blocks.
   * @param translator - the translator that records the reported turn.
   * @returns the terminal reason the external agent reported.
   */
  private async submit(
    context: AgentTurnContext,
    prompt: readonly AcpContentBlock[],
    translator: AcpTurnTranslator,
  ): Promise<StopReason> {
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => { reject(new Error('the external turn was cancelled')) }
      context.signal.addEventListener('abort', onAbort, { once: true })
    })
    const submitted = this.options.owner.prompt((update) => {
      translator.apply({ kind: 'update', update })
    }, prompt)
    // The harness's cancellation settles the turn before the external agent
    // answers, so the abandoned prompt keeps its own rejection handled.
    void submitted.catch(() => {})
    try {
      return await Promise.race([submitted, aborted])
    } catch (error: unknown) {
      // The harness asked the external agent to stop: tell it, and record the
      // turn as a cancelled one rather than an interrupted one.
      translator.cancel()
      await this.options.owner.cancel().catch(() => {})
      throw error
    } finally {
      if (onAbort !== undefined) context.signal.removeEventListener('abort', onAbort)
    }
  }
}

/**
 * Translate the claimed input into the external agent's prompt blocks.
 * @param messages - the claimed input messages.
 * @returns the prompt blocks, in message order.
 * @throws when a message carries a block the external prompt cannot carry.
 */
function toAcpPrompt(messages: readonly UserMessage[]): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = []
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type !== 'text') {
        throw new Error(`the external agent prompt carries text blocks only, not "${block.type}"`)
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
