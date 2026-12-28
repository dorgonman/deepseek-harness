/**
 * Load-time validation and routed-model policy resolution for compaction-basic.
 *
 * @module @deepseek-ai/dsh-compaction-basic/config
 */

import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { fittedOutputCap } from './output-cap.ts'
import type {
  BasicCompactionConfig,
  CompactionPolicyConfig,
  ResidentRoute,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedRetention,
  ResolvedTargetPolicy,
  ToolResultLimits,
} from './types.ts'

/** Default request-pressure fraction for every routed model. */
const DEFAULT_THRESHOLD_RATIO = 0.9

/** Default tokens of the context window the pressure trigger keeps free for every routed model. */
const DEFAULT_HEADROOM_TOKENS = 32_768

/** Default summary output cap when neither a cap nor a headroom is configured. */
const DEFAULT_SUMMARY_TOKENS = 65_536

/** Default verbatim-tail fraction for every routed model. */
const DEFAULT_RETAIN_RATIO = 0.16

/** Default window fraction capping a checkpoint's recent dialogue for every routed model. */
const DEFAULT_QUOTE_RATIO = 0.16

/** Default absolute cap on that dialogue for every routed model. */
const DEFAULT_QUOTE_TOKENS = 32_768

const DEFAULT_MIN_SUMMARY_TOKENS = 16_384
const DEFAULT_SUMMARY_TOOL_RESULT_LIMITS = { thresholdChars: 2048, headChars: 1536, tailChars: 448 }

/**
 * Code-point length of `PRUNE_MARKER` in `dsh-compaction-tool-result-pruner`,
 * `'\n\n[... tool result middle pruned ...]\n\n'`: 35 characters of text between two pairs of line breaks.
 * A cut tool result is its kept head, this marker, and its kept tail, so the marker counts toward
 * `thresholdChars`. The pruner is an optional peer that this package cannot import at runtime, so the
 * length is repeated here and must stay equal to the pruner's; a package test compares the two checks.
 */
const PRUNE_MARKER_CHARS = 39

/** Fields shared by top-level defaults and exact-target overrides. */
const POLICY_CONFIG_KEYS = [
  'thresholdRatio',
  'headroomTokens',
  'retainTail',
  'retainRatio',
  'retainTokens',
  'quoteRatio',
  'quoteTokens',
  'quoteBeforeSummary',
  'includeFailedToolCalls',
  'summarizationProvider',
  'summarizationModel',
  'summarizationFallback',
  'summarizerInputPriceFactor',
  'summarizerContextSafetyTokens',
  'maxTokens',
  'minSummaryTokens',
  'maxSummaryOmissions',
  'summaryToolResultLimits',
  'maxPressureFailures',
  'maxOverflowRetries',
] as const

/** Complete public top-level configuration key set. */
const BASIC_COMPACT_CONFIG_KEYS: ReadonlySet<string> = new Set([
  ...POLICY_CONFIG_KEYS,
  'modelPolicies',
  'summarizationMode',
  'residentRoutes',
  'residentFallback',
  'reserveCompletion',
  'pressureBackoffSteps',
  'maxTruncationSplits',
  'toolRecall',
  'auto',
])

/** Complete exact-target override key set. */
const MODEL_POLICY_KEYS: ReadonlySet<string> = new Set([
  'provider',
  'model',
  ...POLICY_CONFIG_KEYS,
])

/** Target-specific pressure configuration failure eligible for warning suppression. */
export class TargetPressureConfigError extends Error {
  /**
   * @param targetKey - exact provider/model route used as the warning key.
   * @param message - actionable configuration failure detail.
   */
  constructor(readonly targetKey: string, message: string) {
    super(message)
  }
}

function invalidConfig(message: string): never {
  const detail = message.startsWith('BasicCompactionConfig') ? message : `BasicCompactionConfig: ${message}`
  throw new HarnessError(detail, 'COMPACTION_INVALID_CONFIG')
}

/** A no-fallback scope cannot inherit or override its way to an empty pair. */
function requireFixedRoute(config: BasicCompactionConfig, override?: ModelCompactPolicyConfig, index?: number): void {
  if ((override?.summarizationFallback ?? config.summarizationFallback) !== 'error') return
  const provider = override?.summarizationProvider ?? config.summarizationProvider
  const name = index === undefined ? '' : `modelPolicies[${index}]: `
  const model = override?.summarizationModel ?? config.summarizationModel
  if (!provider || !model) {
    invalidConfig(`${name}summarizationFallback "error" requires a fixed summary route`)
  }
  if (config.residentFallback === 'conversation') {
    invalidConfig(`${name}summarizationFallback "error" conflicts with residentFallback "conversation"`)
  }
}

