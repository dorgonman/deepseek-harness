/**
 * Route-priced chunk planning for the resident summarizer route (DSH-BUG-0014).
 *
 * The hybrid backend keeps the Basic engine's selection and commit path and only
 * replaces the summary call: chunks are priced by the route's measured render
 * factor and the provider's context safety margin instead of the bare window.
 */
import { describe, expect, it } from 'vitest'
import { resolveConfig, resolveTargetPolicy } from '../src/config.ts'
import { summarizerInputBudget, turnGroups } from '../src/hybrid.ts'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'

const WINDOW = 98_304
const CAP = 1_024

describe('hybrid summarizer chunk planning', () => {
  it('divides the window by the route factor and subtracts the context safety margin', () => {
    const priced = { summarizerInputPriceFactor: 1.21, summarizerContextSafetyTokens: 4_096 }
    expect(summarizerInputBudget(WINDOW, CAP, { summarizerInputPriceFactor: 1, summarizerContextSafetyTokens: 0 }))
      .toBe(97_280)
    expect(summarizerInputBudget(WINDOW, CAP, priced))
      .toBe(Math.floor((WINDOW - CAP - 4_096) / 1.21))
    expect(summarizerInputBudget(CAP, CAP, { summarizerInputPriceFactor: 1, summarizerContextSafetyTokens: 0 }))
      .toBe(0)
  })

  it('resolves the route price per exact model policy over the service default', () => {
    const config = resolveConfig({
      maxTokens: CAP,
      summarizerInputPriceFactor: 1.21,
      summarizerContextSafetyTokens: 4_096,
      modelPolicies: [{
        provider: 'kinf-resident-summary',
        model: 'chat-qwen-27b-llamacpp-gguf-dflash2@local',
        summarizerInputPriceFactor: 1.26,
      }],
    })
    expect(resolveTargetPolicy(config, { provider: 'other', model: 'cloud' }))
      .toMatchObject({ summarizerInputPriceFactor: 1.21, summarizerContextSafetyTokens: 4_096 })
    expect(resolveTargetPolicy(config, { provider: 'kinf-resident-summary', model: 'chat-qwen-27b-llamacpp-gguf-dflash2@local' }))
      .toMatchObject({ summarizerInputPriceFactor: 1.26, summarizerContextSafetyTokens: 4_096 })
  })

  it('rejects a price factor below one and a negative safety margin', () => {
    expect(() => resolveConfig({ summarizerInputPriceFactor: 0.9 })).toThrow(/summarizerInputPriceFactor/)
    expect(() => resolveConfig({ summarizerContextSafetyTokens: -1 })).toThrow(/summarizerContextSafetyTokens/)
  })

  it('keeps every turn whole when grouping the replayed surface', () => {
    const messages = [
      createUserMessage({ content: [{ type: 'text', text: 'one' }], source: { kind: 'user' } }),
      createAssistantMessage({ content: [{ type: 'text', text: 'two' }], source: { provider: 'fixture', model: 'fixture' } }),
      createAssistantMessage({ content: [{ type: 'text', text: 'three' }], source: { provider: 'fixture', model: 'fixture' } }),
      createUserMessage({ content: [{ type: 'text', text: 'four' }], source: { kind: 'user' } }),
    ]
    expect(turnGroups(messages).map(group => group.length)).toEqual([3, 1])
  })
})
