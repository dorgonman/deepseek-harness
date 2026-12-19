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
  ResidentRoute,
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
  'summarizationMode',
  'residentRoutes',
  'residentFallback',
  'auto',
  'pressureBackoffSteps',
  'maxTruncationSplits',
  'toolRecall',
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

/** Legacy summary fallback policies the retired `summarizationFallback` key accepted. */
type LegacyFallbackPolicy = 'latest-route' | 'error'

/**
 * The retired fallback policies a persisted preset may still carry. `error`
 * refused the conversation-route fallback; `latest-route` is the behavior the
 * current engine implements unconditionally.
 */
const LEGACY_FALLBACK_POLICIES: ReadonlySet<string> = new Set(['latest-route', 'error'])

/**
 * Retired service keys that only selected resident summary transport. They
 * carry no behavior unless the same scope selects
 * `summarizationMode: resident-preferred`.
 */
const RESIDENT_RETIRED_KEYS: readonly string[] = [
  'residentGatewayId',
  'residentPinnedNodeId',
  'residentAllowedNodeIds',
  'residentPreferredVariantIds',
  'residentProvider',
  'residentMaxAgeMs',
  'residentObservationRoutes',
]

/** Retired service keys that configured the retired fact ledger. */
const FACT_LEDGER_RETIRED_KEYS: readonly string[] = [
  'factLedger',
  'factMaxClaims',
  'factMaxClaimChars',
]

/** One scope's normalized configuration and the legacy fallback policy it selects. */
interface NormalizedScope {
  /** Detached own-key copy of the untrusted scope. */
  readonly config: Record<string, unknown>
  /** Legacy fallback policy this scope selects; `undefined` when it selects none. */
  readonly fallback: LegacyFallbackPolicy | undefined
}

/** One exact-target override with the legacy fallback policy it selects. */
interface NormalizedPolicy {
  /** The validated exact-target override. */
  readonly policy: ModelCompactPolicyConfig
  /** Legacy fallback policy this scope selects; `undefined` when it selects none. */
  readonly fallback: LegacyFallbackPolicy | undefined
}

/** The summary route one scope names. */
interface SummaryPair {
  /** Summary provider of the scope. */
  readonly provider: string
  /** Summary model of the scope. */
  readonly model: string
}

/**
 * Read one own key of an untrusted scope. Inherited properties are ignored,
 * so a polluted prototype cannot answer a configuration read.
 * @param source - untrusted scope.
 * @param key - key to read.
 * @returns the own value, or `undefined` when the scope carries no own value.
 */
function ownValue(source: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(source, key) ? source[key] : undefined
}

/**
 * Copy the own enumerable keys of an untrusted scope into a prototype-free
 * object.
 *
 * The copy has a null prototype, so an own `__proto__` key stays an ordinary
 * own property instead of reassigning the copy's prototype, and no inherited
 * property answers a configuration read. Every key is defined rather than
 * assigned, so `__proto__` cannot reach the inherited setter either.
 * @param source - untrusted scope whose own enumerable keys are copied.
 * @param skip - keys the caller consumed and does not want in the copy.
 * @returns detached copy holding exactly the own enumerable keys of the scope.
 */