function residentRoutes(config: BasicCompactionConfig): ResidentRoute[] | undefined {
  // The loader may supply untyped YAML, including unsupported route modes.
  const mode: unknown = config.summarizationMode
  const fallback: unknown = config.residentFallback
  const routes = config.residentRoutes
  if (mode !== undefined && mode !== 'fixed' && mode !== 'resident-only') {
    invalidConfig('summarizationMode must be "fixed" or "resident-only"')
  }
  if (fallback !== undefined && fallback !== 'error' && fallback !== 'conversation') {
    invalidConfig('residentFallback must be "error" or "conversation"')
  }
  if (mode !== 'resident-only') {
    if (fallback === 'conversation') invalidConfig('residentFallback "conversation" requires summarizationMode "resident-only"')
    if (routes !== undefined && (!Array.isArray(routes) || routes.length > 0)) {
      invalidConfig('residentRoutes requires summarizationMode resident-only')
    }
    return undefined
  }

  if (!Array.isArray(routes) || routes.length === 0 || routes.length > 32) {
    invalidConfig('resident-only requires 1 to 32 providers in residentRoutes')
  }
  const valid = (field: unknown) => typeof field === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(field)
  const result: ResidentRoute[] = []
  for (const route of routes) {
    if (!isUnknownRecord(route) || Object.keys(route).length !== 3
      || !['provider', 'node', 'nodeId'].every(key => Object.hasOwn(route, key))
      || !valid(route.provider) || !valid(route.node) || route.node === 'auto' || !valid(route.nodeId)
      || result.some(other => other.provider === route.provider || (other.node === route.node) !== (other.nodeId === route.nodeId))) {
      invalidConfig('resident-only requires distinct providers and explicit registered nodes in residentRoutes')
    }
    result.push({ provider: route.provider, node: route.node, nodeId: route.nodeId })
  }
  return result
}

/**
 * Resolve and validate service defaults plus exact-target partial overrides.
 * @param input - untrusted plugin configuration after Loader normalization.
 * @returns detached immutable defaults and validated exact-target overrides.
 */
