/**
 * Load-time validation and routed-model policy resolution for compaction-basic.
 *
 * @module @deepseek-ai/dsh-compaction-basic/config
 */

import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type {
  BasicCompactionConfig,
  CompactionPolicyConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedRetention,
  ResolvedTargetPolicy,
} from './types.ts'

/** Default request-pressure fraction for every routed model. */
const DEFAULT_THRESHOLD_RATIO = 0.8

/** Default verbatim-tail fraction for every routed model. */
const DEFAULT_RETAIN_RATIO = 0.16

/** Fields shared by top-level defaults and exact-target overrides. */
const POLICY_CONFIG_KEYS = [
  'thresholdRatio',
  'headroomTokens',
  'retainRatio',
  'retainTokens',
  'summarizationProvider',
  'summarizationModel',
  'summarizationFallback',
  'maxTokens',
  'summarizerInputPriceFactor',
  'summarizerContextSafetyTokens',
  'compactionRetries',
  'maxOverflowRetries',
] as const

/** Complete public top-level configuration key set. */
const BASIC_COMPACT_CONFIG_KEYS: ReadonlySet<string> = new Set([
  ...POLICY_CONFIG_KEYS,
  'modelPolicies',
  'auto',
  'incremental',
  'factLedger',
  'factMaxClaims',
  'factMaxClaimChars',
  'summarizationMode',
  'residentGatewayId',
  'residentPinnedNodeId',
  'residentAllowedNodeIds',
  'residentPreferredVariantIds',
  'residentProvider',
  'residentMaxAgeMs',
  'residentObservationRoutes',
])

/** Complete exact-target override key set. */
const MODEL_POLICY_KEYS: ReadonlySet<string> = new Set([
  'provider',
  'model',
  ...POLICY_CONFIG_KEYS,
])

/** One accepted summarization mode. */
type SummarizationMode = NonNullable<BasicCompactionConfig['summarizationMode']>

/** Summarization modes an untrusted plugin configuration may select. */
const SUMMARIZATION_MODES = ['fixed', 'resident-preferred'] as const satisfies readonly SummarizationMode[]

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

/**
 * Validate one optional resident node/variant identity list.
 * @param name - configuration field name.
 * @param value - list to validate, or undefined when omitted.
 */
function validateResidentList(name: string, value: readonly unknown[] | undefined): void {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) {
    throw new Error(`BasicCompactionConfig: ${name} must be a non-empty list of at most 32 entries`)
  }
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new Error(`BasicCompactionConfig: ${name} entries must be non-empty strings`)
    }
    if (seen.has(item)) throw new Error(`BasicCompactionConfig: ${name} repeats ${item}`)
    seen.add(item)
  }
}

/**
 * Resolve and validate service defaults plus exact-target partial overrides.
 * @param config - untrusted plugin configuration after Loader normalization.
 * @returns detached immutable defaults and validated exact-target overrides.
 */