function copyOwnKeys(source: Record<string, unknown>, skip: ReadonlySet<string>): Record<string, unknown> {
  const copy = Object.create(null) as Record<string, unknown>
  for (const key of Object.keys(source)) {
    if (skip.has(key)) continue
    Object.defineProperty(copy, key, {
      value: source[key],
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return copy
}

/** Format retired field names for one failure message. */
function formatFields(fields: readonly string[]): string {
  return fields.map(field => `"${field}"`).join(', ')
}

/**
 * Consume the retired `summarizationFallback` key of one scope.
 *
 * `error` is a live constraint: the legacy engine refused the
 * conversation-route fallback, so the scope needs a fixed summary route.
 * `latest-route` is the behavior the current engine implements
 * unconditionally. Any other value is refused.
 * @param source - untrusted scope.
 * @param consumed - keys this scope consumed.
 * @param name - scope name used in failure messages.
 * @returns the legacy fallback policy this scope selects.
 */
function takeFallbackPolicy(
  source: Record<string, unknown>,
  consumed: Set<string>,
  name: string,
): LegacyFallbackPolicy | undefined {
  if (!Object.hasOwn(source, 'summarizationFallback')) return undefined
  consumed.add('summarizationFallback')
  const value = source['summarizationFallback']
  // An own key holding `undefined` carries no policy; it is consumed as inert.
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !LEGACY_FALLBACK_POLICIES.has(value)) {
    throw new Error(
      `${name}: retired "summarizationFallback" must be "error" or "latest-route"; `
      + 'remove the key to keep the current conversation-route fallback',
    )
  }
  return value as LegacyFallbackPolicy
}

/**
 * Consume the retired `incremental` key of one scope.
 *
 * `false` matches the current engine, which always compacts the whole
 * surface. `true` selected incremental compaction, which this build does not
 * implement, so it is refused instead of silently ignored.
 * @param source - untrusted scope.
 * @param consumed - keys this scope consumed.
 * @param name - scope name used in failure messages.
 */
function takeIncrementalPolicy(
  source: Record<string, unknown>,
  consumed: Set<string>,
  name: string,
): void {
  if (!Object.hasOwn(source, 'incremental')) return
  consumed.add('incremental')
  const value = source['incremental']
  // An own key holding `undefined` carries no policy; it is consumed as inert.
  if (value === undefined || value === false) return
  if (value !== true) {
    throw new Error(
      `${name}: retired "incremental" must be a boolean; `
      + 'remove the key to keep the current full-surface compaction',
    )
  }
  throw new Error(
    `${name}: retired "incremental" is enabled, but incremental compaction is not supported by this build; `
    + 'remove "incremental" to keep the current full-surface compaction',
  )
}

/**
 * Consume the retired fact ledger keys of one scope.
 *
 * The ledger and its limits carried behavior only while the ledger was
 * enabled, so a disabled ledger and its limits are inert and normalize away.
 * An enabled ledger selected a fact view this build does not implement, so it
 * is refused instead of silently ignored.
 * @param source - untrusted scope.
 * @param consumed - keys this scope consumed.
 * @param name - scope name used in failure messages.
 */
function takeFactLedgerPolicy(
  source: Record<string, unknown>,
  consumed: Set<string>,
  name: string,
): void {
  const present = FACT_LEDGER_RETIRED_KEYS.filter(key => Object.hasOwn(source, key))
  if (present.length === 0) return
  for (const key of present) consumed.add(key)
  const ledger = ownValue(source, 'factLedger')
  if (ledger === undefined || ledger === false) return
  if (ledger !== true) {
    throw new Error(
      `${name}: retired "factLedger" must be a boolean; `
      + `remove ${formatFields(present)} to keep the current compaction`,
    )
  }
  throw new Error(
    `${name}: retired ${formatFields(present)} select the fact ledger, which is not supported by this build; `
    + `remove ${formatFields(present)} to keep the current compaction`,
  )
}

/**
 * Preserve the explicit resident-only contract for hybrid compaction.
 * Fixed mode keeps its configured route. The retired preferred mode had
 * different fallback semantics and cannot be migrated automatically.
 * @param source - untrusted scope.
 * @param consumed - keys this scope consumed.
 * @param name - scope name used in failure messages.
 */
function takeSummarizationModePolicy(
  source: Record<string, unknown>,
  consumed: Set<string>,
  name: string,
): void {
  const modePresent = Object.hasOwn(source, 'summarizationMode')
  const resident = RESIDENT_RETIRED_KEYS.filter(key => Object.hasOwn(source, key))
  if (!modePresent && resident.length === 0) return
  if (modePresent && source['summarizationMode'] === 'resident-only') {
    if (resident.length) throw new Error(`${name}: remove retired resident fields before enabling resident-only`)
    return
  }
  if (modePresent) consumed.add('summarizationMode')
  for (const key of resident) consumed.add(key)
  // An own `summarizationMode` holding `undefined` carries no policy.
  const mode = modePresent ? source['summarizationMode'] : undefined
  if (mode === undefined || mode === 'fixed') return
  if (mode !== 'resident-preferred') {
    throw new Error(
      `${name}: retired "summarizationMode" must be "fixed" or "resident-preferred"; `
      + 'remove the key to keep the current fixed summary route',
    )
  }
  const fields = ['summarizationMode', ...resident]
  throw new Error(
    `${name}: retired ${formatFields(fields)} select resident summary transport, `
    + 'which is not supported by this build; '
    + `remove ${formatFields(fields)} and set "summarizationProvider" and "summarizationModel" `
    + 'to a fixed summary route',
  )
}

/**
 * Consume the retired `adaptiveHeadroom` key of one scope.
 *
 * The legacy engine derived this value internally; it was never a public
 * configuration key, and a persisted resolved config serializes the derived
 * value beside the `headroomTokens` it was derived for. The current engine
 * applies one fixed `headroomTokens`, so no pinned `headroomTokens` can stand
 * in for the legacy adaptive derivation: an enabled value is refused instead
 * of being silently replaced by a fixed headroom that behaves differently.
 * @param source - untrusted scope.
 * @param consumed - keys this scope consumed.
 * @param name - scope name used in failure messages.
 */
function takeAdaptiveHeadroomPolicy(
  source: Record<string, unknown>,
  consumed: Set<string>,
  name: string,
): void {
  if (!Object.hasOwn(source, 'adaptiveHeadroom')) return
  consumed.add('adaptiveHeadroom')
  const value = source['adaptiveHeadroom']
  // An own key holding `undefined` carries no policy; it is consumed as inert.
  if (value === undefined) return
  if (typeof value !== 'string' || (value !== 'pressure' && value !== 'pressure-and-summary')) {
    throw new Error(
      `${name}: retired "adaptiveHeadroom" must be "pressure" or "pressure-and-summary"; `
      + 'remove the key to keep the current fixed headroom',
    )
  }
  throw new Error(
    `${name}: retired "adaptiveHeadroom" is "${value}", but adaptive headroom is not supported by this build; `
    + 'remove "adaptiveHeadroom" and set "headroomTokens" to the fixed pressure headroom this preset needs',
  )
}

/**
 * Normalize the service scope of an untrusted configuration.
 * @param source - untrusted service configuration.
 * @param name - scope name used in failure messages.
 * @returns detached copy without the retired keys and the selected fallback policy.
 */
function normalizeServiceScope(source: Record<string, unknown>, name: string): NormalizedScope {
  const consumed = new Set<string>()
  const fallback = takeFallbackPolicy(source, consumed, name)
  takeIncrementalPolicy(source, consumed, name)
  takeFactLedgerPolicy(source, consumed, name)
  takeSummarizationModePolicy(source, consumed, name)
  takeAdaptiveHeadroomPolicy(source, consumed, name)
  return { config: copyOwnKeys(source, consumed), fallback }
}

/**
 * Normalize one exact-target override of an untrusted configuration. Only the
 * fallback policy was ever a policy-scoped retired key.
 * @param source - untrusted exact-target override.
 * @param name - scope name used in failure messages.
 * @returns detached copy without the retired keys and the selected fallback policy.
 */
function normalizePolicyScope(source: Record<string, unknown>, name: string): NormalizedScope {
  const consumed = new Set<string>()
  const fallback = takeFallbackPolicy(source, consumed, name)
  return { config: copyOwnKeys(source, consumed), fallback }
}

/**
 * The summary route one scope names, or `undefined` when the scope names no
 * pair at all. An empty pair is a cleared route, not an absent one.
 * @param config - validated scope.
 * @returns the named route, or `undefined` when the scope names no pair.
 */
function routeOf(config: CompactionPolicyConfig): SummaryPair | undefined {
  if (!Object.hasOwn(config, 'summarizationProvider')) return undefined
  return {
    provider: config.summarizationProvider ?? '',
    model: config.summarizationModel ?? '',
  }
}

/**
 * Enforce the legacy no-fallback constraint of one scope.
 *
 * `summarizationFallback: error` refused the conversation-route fallback, so
 * the scope must name a fixed summary route. The refusal happens at load,
 * before a summary can reach a conversation provider.
 * @param fallback - legacy fallback policy the scope selects.
 * @param route - summary route the scope resolves to.
 * @param name - scope name used in the failure message.
 */
function assertFixedRoute(
  fallback: LegacyFallbackPolicy | undefined,
  route: SummaryPair | undefined,
  name: string,
): void {
  if (fallback !== 'error') return
  // The pair is validated as both empty or both non-empty, so one field decides it.
  if (route !== undefined && route.provider.length > 0) return
  const state = route === undefined ? 'are not set' : 'are empty'
  throw new Error(
    `${name}: summarizationFallback "error" requires a fixed summary route, but `
    + `summarizationProvider and summarizationModel ${state}; set both summarizationProvider and `
    + 'summarizationModel to a provider and model that can summarize, or remove summarizationFallback '
    + 'to allow the conversation-route fallback',
  )
}

/**
 * Resolve and validate service defaults plus exact-target partial overrides.
 * @param config - untrusted plugin configuration after Loader normalization.
 * @returns detached immutable defaults and validated exact-target overrides.
 */
export function resolveConfig(config: BasicCompactionConfig = {}): ResolvedConfig {
  // Normalize retired preset keys before validation
  const scope = normalizeServiceScope(config as Record<string, unknown>, 'BasicCompactionConfig')
  const migratedConfig = scope.config as BasicCompactionConfig
  validateKeys(migratedConfig, BASIC_COMPACT_CONFIG_KEYS, 'BasicCompactionConfig')
  validatePolicy(migratedConfig, 'BasicCompactionConfig')
  if (migratedConfig.auto !== undefined && typeof migratedConfig.auto !== 'boolean') {
    throw new Error('BasicCompactionConfig: auto must be a boolean')
  }
  if (migratedConfig.toolRecall !== undefined && typeof migratedConfig.toolRecall !== 'boolean') {
    throw new Error('BasicCompactionConfig: toolRecall must be a boolean')
  }
  for (const key of ['pressureBackoffSteps', 'maxTruncationSplits'] as const) {
    const value = migratedConfig[key]
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new Error(`BasicCompactionConfig.${key} must be a non-negative safe integer`)
    }
  }
  const routes = migratedConfig.residentRoutes
  if (migratedConfig.summarizationMode === 'resident-only') {
    const valid = (field: unknown) => typeof field === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(field)
    if (!Array.isArray(routes) || !routes.length || routes.length > 32
      || Array.from(routes).some((route: ResidentRoute | null | undefined) =>
        !route || typeof route !== 'object' || !['provider', 'node', 'nodeId'].every(key => Object.hasOwn(route, key))
        || !valid(route.provider) || !valid(route.node) || route.node === 'auto' || !valid(route.nodeId)
        || Object.keys(route).some(key => !['provider', 'node', 'nodeId'].includes(key)))
      || new Set(routes.map(route => route.provider)).size !== routes.length
      || routes.some(a => routes.some(b => (a.node === b.node) !== (a.nodeId === b.nodeId)))) {
      throw new Error('resident-only requires distinct providers and explicit registered nodes in residentRoutes')
    }
  } else if (routes !== undefined && (!Array.isArray(routes) || routes.length !== 0)) {
    throw new Error('residentRoutes requires summarizationMode resident-only')
  }
  const residentFallback: unknown = migratedConfig.residentFallback
  if (residentFallback !== undefined && residentFallback !== 'error' && residentFallback !== 'conversation') {
    throw new Error('BasicCompactionConfig.residentFallback must be "error" or "conversation"')
  }
  if (residentFallback === 'conversation' && migratedConfig.summarizationMode !== 'resident-only') {
    throw new Error('BasicCompactionConfig.residentFallback "conversation" requires summarizationMode "resident-only"')
  }
  assertFixedRoute(scope.fallback, routeOf(migratedConfig), 'BasicCompactionConfig')

  const headroomTokens = migratedConfig.headroomTokens ?? 65_536
  const maxTokens = migratedConfig.maxTokens ?? headroomTokens
  assertPositiveInteger('BasicCompactionConfig.maxTokens (explicit or from headroomTokens)', maxTokens)
  const thresholdRatio = migratedConfig.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO
  const retention = resolveRetention(migratedConfig, { retainRatio: DEFAULT_RETAIN_RATIO })
  validateRatioRetention(thresholdRatio, retention, 'BasicCompactionConfig')
  const modelPolicies = resolveModelPolicies(migratedConfig.modelPolicies, scope.fallback)
  for (const [index, entry] of modelPolicies.entries()) {
    const policy = entry.policy
    assertFixedRoute(
      entry.fallback,
      routeOf(policy) ?? routeOf(migratedConfig),
      `BasicCompactionConfig: modelPolicies[${index}]`,
    )
    if (policy.maxTokens === undefined && migratedConfig.maxTokens === undefined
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
    ...retention,
    summarizationProvider: migratedConfig.summarizationProvider ?? '',
    summarizationModel: migratedConfig.summarizationModel ?? '',
    maxTokens,
    summarizerInputPriceFactor: migratedConfig.summarizerInputPriceFactor ?? 1,
    summarizerContextSafetyTokens: migratedConfig.summarizerContextSafetyTokens ?? 0,
    compactionRetries: migratedConfig.compactionRetries ?? 1,
    maxOverflowRetries: migratedConfig.maxOverflowRetries ?? 1,
    modelPolicies: modelPolicies.map(entry => entry.policy),
    auto: migratedConfig.auto ?? true,
    pressureBackoffSteps: migratedConfig.pressureBackoffSteps ?? 4,
    maxTruncationSplits: migratedConfig.maxTruncationSplits ?? 1,
    ...migratedConfig.toolRecall ? { toolRecall: true as const } : {},
    ...routes?.length ? { residentRoutes: routes.map(route => ({ ...route })) } : {},
    ...residentFallback === 'conversation' ? { residentFallback: 'conversation' as const } : {},
  })
}

/**
 * Merge the exact provider/model override over the validated default policy.
 * @param config - validated service defaults and override table.
 * @param target - exact durable provider/model route to match.
 * @param foreground - capacity reserved for an explicitly selected foreground tool turn, when pricing pressure.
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
  // An inherited reserve for a larger default can consume the entire
  // foreground window. An exact per-model headroom always wins, including
  // an invalid one that resolveCompactSpec must report to the operator.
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
    headroomTokens: override?.headroomTokens ?? inheritedHeadroom,
    ...resolveRetention(override ?? {}, inheritedRetention),
    summarizationProvider: override?.summarizationProvider ?? config.summarizationProvider,
    summarizationModel: override?.summarizationModel ?? config.summarizationModel,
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
  const pressureBudgetTokens = messageBudgetTokens - policy.headroomTokens
  if (pressureBudgetTokens <= 0) {
    throw new TargetPressureConfigError(
      targetKey,
      `compaction-basic: ${targetKey} reserves ${reservedCompletionTokens} completion tokens `
      + `and ${policy.headroomTokens} headroom tokens of its ${contextWindow}-token context `
      + 'window, leaving no pressure budget; reduce the effective request maxTokens or '
      + 'compaction headroomTokens, or configure a larger adapter model contextWindow',
    )
  }
  const thresholdTokens = Math.floor(Math.min(
    contextWindow * policy.thresholdRatio,
    pressureBudgetTokens,
  ))
  const retainTokens = policy.retainTokens === undefined
    ? Math.floor(messageBudgetTokens * policy.retainRatio)
    : policy.retainTokens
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
    maxTokens: policy.maxTokens,
    summarizerInputPriceFactor: policy.summarizerInputPriceFactor,
    summarizerContextSafetyTokens: policy.summarizerContextSafetyTokens,
    compactionRetries: policy.compactionRetries,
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

/**
 * Validate, detach, and reject duplicate exact-target policies.
 * @param configured - untrusted exact-target override table.
 * @param inheritedFallback - legacy fallback policy the service scope selects.
 * @returns one validated override and the fallback policy that scope selects.
 */
function resolveModelPolicies(
  configured: unknown,
  inheritedFallback: LegacyFallbackPolicy | undefined,
): NormalizedPolicy[] {
  if (configured === undefined) return []
  if (!Array.isArray(configured)) {
    throw new Error('BasicCompactionConfig: modelPolicies must be an array')
  }
  const seen = new Set<string>()
  return configured.map((source: unknown, index) => {
    const name = `BasicCompactionConfig: modelPolicies[${index}]`
    // Normalize obsolete keys from persisted preset model policies
    const scope = isUnknownRecord(source) ? normalizePolicyScope(source, name) : undefined
    const migratedSource = scope?.config ?? source
    assertModelPolicy(migratedSource, name)
    const key = `${migratedSource.provider}\u0000${migratedSource.model}`
    if (seen.has(key)) {
      throw new Error(
        `BasicCompactionConfig: duplicate model policy for ${migratedSource.provider}/${migratedSource.model}`,
      )
    }
    seen.add(key)
    return {
      policy: { ...migratedSource },
      fallback: scope?.fallback ?? inheritedFallback,
    }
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
  if (summarizerInputPriceFactor !== undefined && (
    typeof summarizerInputPriceFactor !== 'number' || !Number.isFinite(summarizerInputPriceFactor)
    || summarizerInputPriceFactor < 1
  )) {
    throw new Error(`${name}.summarizerInputPriceFactor must be a finite number >= 1`)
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