export function resolveConfig(input: BasicCompactionConfig = {}): ResolvedConfig {
  const config = { ...input }
  validateKeys(config, BASIC_COMPACT_CONFIG_KEYS, 'BasicCompactionConfig')
  validatePolicy(config, 'BasicCompactionConfig')
  if (config.auto !== undefined && typeof config.auto !== 'boolean') {
    throw new Error('BasicCompactionConfig: auto must be a boolean')
  }

  if (config.reserveCompletion !== undefined) assertBoolean('BasicCompactionConfig.reserveCompletion', config.reserveCompletion)
  if (config.toolRecall !== undefined) assertBoolean('BasicCompactionConfig.toolRecall', config.toolRecall)
  for (const key of ['pressureBackoffSteps', 'maxTruncationSplits'] as const) {
    const value = config[key]
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      invalidConfig(`${key} must be a non-negative safe integer`)
    }
  }
  const routes = residentRoutes(config)
  requireFixedRoute(config)
  const headroomTokens = config.headroomTokens ?? DEFAULT_HEADROOM_TOKENS
  const maxTokens = config.maxTokens ?? config.headroomTokens ?? DEFAULT_SUMMARY_TOKENS
  assertPositiveInteger('BasicCompactionConfig.maxTokens (explicit or from headroomTokens)', maxTokens)
  const thresholdRatio = config.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO
  const fixedRequired = config.summarizationFallback === 'error'
  const reserveCompletion = fixedRequired || config.reserveCompletion === true
  const retainTail = config.retainTail ?? fixedRequired
  const retention = resolveRetention(config, { retainRatio: DEFAULT_RETAIN_RATIO })
  if (retainTail) validateRatioRetention(thresholdRatio, retention, 'BasicCompactionConfig')
  const summaryToolResultLimits = mergeToolResultLimits(
    DEFAULT_SUMMARY_TOOL_RESULT_LIMITS,
    config.summaryToolResultLimits,
  )
  assertToolResultLimitsFit('BasicCompactionConfig', summaryToolResultLimits)
  const modelPolicies = resolveModelPolicies(config.modelPolicies)
  for (const [index, policy] of modelPolicies.entries()) {
    requireFixedRoute(config, policy, index)
    if (policy.maxTokens === undefined && config.maxTokens === undefined
      && policy.headroomTokens !== undefined) {
      policy.maxTokens = policy.headroomTokens
    }
    assertPositiveInteger(
      `BasicCompactionConfig: modelPolicies[${index}].maxTokens (explicit or from headroomTokens)`,
      policy.maxTokens ?? maxTokens,
    )
    if (policy.retainTail ?? retainTail) {
      validateRatioRetention(
        policy.thresholdRatio ?? thresholdRatio,
        resolveRetention(policy, retention),
        `BasicCompactionConfig: modelPolicies[${index}]`,
      )
    }
    policy.minSummaryTokens = resolveMinSummaryTokens(
      `BasicCompactionConfig: modelPolicies[${index}]`,
      policy.minSummaryTokens ?? config.minSummaryTokens,
      policy.maxTokens ?? maxTokens,
    )
    assertToolResultLimitsFit(
      `BasicCompactionConfig: modelPolicies[${index}]`,
      mergeToolResultLimits(summaryToolResultLimits, policy.summaryToolResultLimits),
    )
  }

  return deepFreeze({
    thresholdRatio,
    headroomTokens,
    ...reserveCompletion ? { reserveCompletion: true as const } : {},
    retainTail,
    ...retention,
    quoteRatio: config.quoteRatio ?? DEFAULT_QUOTE_RATIO,
    quoteTokens: config.quoteTokens ?? DEFAULT_QUOTE_TOKENS,
    quoteBeforeSummary: config.quoteBeforeSummary ?? false,
    includeFailedToolCalls: config.includeFailedToolCalls ?? false,
    summarizationProvider: config.summarizationProvider ?? '',
    summarizationModel: config.summarizationModel ?? '',
    maxTokens,
    summarizerInputPriceFactor: config.summarizerInputPriceFactor ?? 1,
    summarizerContextSafetyTokens: config.summarizerContextSafetyTokens ?? 0,
    pressureBackoffSteps: config.pressureBackoffSteps ?? 0,
    maxTruncationSplits: config.maxTruncationSplits ?? 1,
    ...config.toolRecall ? { toolRecall: true as const } : {},
    ...routes === undefined ? {} : { residentRoutes: routes },
    ...config.residentFallback === 'conversation' ? { residentFallback: 'conversation' as const } : {},
    minSummaryTokens: resolveMinSummaryTokens('BasicCompactionConfig', config.minSummaryTokens, maxTokens),
    maxSummaryOmissions: config.maxSummaryOmissions ?? 3,
    summaryToolResultLimits,
    maxPressureFailures: config.maxPressureFailures ?? 3,
    maxOverflowRetries: config.maxOverflowRetries ?? 1,
    modelPolicies,
    auto: config.auto ?? true,
  })
}

/**
 * Merge the exact provider/model override over the validated default policy.
 * @param config - validated service defaults and override table.
 * @param target - exact durable provider/model route to match.
 * @param foreground - capacity and reserved output of a foreground tool route, when pricing pressure.
 * @returns detached immutable policy before model-capacity scaling.
 */