export function resolveConfig(config: BasicCompactionConfig = {}): ResolvedConfig {
  validateKeys(config, BASIC_COMPACT_CONFIG_KEYS, 'BasicCompactionConfig')
  validatePolicy(config, 'BasicCompactionConfig')
  if (config.auto !== undefined && typeof config.auto !== 'boolean') {
    throw new Error('BasicCompactionConfig: auto must be a boolean')
  }
  if (config.incremental !== undefined && typeof config.incremental !== 'boolean') {
    throw new Error('BasicCompactionConfig: incremental must be a boolean')
  }
  if (config.factLedger !== undefined && typeof config.factLedger !== 'boolean') {
    throw new Error('BasicCompactionConfig: factLedger must be a boolean')
  }
  if (config.factLedger === true && config.incremental !== true) {
    throw new Error('BasicCompactionConfig: factLedger requires incremental: true')
  }
  if (config.factMaxClaims !== undefined) assertPositiveInteger('BasicCompactionConfig.factMaxClaims', config.factMaxClaims)
  if (config.factMaxClaimChars !== undefined) assertPositiveInteger('BasicCompactionConfig.factMaxClaimChars', config.factMaxClaimChars)
  if (config.summarizationMode !== undefined && !SUMMARIZATION_MODES.includes(config.summarizationMode)) {
    throw new Error('BasicCompactionConfig: summarizationMode must be fixed or resident-preferred')
  }
  if (config.residentMaxAgeMs !== undefined
    && (!Number.isSafeInteger(config.residentMaxAgeMs) || config.residentMaxAgeMs < 1 || config.residentMaxAgeMs > 60_000)) {
    throw new Error('BasicCompactionConfig: residentMaxAgeMs must be an integer between 1 and 60000')
  }
  if (config.summarizationMode === 'resident-preferred') {
    if (typeof config.residentGatewayId !== 'string' || config.residentGatewayId.trim() === '') {
      throw new Error('BasicCompactionConfig: residentGatewayId is required for resident-preferred mode')
    }
    if (typeof config.residentProvider !== 'string' || config.residentProvider.trim() === '') {
      throw new Error('BasicCompactionConfig: residentProvider is required for resident-preferred mode')
    }
    if (config.residentPinnedNodeId !== undefined
      && (typeof config.residentPinnedNodeId !== 'string' || config.residentPinnedNodeId.trim() === '')) {
      throw new Error('BasicCompactionConfig: residentPinnedNodeId must be a non-empty string')
    }
    if (config.residentPinnedNodeId === undefined && config.residentAllowedNodeIds === undefined) {
      throw new Error('BasicCompactionConfig: resident-preferred mode requires residentPinnedNodeId or residentAllowedNodeIds')
    }
    validateResidentList('residentAllowedNodeIds', config.residentAllowedNodeIds)
    validateResidentList('residentPreferredVariantIds', config.residentPreferredVariantIds)
  }

  const headroomTokens = config.headroomTokens ?? 65_536
  const maxTokens = config.maxTokens ?? headroomTokens
  assertPositiveInteger('BasicCompactionConfig.maxTokens (explicit or from headroomTokens)', maxTokens)
  const thresholdRatio = config.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO
  const retention = resolveRetention(config, { retainRatio: DEFAULT_RETAIN_RATIO })
  validateRatioRetention(thresholdRatio, retention, 'BasicCompactionConfig')
  const modelPolicies = resolveModelPolicies(config.modelPolicies)
  for (const [index, policy] of modelPolicies.entries()) {
    if (policy.maxTokens === undefined && config.maxTokens === undefined
      && policy.headroomTokens !== undefined) {
      policy.maxTokens = policy.headroomTokens
    }
    assertPositiveInteger(
      `BasicCompactionConfig: modelPolicies[${index}].maxTokens (explicit or from headroomTokens)`,
      policy.maxTokens ?? maxTokens,
    )
    validateRatioRetention(
      policy.thresholdRatio ?? thresholdRatio,
      resolveRetention(policy, retention),
      `BasicCompactionConfig: modelPolicies[${index}]`,
    )
  }

  return deepFreeze({
    thresholdRatio,
    headroomTokens,
    ...config.headroomTokens === undefined ? {
      adaptiveHeadroom: config.maxTokens === undefined ? 'pressure-and-summary' : 'pressure',
    } : {},
    ...retention,
    summarizationProvider: config.summarizationProvider ?? '',
    summarizationModel: config.summarizationModel ?? '',
    summarizationFallback: config.summarizationFallback ?? 'latest-route',
    maxTokens,
    summarizerInputPriceFactor: config.summarizerInputPriceFactor ?? 1,
    summarizerContextSafetyTokens: config.summarizerContextSafetyTokens ?? 0,
    compactionRetries: config.compactionRetries ?? 1,
    maxOverflowRetries: config.maxOverflowRetries ?? 1,
    modelPolicies,
    auto: config.auto ?? true,
    incremental: config.incremental ?? false,
    factLedger: config.factLedger ?? false,
    factMaxClaims: config.factMaxClaims ?? 64,
    factMaxClaimChars: config.factMaxClaimChars ?? 2_000,
    summarizationMode: config.summarizationMode ?? 'fixed',
    ...config.residentGatewayId === undefined ? {} : { residentGatewayId: config.residentGatewayId },
    ...config.residentPinnedNodeId === undefined ? {} : { residentPinnedNodeId: config.residentPinnedNodeId },
    ...config.residentAllowedNodeIds === undefined ? {} : { residentAllowedNodeIds: config.residentAllowedNodeIds },
    ...config.residentPreferredVariantIds === undefined ? {} : { residentPreferredVariantIds: config.residentPreferredVariantIds },
    ...config.residentProvider === undefined ? {} : { residentProvider: config.residentProvider },
    residentMaxAgeMs: config.residentMaxAgeMs ?? 60_000,
    ...config.residentObservationRoutes === undefined ? {} : {
      residentObservationRoutes: config.residentObservationRoutes.map(route => ({ ...route })),
    },
  })
}

/**
 * Merge the exact provider/model override over the validated default policy.
 * @param config - validated service defaults and override table.
 * @param target - exact durable provider/model route to match.
 * @returns detached immutable policy before model-capacity scaling.
 */
