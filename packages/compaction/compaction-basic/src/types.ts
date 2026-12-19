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

/** Policy fields shared by the default policy and exact model overrides. */
export interface CompactionPolicyConfig {
  /** Window fraction for pressure; capped at context window minus reserved output and `headroomTokens`. Defaults to `0.8`. */
  thresholdRatio?: number
  /** Additional pressure headroom beyond the routed output reservation. Non-negative integer; defaults to `65536`. */
  headroomTokens?: number
  /** Recent context retained as a fraction of context window minus reserved output tokens. Defaults to `0.16`. */
  retainRatio?: number
  /** Absolute recent-context budget; mutually exclusive with `retainRatio`. */
  retainTokens?: number
  /** Summary provider; set together with `summarizationModel`, or inherit the conversation target. */
  summarizationProvider?: string
  /** Summary model; set together with `summarizationProvider`, or inherit the conversation target. */
  summarizationModel?: string
  /** Provider generation cap for summarization. Defaults to the resolved `headroomTokens`; an explicit cap must be positive. */
  maxTokens?: number
  /**
   * Measured ratio between the token-meter estimate and the tokens the summarizer route renders
   * for the same content. Chunks are sized to `floor((window - maxTokens - safety) / factor)`.
   * Route evidence, not a universal density: 1.21x measured for the KINF 27B chunk envelope.
   * Defaults to `1`.
   */
  summarizerInputPriceFactor?: number
  /**
   * Tokens the summarizer route reserves inside the same window beyond the input and the
   * completion cap, such as a provider tokenizer safety margin. Defaults to `0`.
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

/** Ordered resident-only capability. Node names are the registered selectors used by Chat. */
export interface ResidentRoute {
  /** Registered provider route for passive observation and resident-only dispatch. */
  provider: string
  /** Chat selector matched against the explicit node pin of the current turn. */
  node: string
  /** Physical node identity that the authenticated deployment observation must report. */
  nodeId: string
}

/** Basic compaction configuration with an optional exact-target policy table. */
export interface BasicCompactionConfig extends CompactionPolicyConfig {
  /** Use only observed deployments. Fixed mode never consults residentRoutes. */
  summarizationMode?: 'resident-only' | 'fixed'
  /** Highest preference first. Explicit node pins narrow this list. */
  residentRoutes?: ResidentRoute[]
  /**
   * When no resident route is eligible, let the conversation model summarize. Requires
   * `summarizationMode: 'resident-only'`; defaults to `'error'`. Top-level only.
   */
  residentFallback?: 'error' | 'conversation'
  /** Exact provider/model overrides; duplicate targets fail plugin load. */
  modelPolicies?: ModelCompactPolicyConfig[]
  /** Enable automatic step-boundary pressure and overflow-recovery listeners. Defaults to `true`. */
  auto?: boolean
  /** Skip this many pressure summaries after a failed automatic attempt in the same session. Defaults to `4`; `0` disables backoff. */
  pressureBackoffSteps?: number
  /** Maximum splits caused by output truncation across one Hybrid summary. Defaults to `1`; `0` fails on the first truncation. */
  maxTruncationSplits?: number
  /** Opt in to bounded, session-local tool result lookup in Hybrid checkpoints. */
  toolRecall?: boolean
}

/** Exactly one validated retention form. */
export type ResolvedRetention =
  | { readonly retainRatio: number; readonly retainTokens?: never }
  | { readonly retainRatio?: never; readonly retainTokens: number }

/** Validated policy fields shared before and after exact-target matching. */
interface ResolvedPolicyFields {
  readonly thresholdRatio: number
  readonly headroomTokens: number
  readonly summarizationProvider: string
  readonly summarizationModel: string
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
  readonly pressureBackoffSteps: number
  readonly maxTruncationSplits: number
  readonly toolRecall?: true
  readonly residentRoutes?: readonly Readonly<ResidentRoute>[]
  readonly residentFallback?: 'conversation'
}

/** Fully merged policy for one routed conversation target, before capacity scaling. */
export type ResolvedTargetPolicy = ResolvedPolicyFields & ResolvedRetention & {
  readonly target: Pick<LlmCallConfig, 'provider' | 'model'>
}

/** One routed model's concrete pressure and retention budget. */
export type ResolvedCompactSpec = Omit<ResolvedTargetPolicy, 'retainRatio' | 'retainTokens' | 'headroomTokens'> & {
  /** Adapter-declared full window; token budgets below exclude reserved output tokens. */
  readonly contextWindow: number
  readonly thresholdTokens: number
  readonly retainTokens: number
}