export function resolveTargetPolicy(
  config: ResolvedConfig,
  target: Pick<LlmCallConfig, 'provider' | 'model'>,
  foreground?: { contextWindow: number; reservedCompletionTokens: number },
): ResolvedTargetPolicy {
  const override = config.modelPolicies.find(policy => (
    policy.provider === target.provider && policy.model === target.model
  ))
  const inheritedHeadroom = foreground !== undefined
    && config.headroomTokens >= foreground.contextWindow - foreground.reservedCompletionTokens
    ? Math.floor(foreground.contextWindow / 4)
    : config.headroomTokens
  const inheritedRetention: ResolvedRetention = config.retainTokens === undefined
    ? { retainRatio: config.retainRatio }
    : { retainTokens: config.retainTokens }
  return deepFreeze({
    target: { provider: target.provider, model: target.model },
    thresholdRatio: override?.thresholdRatio ?? config.thresholdRatio,
    ...foreground === undefined ? {} : { foregroundTools: true as const },
    ...config.reserveCompletion || override?.summarizationFallback === 'error' ? { reserveCompletion: true as const } : {},
    headroomTokens: override?.headroomTokens ?? inheritedHeadroom,
    summarizerInputPriceFactor: override?.summarizerInputPriceFactor ?? config.summarizerInputPriceFactor,
    summarizerContextSafetyTokens: override?.summarizerContextSafetyTokens ?? config.summarizerContextSafetyTokens,
    retainTail: override?.retainTail ?? config.retainTail,
    ...resolveRetention(override ?? {}, inheritedRetention),
    quoteRatio: override?.quoteRatio ?? config.quoteRatio,
    quoteTokens: override?.quoteTokens ?? config.quoteTokens,
    quoteBeforeSummary: override?.quoteBeforeSummary ?? config.quoteBeforeSummary,
    includeFailedToolCalls: override?.includeFailedToolCalls ?? config.includeFailedToolCalls,
    summarizationProvider: override?.summarizationProvider ?? config.summarizationProvider,
    summarizationModel: override?.summarizationModel ?? config.summarizationModel,
    maxTokens: override?.maxTokens ?? config.maxTokens,
    minSummaryTokens: override?.minSummaryTokens ?? config.minSummaryTokens,
    maxSummaryOmissions: override?.maxSummaryOmissions ?? config.maxSummaryOmissions,
    summaryToolResultLimits: mergeToolResultLimits(config.summaryToolResultLimits, override?.summaryToolResultLimits),
    maxPressureFailures: override?.maxPressureFailures ?? config.maxPressureFailures,
    maxOverflowRetries: override?.maxOverflowRetries ?? config.maxOverflowRetries,
  })
}

/**
 * Scale one routed policy into concrete token budgets for its model capacity.
 *
 * Pressure is capped by both the window fraction and the window less
 * compaction headroom and, for foreground tools, reserved output. Unless a
 * summarization model is configured, the room above that trigger must give a
 * summary request `minSummaryTokens` of output. With `retainTail` a retention
 * ratio scales the window less the output reservation; without it the
 * recent-dialogue cap scales with the full window.
 *
 * @param policy - merged policy for the exact routed target.
 * @param contextWindow - positive adapter-owned capacity for that target.
 * @param reservedCompletionTokens - output reserved for guarded routes, foreground tools, and ratio-based tail retention.
 * @param chunked - Hybrid fits chunks independently of the conversation window's one-shot output floor.
 * @returns detached immutable pressure, retention, and recent-dialogue budgets.
 */