export function resolveTargetPolicy(
  config: ResolvedConfig,
  target: Pick<LlmCallConfig, 'provider' | 'model'>,
): ResolvedTargetPolicy {
  const override = config.modelPolicies.find(policy => (
    policy.provider === target.provider && policy.model === target.model
  ))
  const inheritedRetention: ResolvedRetention = config.retainTokens === undefined
    ? { retainRatio: config.retainRatio }
    : { retainTokens: config.retainTokens }
  const summarizationProvider = override?.summarizationProvider ?? config.summarizationProvider
  return deepFreeze({
    target: { provider: target.provider, model: target.model },
    thresholdRatio: override?.thresholdRatio ?? config.thresholdRatio,
    headroomTokens: override?.headroomTokens ?? config.headroomTokens,
    ...override?.headroomTokens !== undefined || config.adaptiveHeadroom === undefined ? {} : {
      adaptiveHeadroom: override?.maxTokens !== undefined || summarizationProvider.length > 0
        ? 'pressure'
        : config.adaptiveHeadroom,
    },
    ...resolveRetention(override ?? {}, inheritedRetention),
    summarizationProvider,
    summarizationModel: override?.summarizationModel ?? config.summarizationModel,
    summarizationFallback: override?.summarizationFallback ?? config.summarizationFallback,
    maxTokens: override?.maxTokens ?? config.maxTokens,
    summarizerInputPriceFactor: override?.summarizerInputPriceFactor ?? config.summarizerInputPriceFactor,
    summarizerContextSafetyTokens: override?.summarizerContextSafetyTokens ?? config.summarizerContextSafetyTokens,
    compactionRetries: override?.compactionRetries ?? config.compactionRetries,
    maxOverflowRetries: override?.maxOverflowRetries ?? config.maxOverflowRetries,
  })
}

/**
 * Scale one routed policy into concrete token budgets for its model capacity.
 *
 * Pressure is capped by both the window fraction and the capacity remaining
 * after the routed output reservation plus compaction headroom. Retention scales
 * the message budget before headroom is deducted.
 *
 * @param policy - merged policy for the exact routed target.
 * @param contextWindow - positive adapter-owned capacity for that target.
 * @param reservedCompletionTokens - output tokens one routed request reserves.
 * @returns detached immutable pressure and retention budgets.
 */
export function resolveCompactSpec(
  policy: ResolvedTargetPolicy,
  contextWindow: number,
  reservedCompletionTokens: number,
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
  const messageBudgetTokens = contextWindow - reservedCompletionTokens
  if (messageBudgetTokens <= 0) {
    throw new TargetPressureConfigError(
      targetKey,
      `compaction-basic: ${targetKey} reserves ${reservedCompletionTokens} completion tokens `
      + `of its ${contextWindow}-token context window, leaving no message budget; configure `
      + "the adapter model's contextWindow above the effective request maxTokens",
    )
  }
  const retainTokens = resolveRetainTokens(policy, messageBudgetTokens)
  const headroomTokens = resolveHeadroomTokens(policy, messageBudgetTokens, retainTokens)
  const pressureBudgetTokens = messageBudgetTokens - headroomTokens
  if (pressureBudgetTokens <= 0) {
    throw new TargetPressureConfigError(
      targetKey,
      `compaction-basic: ${targetKey} reserves ${reservedCompletionTokens} completion tokens `
      + `and ${headroomTokens} headroom tokens of its ${contextWindow}-token context `
      + 'window, leaving no pressure budget; reduce the effective request maxTokens or '
      + 'compaction headroomTokens, or configure a larger adapter model contextWindow',
    )
  }
  const thresholdTokens = Math.floor(Math.min(
    contextWindow * policy.thresholdRatio,
    pressureBudgetTokens,
  ))
  if (retainTokens >= thresholdTokens) {
    throw new TargetPressureConfigError(
      targetKey,
      `BasicCompactionConfig: ${policy.target.provider}/${policy.target.model} retainTokens `
      + `(${retainTokens}) must be less than threshold tokens ${thresholdTokens}`,
    )
  }
  return deepFreeze({
    target: { ...policy.target },
    contextWindow,
    thresholdRatio: policy.thresholdRatio,
    thresholdTokens,
    retainTokens,
    summarizationProvider: policy.summarizationProvider,
    summarizationModel: policy.summarizationModel,
    summarizationFallback: policy.summarizationFallback,
    maxTokens: policy.adaptiveHeadroom === 'pressure-and-summary' ? Math.max(1, headroomTokens) : policy.maxTokens,
    summarizerInputPriceFactor: policy.summarizerInputPriceFactor,
    summarizerContextSafetyTokens: policy.summarizerContextSafetyTokens,
    compactionRetries: policy.compactionRetries,
    maxOverflowRetries: policy.maxOverflowRetries,
  })
}

