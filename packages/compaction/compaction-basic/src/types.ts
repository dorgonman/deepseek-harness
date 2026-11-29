/**
 * Configuration vocabulary for the replay-aware basic compaction backend.
 *
 * @module @deepseek-ai/dsh-compaction-basic/types
 */

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'compaction': true
  }
}

import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import type { KinfResidentObservationRoute } from './kinf-resident-observation.ts'

/** Policy fields shared by the default policy and exact model overrides. */
export interface CompactionPolicyConfig {
  /** Window fraction for pressure; capped at context window minus reserved output and `headroomTokens`. Defaults to `0.8`. */
  thresholdRatio?: number
  /**
   * Additional pressure headroom beyond the routed output reservation.
   * Non-negative integer; defaults to `65536` where it fits or one eighth of
   * the remaining message budget.
   */
  headroomTokens?: number
  /** Recent context retained as a fraction of context window minus reserved output tokens. Defaults to `0.16`. */
  retainRatio?: number
  /** Absolute recent-context budget; mutually exclusive with `retainRatio`. */
  retainTokens?: number
  /** Summary provider; set together with `summarizationModel`, or inherit the conversation target. */
  summarizationProvider?: string
  /** Summary model; set together with `summarizationProvider`, or inherit the conversation target. */
  summarizationModel?: string
  /**
   * Behavior when neither summarization field is set. `latest-route` keeps the
   * upstream fallback to the last routed request and then the Agent options;
   * `error` fails the summary with an explicit cause instead of contacting a
   * possibly exhausted conversation provider. Defaults to `latest-route`.
   */
  summarizationFallback?: 'latest-route' | 'error'
  /** Provider generation cap for summarization. Defaults to the resolved `headroomTokens`; an explicit cap must be positive. */
  maxTokens?: number
  /**
   * Measured route ratio between the token-meter estimate and the tokens the
   * summarizer route renders for the same content, used to price summarizer
   * input against that route's own window. `1` prices the estimate itself.
   *
   * This is route evidence, not a universal density: on the KINF 27B resident
   * route the chunk envelope rendered 1.21x its estimate (raw content 1.26x,
   * pure CJK 2.84x), so a chunk priced to `window - maxTokens` is refused by
   * the native transport before generation. Chunks must therefore be sized to
   * a budget divided by this factor. Defaults to `1`.
   */
  summarizerInputPriceFactor?: number
  /**
   * Tokens a summarizer route reserves inside its window beyond the input and
   * the completion cap, such as a provider tokenizer safety margin
   * (pi-ai reserves 4096). Defaults to `0`.
   */
  summarizerContextSafetyTokens?: number
  /** Extra attempts after the first compaction when pressure remains above threshold. Defaults to `1`. */
  compactionRetries?: number
  /** Maximum retries after canonical context overflow; `0` disables recovery. Defaults to `1`. */
  maxOverflowRetries?: number
}

/** Exact provider/model override merged over the default compaction policy. */
export interface ModelCompactPolicyConfig extends CompactionPolicyConfig {
  /** Registered provider route to match. */
  provider: string
  /** Exact routed model id to match within `provider`. */
  model: string
}

/** Basic compaction configuration with an optional exact-target policy table. */
export interface BasicCompactionConfig extends CompactionPolicyConfig {
  /** Exact provider/model overrides; duplicate targets fail plugin load. */
  modelPolicies?: ModelCompactPolicyConfig[]
  /** Enable automatic step-boundary pressure and overflow-recovery listeners. Defaults to `true`. */
  auto?: boolean
  /**
   * Record append-origin coverage on each summary and, on later compactions,
   * quote only RAW events above the committed watermark. Defaults to `false`;
   * the default keeps full-surface behavior so this setting is opt-in.
   */
  incremental?: boolean
  /**
   * With `incremental`, extract typed sourced facts per chunk, commit the merged
   * ledger, and compose the checkpoint from the bounded fact view instead of
   * carrying prior summary text. Defaults to `false`.
   */
  factLedger?: boolean
  /** Maximum facts accepted from one chunk response. Defaults to `64`. */
  factMaxClaims?: number
  /** Maximum characters in one extracted claim. Defaults to `2000`. */
  factMaxClaimChars?: number
  /**
   * Summarizer target policy. `fixed` keeps the configured or routed target;
   * `resident-preferred` resolves one already-loaded resident deployment per
   * compaction through a trusted observation source. Defaults to `fixed`.
   */
  summarizationMode?: 'fixed' | 'resident-preferred'
  /** Authorized gateway identity for resident-preferred mode. */
  residentGatewayId?: string
  /** Conversation-pinned node used when no allowlist is supplied. */
  residentPinnedNodeId?: string
  /** Explicit compaction node allowlist; replaces the pin. */
  residentAllowedNodeIds?: string[]
  /** Configured quality preference for resident variants, most preferred first. */
  residentPreferredVariantIds?: string[]
  /** DSH LLM provider route that fronts the resident gateway. */
  residentProvider?: string
  /** Maximum accepted observation age in milliseconds; at most 60000. Defaults to 60000. */
  residentMaxAgeMs?: number
  /** Explicit KINF routes observed by the Hybrid backend in resident-preferred mode. */
  residentObservationRoutes?: KinfResidentObservationRoute[]
}

/** Exactly one validated retention form. */
export type ResolvedRetention =
  | { readonly retainRatio: number; readonly retainTokens?: never }
  | { readonly retainRatio?: never; readonly retainTokens: number }

/** Validated policy fields shared before and after exact-target matching. */
interface ResolvedPolicyFields {
  readonly thresholdRatio: number
  readonly headroomTokens: number
  /** An omitted headroom can shrink with capacity, along with an omitted summary cap. */
  readonly adaptiveHeadroom?: 'pressure' | 'pressure-and-summary'
  readonly summarizationProvider: string
  readonly summarizationModel: string
  readonly summarizationFallback: 'latest-route' | 'error'
  readonly maxTokens: number
  readonly summarizerInputPriceFactor: number
  readonly summarizerContextSafetyTokens: number
  readonly compactionRetries: number
  readonly maxOverflowRetries: number
}

/** Validated immutable config whose target-specific defaults remain unresolved. */
export type ResolvedConfig = ResolvedPolicyFields & ResolvedRetention & {
  readonly modelPolicies: readonly Readonly<ModelCompactPolicyConfig>[]
  readonly auto: boolean
  readonly incremental: boolean
  readonly factLedger: boolean
  readonly factMaxClaims: number
  readonly factMaxClaimChars: number
  readonly summarizationMode: 'fixed' | 'resident-preferred'
  readonly residentGatewayId?: string
  readonly residentPinnedNodeId?: string
  readonly residentAllowedNodeIds?: readonly string[]
  readonly residentPreferredVariantIds?: readonly string[]
  readonly residentProvider?: string
  readonly residentMaxAgeMs: number
  readonly residentObservationRoutes?: readonly KinfResidentObservationRoute[]
}

/** Fully merged policy for one routed conversation target, before capacity scaling. */
export type ResolvedTargetPolicy = ResolvedPolicyFields & ResolvedRetention & {
  readonly target: Pick<LlmCallConfig, 'provider' | 'model'>
}

/** One routed model's concrete pressure and retention budget. */
export type ResolvedCompactSpec = Omit<ResolvedTargetPolicy, 'retainRatio' | 'retainTokens' | 'headroomTokens' | 'adaptiveHeadroom'> & {
  /** Adapter-declared full window; token budgets below exclude reserved output tokens. */
  readonly contextWindow: number
  readonly thresholdTokens: number
  readonly retainTokens: number
}