export function resolveCompactSpec(
  policy: ResolvedTargetPolicy,
  contextWindow: number,
  reservedCompletionTokens: number,
  chunked = false,
): ResolvedCompactSpec {
  const targetKey = `${policy.target.provider}/${policy.target.model}`
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
    throw new TargetPressureConfigError(
      targetKey,
      `BasicCompactionConfig: contextWindow (${contextWindow}) must be a positive integer`,
    )
  }
  if (!Number.isInteger(reservedCompletionTokens) || reservedCompletionTokens < 0) {
    throw new TargetPressureConfigError(
      targetKey,
      `BasicCompactionConfig: reservedCompletionTokens (${reservedCompletionTokens}) `
      + 'must be a non-negative integer',
    )
  }
  const reserved = policy.foregroundTools || policy.reserveCompletion ? reservedCompletionTokens : 0
  const pressureBudgetTokens = contextWindow - reserved - policy.headroomTokens
  if (pressureBudgetTokens <= 0) {
    throw new TargetPressureConfigError(
      targetKey,
      `compaction-basic: ${targetKey} keeps ${policy.headroomTokens} headroom tokens free `
      + (reserved > 0 ? `and reserves ${reserved} completion tokens ` : '')
      + `of its ${contextWindow}-token context window, leaving no pressure budget; reduce `
      + 'compaction headroomTokens or configure a larger adapter model contextWindow',
    )
  }
  const thresholdTokens = Math.floor(Math.min(
    contextWindow * policy.thresholdRatio,
    pressureBudgetTokens,
  ))
  if (!chunked && policy.summarizationProvider.length === 0) {
    const summaryTokens = fittedOutputCap(policy.maxTokens, contextWindow, thresholdTokens)
    if (summaryTokens < policy.minSummaryTokens) {
      throw new TargetPressureConfigError(
        targetKey,
        `compaction-basic: ${targetKey} compacts at ${thresholdTokens} tokens of its `
        + `${contextWindow}-token context window, which leaves a summary at most ${summaryTokens} `
        + `output tokens, fewer than minSummaryTokens (${policy.minSummaryTokens}); raise `
        + 'compaction headroomTokens, lower thresholdRatio, or lower minSummaryTokens',
      )
    }
  }
  let retainTokens = 0
  if (policy.retainTail) {
    if (policy.retainTokens === undefined) {
      const messageBudgetTokens = contextWindow - reservedCompletionTokens
      if (messageBudgetTokens <= 0) {
        throw new TargetPressureConfigError(
          targetKey,
          `compaction-basic: ${targetKey} reserves ${reservedCompletionTokens} completion tokens `
          + `of its ${contextWindow}-token context window, leaving no message budget for retainRatio; `
          + "configure the adapter model's contextWindow above the effective request maxTokens, "
          + 'or set retainTokens',
        )
      }
      retainTokens = Math.floor(messageBudgetTokens * policy.retainRatio)
    } else {
      retainTokens = policy.retainTokens
    }
    if (retainTokens >= thresholdTokens) {
      throw new TargetPressureConfigError(
        targetKey,
        `BasicCompactionConfig: ${policy.target.provider}/${policy.target.model} retainTokens `
        + `(${retainTokens}) must be less than threshold tokens ${thresholdTokens}`,
      )
    }
  }
  return deepFreeze({
    target: { ...policy.target },
    contextWindow,
    retainTail: policy.retainTail,
    thresholdRatio: policy.thresholdRatio,
    thresholdTokens,
    retainTokens,
    quoteTokens: resolveQuoteTokens(policy, contextWindow),
    quoteBeforeSummary: policy.quoteBeforeSummary,
    includeFailedToolCalls: policy.includeFailedToolCalls,
    summarizationProvider: policy.summarizationProvider,
    summarizationModel: policy.summarizationModel,
    summarizerInputPriceFactor: policy.summarizerInputPriceFactor,
    summarizerContextSafetyTokens: policy.summarizerContextSafetyTokens,
    maxTokens: policy.maxTokens,
    minSummaryTokens: policy.minSummaryTokens,
    maxSummaryOmissions: policy.maxSummaryOmissions,
    summaryToolResultLimits: policy.summaryToolResultLimits,
    maxPressureFailures: policy.maxPressureFailures,
    maxOverflowRetries: policy.maxOverflowRetries,
  })
}

/** Choose an explicit retention form or inherit the already-resolved fallback. */
function resolveRetention(
  config: CompactionPolicyConfig,
  fallback: ResolvedRetention,
): ResolvedRetention {
  if (config.retainTokens !== undefined) return { retainTokens: config.retainTokens }
  if (config.retainRatio !== undefined) return { retainRatio: config.retainRatio }
  return fallback
}

/** Reject a capacity-independent `retainTail` retention conflict at plugin load. */
function validateRatioRetention(
  thresholdRatio: number,
  retention: ResolvedRetention,
  name: string,
): void {
  if (retention.retainRatio !== undefined && retention.retainRatio >= thresholdRatio) {
    throw new Error(
      `${name}: retainRatio (${retention.retainRatio}) must be less than `
      + `the resolved thresholdRatio (${thresholdRatio})`,
    )
  }
}

/**
 * Scale the recent-dialogue caps to one context window.
 * @param policy - validated retention form and its absolute and window-fraction caps.
 * @param contextWindow - positive capacity of the route that continues the conversation; `undefined` when unknown.
 * @returns the smaller cap in tokens, the absolute cap alone without a window, or `0` with `retainTail`.
 */
export function resolveQuoteTokens(
  policy: Pick<ResolvedConfig, 'retainTail' | 'quoteRatio' | 'quoteTokens'>,
  contextWindow: number | undefined,
): number {
  if (policy.retainTail) return 0
  if (contextWindow === undefined) return policy.quoteTokens
  return Math.min(policy.quoteTokens, Math.floor(contextWindow * policy.quoteRatio))
}

function resolveMinSummaryTokens(name: string, configured: number | undefined, maxTokens: number): number {
  if (configured === undefined) return Math.min(DEFAULT_MIN_SUMMARY_TOKENS, maxTokens)
  if (configured > maxTokens) {
    throw /* plain-error: Plugin load-time config validation matching sibling checks. */ new Error(
      `${name}.minSummaryTokens (${configured}) must not exceed maxTokens (${maxTokens})`,
    )
  }
  return configured
}