/**
 * Reduce an omitted summary cap on the conversation route using its actual message budget.
 * @param policy - compaction settings resolved for that route.
 * @param messageBudgetTokens - route capacity after the completion reserve.
 * @returns the summary output cap in tokens.
 */
export function resolveSummaryMaxTokens(policy: ResolvedTargetPolicy, messageBudgetTokens: number): number {
  if (messageBudgetTokens <= 0 || policy.adaptiveHeadroom !== 'pressure-and-summary') return policy.maxTokens
  const retainTokens = resolveRetainTokens(policy, messageBudgetTokens)
  return Math.max(1, resolveHeadroomTokens(policy, messageBudgetTokens, retainTokens))
}

/** Retained history is priced against the message budget before headroom. */
function resolveRetainTokens(policy: ResolvedTargetPolicy, messageBudgetTokens: number): number {
  return policy.retainTokens ?? Math.floor(messageBudgetTokens * policy.retainRatio)
}

/** Fit omitted headroom when the default would consume the pressure budget. */
function resolveHeadroomTokens(policy: ResolvedTargetPolicy, messageBudgetTokens: number, retainTokens: number): number {
  if (policy.adaptiveHeadroom !== undefined && messageBudgetTokens - policy.headroomTokens <= retainTokens) {
    return Math.floor(messageBudgetTokens / 8)
  }
  return policy.headroomTokens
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

/** Reject a capacity-independent retention conflict at plugin load. */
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

/** Validate, detach, and reject duplicate exact-target policies. */
function resolveModelPolicies(configured: unknown): ModelCompactPolicyConfig[] {
  if (configured === undefined) return []
  if (!Array.isArray(configured)) {
    throw new Error('BasicCompactionConfig: modelPolicies must be an array')
  }
  const seen = new Set<string>()
  return configured.map((source: unknown, index) => {
    const name = `BasicCompactionConfig: modelPolicies[${index}]`
    assertModelPolicy(source, name)
    const key = `${source.provider}\u0000${source.model}`
    if (seen.has(key)) {
      throw new Error(
        `BasicCompactionConfig: duplicate model policy for ${source.provider}/${source.model}`,
      )
    }
    seen.add(key)
    return { ...source }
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
  const retainRatio = config.retainRatio
  const retainTokens = config.retainTokens
  const maxTokens = config.maxTokens
  const summarizerInputPriceFactor = config.summarizerInputPriceFactor
  const summarizerContextSafetyTokens = config.summarizerContextSafetyTokens
  const compactionRetries = config.compactionRetries
  const maxOverflowRetries = config.maxOverflowRetries
  if (thresholdRatio !== undefined) assertRatio(`${name}.thresholdRatio`, thresholdRatio)
  if (headroomTokens !== undefined) assertNonNegativeInteger(`${name}.headroomTokens`, headroomTokens)
  if (retainRatio !== undefined) assertRatio(`${name}.retainRatio`, retainRatio)
  if (retainTokens !== undefined) assertNonNegativeInteger(`${name}.retainTokens`, retainTokens)
  if (retainRatio !== undefined && retainTokens !== undefined) {
    throw new Error(`${name}: retainRatio and retainTokens are mutually exclusive`)
  }
  if (maxTokens !== undefined) assertPositiveInteger(`${name}.maxTokens`, maxTokens)
  if (summarizerInputPriceFactor !== undefined) {
    assertPriceFactor(`${name}.summarizerInputPriceFactor`, summarizerInputPriceFactor)
  }
  if (summarizerContextSafetyTokens !== undefined) {
    assertNonNegativeInteger(`${name}.summarizerContextSafetyTokens`, summarizerContextSafetyTokens)
  }
  if (compactionRetries !== undefined) {
    assertNonNegativeInteger(`${name}.compactionRetries`, compactionRetries)
  }
  if (maxOverflowRetries !== undefined) {
    assertNonNegativeInteger(`${name}.maxOverflowRetries`, maxOverflowRetries)
  }

  validateSummarizationPair(config, name)
  const fallback = config.summarizationFallback
  if (fallback !== undefined && fallback !== 'latest-route' && fallback !== 'error') {
    throw new Error(`${name}.summarizationFallback must be "latest-route" or "error"`)
  }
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

function assertRatio(name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new Error(`${name} (${String(value)}) must be a number in (0, 1]`)
  }
}

/** Require a finite route price factor that never prices content below the estimate. */
function assertPriceFactor(name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw new Error(`${name} (${String(value)}) must be a finite number >= 1`)
  }
}