/** Validate, detach, and reject duplicate exact-target policies. */
function resolveModelPolicies(configured: unknown): ModelCompactPolicyConfig[] {
  if (configured === undefined) return []
  if (!Array.isArray(configured)) {
    throw new Error('BasicCompactionConfig: modelPolicies must be an array')
  }
  const seen = new Set<string>()
  return configured.map((source: unknown, index) => {
    const name = `BasicCompactionConfig: modelPolicies[${index}]`
    const own = isUnknownRecord(source) ? { ...source } : source
    assertModelPolicy(own, name)
    const key = `${own.provider}\u0000${own.model}`
    if (seen.has(key)) {
      invalidConfig(`duplicate model policy for ${own.provider}/${own.model}`)
    }
    seen.add(key)
    if (own.summaryToolResultLimits !== undefined) own.summaryToolResultLimits = { ...own.summaryToolResultLimits }
    return own
  })
}

/** Validate one untrusted exact-target override and narrow its public type. */
function assertModelPolicy(
  source: unknown,
  name: string,
): asserts source is ModelCompactPolicyConfig {
  if (!isUnknownRecord(source)) throw new Error(`${name} must be an object`)
  validateKeys(source, MODEL_POLICY_KEYS, name)
  assertNonEmptyString(`${name}.provider`, source.provider)
  assertNonEmptyString(`${name}.model`, source.model)
  validatePolicy(source, name)
}

/** Validate the fields common to defaults and exact-target partial overrides. */
function validatePolicy(
  config: CompactionPolicyConfig | Record<string, unknown>,
  name: string,
): void {
  const thresholdRatio = config.thresholdRatio
  const headroomTokens = config.headroomTokens
  const retainTail = config.retainTail
  const retainRatio = config.retainRatio
  const retainTokens = config.retainTokens
  const quoteRatio = config.quoteRatio
  const quoteTokens = config.quoteTokens
  const quoteBeforeSummary = config.quoteBeforeSummary
  const includeFailedToolCalls = config.includeFailedToolCalls
  const maxTokens = config.maxTokens
  const minSummaryTokens = config.minSummaryTokens
  const maxSummaryOmissions = config.maxSummaryOmissions
  const summaryToolResultLimits = config.summaryToolResultLimits
  const maxPressureFailures = config.maxPressureFailures
  const maxOverflowRetries = config.maxOverflowRetries
  if (thresholdRatio !== undefined) assertRatio(`${name}.thresholdRatio`, thresholdRatio)
  if (headroomTokens !== undefined) assertNonNegativeInteger(`${name}.headroomTokens`, headroomTokens)
  if (retainTail !== undefined) assertBoolean(`${name}.retainTail`, retainTail)
  if (retainRatio !== undefined) assertRatio(`${name}.retainRatio`, retainRatio)
  if (retainTokens !== undefined) assertNonNegativeInteger(`${name}.retainTokens`, retainTokens)
  if (retainRatio !== undefined && retainTokens !== undefined) {
    throw new Error(`${name}: retainRatio and retainTokens are mutually exclusive`)
  }
  if (quoteRatio !== undefined) assertRatio(`${name}.quoteRatio`, quoteRatio)
  if (quoteTokens !== undefined) assertNonNegativeInteger(`${name}.quoteTokens`, quoteTokens)
  if (quoteBeforeSummary !== undefined) assertBoolean(`${name}.quoteBeforeSummary`, quoteBeforeSummary)
  if (includeFailedToolCalls !== undefined) assertBoolean(`${name}.includeFailedToolCalls`, includeFailedToolCalls)
  if (maxTokens !== undefined) assertPositiveInteger(`${name}.maxTokens`, maxTokens)
  if (minSummaryTokens !== undefined) assertPositiveInteger(`${name}.minSummaryTokens`, minSummaryTokens)
  if (maxSummaryOmissions !== undefined) {
    assertNonNegativeInteger(`${name}.maxSummaryOmissions`, maxSummaryOmissions)
  }
  if (summaryToolResultLimits !== undefined) {
    if (!isUnknownRecord(summaryToolResultLimits)) {
      throw /* plain-error: Plugin load-time config validation matching sibling checks. */ new Error(
        `${name}.summaryToolResultLimits must be an object`,
      )
    }
    const { thresholdChars, headChars, tailChars } = summaryToolResultLimits
    if (thresholdChars !== undefined) {
      assertPositiveInteger(`${name}.summaryToolResultLimits.thresholdChars`, thresholdChars)
    }
    if (headChars !== undefined) assertNonNegativeInteger(`${name}.summaryToolResultLimits.headChars`, headChars)
    if (tailChars !== undefined) assertNonNegativeInteger(`${name}.summaryToolResultLimits.tailChars`, tailChars)
  }
  if (maxPressureFailures !== undefined) assertPositiveInteger(`${name}.maxPressureFailures`, maxPressureFailures)
  if (maxOverflowRetries !== undefined) {
    assertNonNegativeInteger(`${name}.maxOverflowRetries`, maxOverflowRetries)
  }

  if (config.summarizationFallback !== undefined && config.summarizationFallback !== 'error') {
    invalidConfig(`${name}.summarizationFallback must be "error" when present`)
  }
  const factor = config.summarizerInputPriceFactor
  if (factor !== undefined && (typeof factor !== 'number' || !Number.isFinite(factor) || factor < 1)) {
    invalidConfig(`${name}.summarizerInputPriceFactor must be a finite number >= 1`)
  }
  const safety = config.summarizerContextSafetyTokens
  if (safety !== undefined && (typeof safety !== 'number' || !Number.isSafeInteger(safety) || safety < 0)) {
    invalidConfig(`${name}.summarizerContextSafetyTokens must be a non-negative safe integer`)
  }
  validateSummarizationPair(config, name)
}

/** Require one scope to omit, clear, or replace the summarization target as a pair. */
function validateSummarizationPair(
  config: CompactionPolicyConfig | Record<string, unknown>,
  name: string,
): void {
  const provider = config.summarizationProvider
  const model = config.summarizationModel
  if (provider !== undefined && typeof provider !== 'string') {
    throw new Error(`${name}.summarizationProvider must be a string`)
  }
  if (model !== undefined && typeof model !== 'string') {
    throw new Error(`${name}.summarizationModel must be a string`)
  }
  if (provider === undefined && model === undefined) return
  if (provider === undefined || model === undefined
    || (provider.length === 0) !== (model.length === 0)) {
    throw new Error(
      `${name}: summarizationProvider and summarizationModel must be set together `
      + 'as an empty or non-empty pair',
    )
  }
}

/** Reject stale or misspelled keys before defaults can hide them. */
function validateKeys(config: object, keys: ReadonlySet<string>, name: string): void {
  for (const key of Object.keys(config)) {
    if (!keys.has(key)) throw new Error(`${name}: unknown key "${key}"`)
  }
}

/**
 * Reject budgets the pruner refuses when a summary request needs the cut: the kept head, the
 * marker, and the kept tail together must not exceed the threshold.
 */
function assertToolResultLimitsFit(name: string, limits: ToolResultLimits): void {
  const keptChars = limits.headChars + PRUNE_MARKER_CHARS + limits.tailChars
  if (keptChars > limits.thresholdChars) {
    throw /* plain-error: Plugin load-time config validation matching sibling checks. */ new Error(
      `${name}.summaryToolResultLimits: headChars + marker + tailChars (${keptChars}) `
      + `must be at most thresholdChars (${limits.thresholdChars})`,
    )
  }
}

function mergeToolResultLimits(base: ToolResultLimits, override: Partial<ToolResultLimits> | undefined): ToolResultLimits {
  return {
    thresholdChars: override?.thresholdChars ?? base.thresholdChars,
    headChars: override?.headChars ?? base.headChars,
    tailChars: override?.tailChars ?? base.tailChars,
  }
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertNonEmptyString(name: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${name} must be a non-empty string`)
  }
}

function assertPositiveInteger(name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} (${String(value)}) must be a positive integer`)
  }
}

function assertNonNegativeInteger(name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${name} (${String(value)}) must be a non-negative integer`)
  }
}

function assertBoolean(name: string, value: unknown): asserts value is boolean {
  if (typeof value !== 'boolean') {
    throw /* plain-error: plugin load-time config validation matching sibling checks. */ new Error(
      `${name} (${String(value)}) must be a boolean`,
    )
  }
}

function assertRatio(name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new Error(`${name} (${String(value)}) must be a number in (0, 1]`)
  }
}
