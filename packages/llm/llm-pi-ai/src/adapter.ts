/**
 * Generic pi-ai-backed implementation of the Harness LLM seam.
 *
 * Each resolution produces one **immutable** snapshot — the profiles plus a
 * `Models` collection holding the `Provider` each route built — and an
 * operation captures a whole snapshot before its first `await`. A
 * configuration change builds a *new* collection rather than mutating the one
 * in use, because `Models.streamSimple()` is lazy: it resolves the provider
 * when the stream is first consumed, which is after the credential await, so a
 * mutated collection would let a request that started under one configuration
 * finish under another — or fail with a provider that no longer exists. This is
 * what makes the seam's per-step call freeze (`llm.prepareCall()`) hold all the
 * way down: switching models mid-reply takes effect on the next step, never
 * inside the one in flight.
 *
 * A route naming a credential reference still resolves it through the harness
 * seam and passes it as the request's `apiKey` option, which pi-ai treats as
 * the highest-priority auth override — that is what keeps the fail-loud
 * reference semantics. Everything that override does not cover reaches pi-ai
 * through the collection's own auth: the credential store holds the records a
 * login wrote and a refresh rotates, and the auth context answers the ambient
 * questions a provider asks while resolving. Both are stable across snapshots,
 * so a configuration change rebuilds the collection without forgetting who is
 * signed in.
 *
 * @module dsh-llm-pi-ai/adapter
 */

import { createHmac, randomBytes } from 'node:crypto'
import type {
  Api,
  AuthContext,
  CredentialStore,
  Model,
  Models,
  ModelThinkingLevel,
  MutableModels,
  ProviderResponse,
  SimpleStreamOptions,
  ThinkingLevel,
} from '@earendil-works/pi-ai'
import { estimateTextAndImageContentTokens } from '@earendil-works/pi-ai/utils/estimate'
import {
  attributionHeaders,
  contentHasImage,
  LlmAdapter,
  LlmError,
  offloadedImageText,
  requestImageHandleText,
  textOnlyImageText,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  ImageAttachmentAccess,
  LlmImageRequestPricing,
  LlmModelInfo,
  ModelPerformance,
  ModelRequestProgress,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  ReasoningEffortId as ReasoningEffortIdType,
  ResidentTarget,
  ResolvedRetryPolicy,
  StreamChunk,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout'
import type { ResolvedPiAiProviderProfile } from './config.ts'
import { requestImageTarget, toPiContext } from './context.ts'
import { resolveImageRequestBudget } from './image-policy.ts'
import { deliveredKinfJob, type KinfResidentTiming, observeKinfResident, prepareKinfResidentChat, readKinfSnapshot } from './kinf-resident-chat.ts'
import { kinfMeasurements, kinfProgress, kinfRejectedTool, kinfRequestId, kinfTimings } from './kinf-progress.ts'
import { conversationUpdates, createModels, getSupportedThinkingLevels } from './models.ts'
import { toStreamChunks } from './stream.ts'
import { omitOpenAICompletionsReasoningFields } from './reasoning-replay.ts'
import { bindThinkingToPrefix } from './prefix-binding.ts'
import type { PrefixDigests } from './prefix-binding.ts'
import type { PiAiRequestHeaderContext } from './types.ts'

/**
 * Initially active declaration added to an Anthropic request whose projected
 * tools are all deferred, because Anthropic rejects a tool list without one.
 */
const ANTHROPIC_TOOL_UPDATE_PLACEHOLDER: ToolSchema = {
  name: 'DeferredToolPlaceholder',
  description: 'Reserved placeholder that keeps deferred tool loading active; never call this tool.',
  parameters: { type: 'object', properties: {} },
}

/** One resolution's frozen view: the profiles and the collection built from them. */
interface PiAiSnapshot {
  /** The resolved profiles this collection was built from, used as its identity. */
  profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>
  /** Providers for exactly those profiles; never mutated once published. */
  models: Models
}

interface ActiveKinfRequest {
  readonly id: string
  readonly model: string
  readonly started: number
  readonly snapshot: PiAiSnapshot
  readonly sessionId: NonNullable<GenerateOptions['sessionId']>
  readonly signal: AbortSignal
  reading?: { time: number; result: Promise<ModelRequestProgress | null> }
}

function hasKinfOutput(chunk: StreamChunk): boolean {
  if (chunk.type === 'tool-call-delta') return chunk.argumentsDelta.length > 0
  return (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.text.length > 0
}

/** Constructor options for {@link PiAiAdapter}: the two resolution hooks the plugin owns. */
export interface PiAiAdapterOptions {
  /** Current validated profiles by provider route; called once per operation. */
  profiles: () => ReadonlyMap<string, ResolvedPiAiProviderProfile>
  /** Consume one foreground step authorized by the Session owner. */
  admitManualChat?: (options: GenerateOptions) => boolean
  /**
   * Resolve the credential for one already-resolved profile; called once per
   * stream call and frozen for that call, and by `listModels`, which offers only
   * pending models on `MISSING_CREDENTIAL`. `undefined` defers to the route's own
   * pi-ai auth, which for an installed catalog route is its provider-native
   * ambient discovery; the plugin allows that only for a profile naming no
   * credential at all, because a named reference that misses throws `LlmError`
   * `MISSING_CREDENTIAL` rather than falling back.
   */
  resolveApiKey: (provider: string, profile: ResolvedPiAiProviderProfile) => Promise<string | undefined>
  /**
   * How every collection this adapter builds resolves auth the request-level
   * `apiKey` override does not cover. Required rather than optional: a
   * collection built without them gets pi-ai's in-memory default store, which
   * is empty at every boot and discarded on every configuration change, so a
   * route whose only method is a login would report itself unconfigured on
   * every request no matter how often the human signed in.
   */
  auth: PiAiAuthInjection
  /**
   * Synchronously prepare this call's headers before SDK dispatch. The input
   * contains a fresh copy of profile headers; attribution is enforced afterward.
   * Omission preserves profile headers. Throws fail the call with REQUEST_HEADERS
   * before inference I/O. Do not retain or mutate headers after returning.
   * Non-TypeError messages become public diagnostics and must exclude secrets;
   * TypeError details and non-Error values are replaced with safe guidance.
   * @param request - immutable routing metadata from the prepared call.
   * @param headers - request-owned headers initialized from the profile.
   * @returns headers to pass to pi-ai after applying Harness attribution.
   */
  prepareHeaders?: (request: PiAiRequestHeaderContext, headers: Headers) => Headers
  /** Resolve the optional durable attachment service at request time. */
  resolveAttachments?: () => AttachmentStore | undefined
  /** Bridge one attachment reference into the current model-tool execution world. */
  resolveImageAccess?: (attachments: AttachmentStore, ref: ImageAttachmentRef) => ImageAttachmentAccess | undefined
  /**
   * Observe one assistant history message degrading to provider-neutral
   * conversion because its stored replay state is unusable by this build.
   */
  onReplayDegrade?: (detail: { provider: string; model: string; reason: string }) => void
  /**
   * Observe one request that sent replayed assistant messages without their
   * signed Anthropic thinking because the request prefix changed or was never
   * recorded. Stale messages stay omitted, so later requests of the
   * conversation report them again.
   */
  onThinkingOmitted?: (detail: { provider: string; model: string; count: number }) => void
  /** Observe only verified, priced resident compaction calls. */
  onResidentTiming?: (timing: KinfResidentTiming) => void
}

/** The two auth injectables a pi-ai collection is built with. */
export interface PiAiAuthInjection {
  /** Durable storage for credentials pi-ai itself writes: logins, and the refreshes it runs under its own lock. */
  credentials: CredentialStore
  /** Ambient lookups a provider performs while resolving its own auth. */
  authContext: AuthContext
}

/** Copy profile stream knobs into pi-ai's common option vocabulary. */
function profileOptions(
  profile: ResolvedPiAiProviderProfile,
  reasoning: ModelThinkingLevel | undefined,
  apiKey: string | undefined,
): SimpleStreamOptions {
  const enabledReasoning: ThinkingLevel | undefined = reasoning === 'off' ? undefined : reasoning
  return {
    ...apiKey === undefined ? {} : { apiKey },
    ...enabledReasoning === undefined ? {} : { reasoning: enabledReasoning },
    ...profile.thinkingBudgets === undefined ? {} : { thinkingBudgets: profile.thinkingBudgets },
    ...profile.cacheRetention === undefined ? {} : { cacheRetention: profile.cacheRetention },
    ...profile.transport === undefined ? {} : { transport: profile.transport },
    ...profile.timeoutMs === undefined ? {} : { timeoutMs: profile.timeoutMs },
    ...profile.websocketConnectTimeoutMs === undefined ? {} : { websocketConnectTimeoutMs: profile.websocketConnectTimeoutMs },
    // The agent recovery layer owns visible attempts; one adapter call is one SDK attempt.
    maxRetries: 0,
  }
}

/**
 * The profile default this exact model can actually take, for DESCRIBING it.
 * A configured level the model does not support yields none rather than
 * throwing: `resolveModel` builds the model catalog, and a catalog that fails
 * takes its whole provider out of every picker — so one mis-set profile field
 * would hide every model on the route, including the ones that support the
 * level. The request path still refuses, which is where a bad configuration
 * belongs: describing what a model can do must not fail because a deployment
 * asked it for something it cannot.
 * @param model - the resolved model descriptor.
 * @param effort - the profile's configured level.
 * @returns the level when this model supports it, otherwise undefined.
 */
function describableReasoningLevel(
  model: Model<Api>,
  effort: ReasoningEffortIdType | ModelThinkingLevel,
): ModelThinkingLevel | undefined {
  return getSupportedThinkingLevels(model).some(level => level === effort)
    ? effort as ModelThinkingLevel
    : undefined
}

/**
 * The level a request that names no effort runs at, when the profile
 * configures none. pi-ai has no level for "the provider's own default": it
 * treats a request without an effort as `off`, and each protocol decides what
 * that sends, as the profile's `reasoningEfforts` field documents. A model
 * without `off` has no such level to report and so has no default.
 * @param model - the resolved model descriptor.
 * @returns `off` when this model supports it, otherwise undefined.
 */
function impliedReasoningLevel(model: Model<Api>): ModelThinkingLevel | undefined {
  return getSupportedThinkingLevels(model).find(level => level === 'off')
}

/** Validate an explicit Harness/profile effort without invoking pi-ai's clamp. */
function resolveReasoningLevel(
  model: Model<Api>,
  effort: ReasoningEffortIdType | ModelThinkingLevel | undefined,
): ModelThinkingLevel | undefined {
  if (effort === undefined) return undefined
  const supported = getSupportedThinkingLevels(model)
  if (supported.some(level => level === effort)) return effort as ModelThinkingLevel
  throw new LlmError(
    `pi-ai provider "${model.provider}" model "${model.id}" does not support reasoning effort "${effort}"`,
    'UNSUPPORTED_REASONING_EFFORT',
  )
}

/**
 * Selectable reasoning efforts for one model, or nothing at all.
 *
 * A model that carries no reasoning metadata — every hand-declared one, and
 * every catalog model pi-ai marks as non-reasoning — is reported by pi-ai as
 * supporting the single level `off`. Passing that through would offer a control
 * that cannot do what it says: `off` is translated to *omitting* the reasoning
 * option, which for such a model is byte-for-byte the same request as naming no
 * effort — so a provider whose own default is to think would keep thinking with
 * `off` selected. Omitting `reasoning` entirely is the seam's way of saying the
 * capability is unavailable, which leaves the surface offering only the
 * provider's default.
 * @param model - the resolved model descriptor.
 * @param defaultLevel - the profile's configured effort, or the level a request that names none runs at.
 * @returns the `reasoning` field, or an empty object when none can be offered.
 */
function reasoningInfo(
  model: Model<Api>,
  defaultLevel: ModelThinkingLevel | undefined,
): Pick<LlmResolvedModelInfo, 'reasoning'> | Record<string, never> {
  if (!model.reasoning) return {}
  const levels = getSupportedThinkingLevels(model)
  return {
    reasoning: {
      efforts: levels.map(level => ({
        id: brandString<ReasoningEffortIdType>(level),
        name: `${level.charAt(0).toUpperCase()}${level.slice(1)}`,
      })),
      ...defaultLevel === undefined ? {} : { defaultEffort: brandString<ReasoningEffortIdType>(defaultLevel) },
    },
  }
}

/** Native header TypeErrors can echo credentials; other plugin errors own their public message. */
function requestHeaderDiagnostic(error: unknown): string {
  if (error instanceof TypeError) {
    return 'TypeError during header preparation; check the contributing plugin\'s header names, values, and configuration'
  }
  return error instanceof Error
    ? error.message
    : 'the contributing plugin threw a non-Error value; throw an Error with a safe diagnostic'
}

/** Prepare request-owned headers without allowing contributors to replace attribution. */
function requestHeaders(
  configured: Readonly<Record<string, string>> | undefined,
  options: GenerateOptions<string>,
  baseURL: string,
  prepare: PiAiAdapterOptions['prepareHeaders'],
): Record<string, string> {
  try {
    const initial = new Headers()
    // Profile aliases overwrite case-insensitively; the Headers constructor appends them.
    for (const [name, value] of Object.entries(configured ?? {})) initial.set(name, value)
    const request: PiAiRequestHeaderContext = Object.freeze({
      provider: options.provider,
      model: options.model,
      baseURL,
      ...options.sessionId === undefined ? {} : { sessionId: options.sessionId },
      ...options.purpose === undefined ? {} : { purpose: options.purpose },
    })
    const headers = prepare === undefined ? initial : prepare(request, initial)
    for (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value)
    return Object.fromEntries(headers)
  } catch (error) {
    throw new LlmError(
      `pi-ai request header preparation failed for provider "${options.provider}": ${requestHeaderDiagnostic(error)}`,
      'REQUEST_HEADERS', { cause: error },
    )
  }
}

/**
 * pi-ai-backed multi-provider adapter. Each operation reads the current
 * profiles, so a configuration change reaches the next request without a
 * restart; model descriptors come from the collection those profiles built.
 */
export class PiAiAdapter extends LlmAdapter {
  private snapshot: PiAiSnapshot | undefined
  private readonly activeKinf = new Map<ActiveKinfRequest['sessionId'], ActiveKinfRequest>()
  readonly #kinfScopeKey = randomBytes(32)
  private benchmarks?: { snapshot: PiAiSnapshot; time: number; profiles: Promise<Map<string, ModelPerformance>> }

  constructor(private readonly config: PiAiAdapterOptions) {
    super()
  }

  override imageRequestPricing(provider: string, model: string): LlmImageRequestPricing | undefined {
    const snapshot = this.current()
    const selected = snapshot.models.getModel(provider, model)
    if (selected === undefined) return undefined
    if (!selected.input.includes('image')) {
      return { priceImages: images => images.map(({ attachment }) => ({ visualTokens: 0, text: textOnlyImageText(attachment) })) }
    }
    const budget = resolveImageRequestBudget(selected, this.profileOf(snapshot, provider))
    // pi-ai counts image occurrences independently of their encoded bytes.
    const visualTokens = estimateTextAndImageContentTokens([{ type: 'image', mimeType: 'image/png', data: '' }])
    return {
      priceImages: (images) => {
        const attachments = this.config.resolveAttachments?.()
        return images.map(({ attachment, offloaded }) => {
          const access = attachments === undefined ? undefined : this.config.resolveImageAccess?.(attachments, attachment)
          if (offloaded) return { visualTokens: 0, text: offloadedImageText(attachment, access) }
          const target = requestImageTarget(attachment, budget)
          return { visualTokens, text: requestImageHandleText(attachment, target, access) }
        })
      },
    }
  }

  override imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef) {
    const snapshot = this.current()
    const selected = this.modelOf(snapshot, provider, model)
    const profile = this.profileOf(snapshot, provider)
    return requestImageTarget(image, resolveImageRequestBudget(selected, profile))
  }

  /**
   * The snapshot for the current profiles. Resolution memoizes its result, so
   * an unchanged configuration is recognized by identity; a changed one gets a
   * brand-new collection, leaving any snapshot an operation already captured
   * untouched for as long as that operation holds it.
   */
  private current(): PiAiSnapshot {
    const profiles = this.config.profiles()
    if (this.snapshot?.profiles === profiles) return this.snapshot
    const models: MutableModels = createModels(this.config.auth)
    for (const profile of profiles.values()) {
      if (profile.piProvider !== undefined) models.setProvider(profile.piProvider)
    }
    this.snapshot = { profiles, models }
    return this.snapshot
  }

  /** The profile for one route within one snapshot, or the not-owned failure. */
  private profileOf(snapshot: PiAiSnapshot, provider: string): ResolvedPiAiProviderProfile {
    const profile = snapshot.profiles.get(provider)
    if (profile === undefined) {
      throw new LlmError(`pi-ai adapter does not own provider "${provider}"`, 'NO_ADAPTER')
    }
    return profile
  }

  /** The configured descriptor for one exact route/model pair within one snapshot. */
  private modelOf(snapshot: PiAiSnapshot, provider: string, model: string): Model<Api> {
    const profile = this.profileOf(snapshot, provider)
    const pending = profile.pendingModels.get(model)
    if (pending !== undefined) {
      throw new LlmError(`Model "${provider}/${model}" is pending. ${pending.reason}`, 'MODEL_PENDING')
    }
    const failure = profile.modelErrors.get(model)
      ?? (profile.piProvider === undefined ? profile.catalogError : undefined)
    if (failure !== undefined) throw new LlmError(failure, 'INVALID_CONFIG')
    const resolved = snapshot.models.getModel(provider, model)
    if (resolved === undefined) {
      throw new LlmError(`pi-ai provider "${provider}" has no configured model "${model}"`, 'UNKNOWN_MODEL')
    }
    return resolved
  }

  override providerInfo(provider: string): LlmProviderInfo {
    // The configured name, not the route key: `displayName` exists so a
    // deployment can label a route, and a label only the configuration surface
    // reads would leave every selector showing the raw key.
    const profile = this.current().profiles.get(provider)
    return {
      id: provider,
      name: profile?.displayName ?? provider,
      ...profile?.picker === undefined ? {} : { picker: structuredClone(profile.picker) },
    }
  }

  override providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined {
    return this.current().profiles.get(provider)?.retryPolicy
  }

  override modelPendingReason(provider: string, model: string): string | undefined {
    return this.current().profiles.get(provider)?.pendingModels.get(model)?.reason
  }

  override modelManualChatOnly(provider: string, model: string): boolean {
    return this.current().profiles.get(provider)?.manualChatModels?.has(model) === true
  }

  override modelForegroundTools(provider: string, model: string): boolean {
    return this.current().profiles.get(provider)?.foregroundToolModels?.has(model) === true
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve().then(async () => {
      const snapshot = this.current()
      const profile = this.profileOf(snapshot, provider)
      const pending: LlmModelInfo[] = Array.from(profile.pendingModels, ([id, entry]) => ({
        provider, id, name: entry.name, description: entry.reason, badge: { text: 'Pending', tone: 'warning' },
        ...provider === 'kinf-litellm' ? { automaticPlacement: false } : {},
      }))
      if (profile.piProvider === undefined) return pending
      try { await this.config.resolveApiKey(provider, profile) }
      catch (error) {
        if (error instanceof LlmError && error.code === 'MISSING_CREDENTIAL') return pending
        throw error
      }
      const measurements = provider === 'kinf-litellm' ? await this.measuredModels(snapshot) : undefined
      const executable = snapshot.models.getModels(provider).map((model): LlmModelInfo => {
        const performance = measurements?.get(model.id)
        return {
          provider,
          id: model.id,
          name: model.name,
          ...performance && { performance },
          ...provider === 'kinf-litellm' ? { automaticPlacement: /^auto@[a-z][a-z0-9-]{0,62}$/.test(model.id) } : {},
          ...profile.foregroundToolModels?.has(model.id) ? {
            badge: { text: 'Tools', tone: 'info' },
            description: 'Select to run a foreground turn with Session tools. Automatic use is disabled.',
          } : {},
          ...profile.manualChatModels?.has(model.id) ? {
            badge: { text: 'Manual Chat only', tone: 'warning' },
            description: 'Select this model in a Chat only session. Tools and automatic use are disabled.',
          } : {},
          inputModalities: profile.kinfResidentInstance === undefined ? [...model.input] : ['text'],
        }
      })
      return [...executable, ...pending]
    })
  }

  override resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return Promise.resolve().then(() => {
      const snapshot = this.current()
      const pending = this.profileOf(snapshot, provider).pendingModels.get(model)
      if (pending !== undefined) return { provider, id: model, name: pending.name, description: pending.reason }
      return this.modelInfo(snapshot, provider, model)
    })
  }

  private modelInfo(snapshot: PiAiSnapshot, provider: string, model: string): LlmResolvedModelInfo {
    const profile = this.profileOf(snapshot, provider)
    const resolvedModel = this.modelOf(snapshot, provider, model)
    // Only a cap the deployment configured is a request default; the
    // catalog's `maxTokens` sizes the model and stops there.
    const configuredMaxTokens = profile.configuredMaxTokens.get(model)
    if (profile.kinfResidentInstance !== undefined) {
      const { systemPromptUpdate } = conversationUpdates(resolvedModel)
      return {
        provider,
        id: model,
        name: resolvedModel.name,
        context: { contextWindow: resolvedModel.contextWindow },
        inputModalities: ['text'],
        nativeTools: false,
        inputProjectionPolicy: 'reject',
        ...systemPromptUpdate === undefined ? {} : { systemPromptUpdate },
        ...configuredMaxTokens === undefined ? {} : { defaultMaxTokens: configuredMaxTokens },
      }
    }
    // A configured level this model cannot take describes as no default, so
    // the request path still refuses it instead of running at off.
    const defaultLevel = profile.reasoning === undefined
      ? impliedReasoningLevel(resolvedModel)
      : describableReasoningLevel(resolvedModel, profile.reasoning)
    return {
      provider,
      id: model,
      name: resolvedModel.name,
      inputModalities: [...resolvedModel.input],
      ...profile.manualChatModels?.has(model) ? { nativeTools: false, inputProjectionPolicy: 'reject' as const } : {},
      ...profile.foregroundToolModels?.has(model) ? { nativeTools: true, inputProjectionPolicy: 'reject' as const } : {},
      context: { contextWindow: resolvedModel.contextWindow },
      ...configuredMaxTokens === undefined ? {} : { defaultMaxTokens: configuredMaxTokens },
      ...reasoningInfo(resolvedModel, defaultLevel),
      ...conversationUpdates(resolvedModel),
    }
  }

  override async observeResident(provider: string, signal?: AbortSignal): Promise<ResidentTarget | undefined> {
    const snapshot = this.current()
    const profile = this.profileOf(snapshot, provider)
    const { baseURL, kinfResidentInstance: instance } = profile
    if (!instance || !baseURL) throw new LlmError('resident-only provider required', 'INVALID_CONFIG')
    const apiKey = await this.config.resolveApiKey(provider, profile)
    if (!apiKey) throw new LlmError('resident observation requires its scoped credential', 'MISSING_CREDENTIAL')
    const target = await observeKinfResident({
      instance, baseURL, apiKey, headers: {}, timeoutMs: profile.timeoutMs ?? Math.ceil(profile.streamIdleTimeoutMs),
    }, signal)
    if (!target || profile.pendingModels.has(target.model) || profile.manualChatModels?.has(target.model)
      || profile.foregroundToolModels?.has(target.model)
      || !snapshot.models.getModel(provider, target.model)) return undefined
    const descriptor = this.modelOf(snapshot, provider, target.model)
    if (!descriptor.input.includes('text') || descriptor.baseUrl !== baseURL) return undefined
    return {
      ...target,
      contextWindow: Math.min(target.contextWindow, descriptor.contextWindow),
      maxOutput: Math.min(target.maxOutput, descriptor.maxTokens),
    }
  }

  override prepareCall(provider: string, model: string, _signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const snapshot = this.current()
    const profile = this.profileOf(snapshot, provider)
    const instance = profile.kinfResidentInstance
    const info = this.modelInfo(snapshot, provider, model)
    if (instance !== undefined) {
      const descriptor = this.modelOf(snapshot, provider, model)
      const supportsMidConvoSystemMessages = info.systemPromptUpdate === 'in-history'
      return Promise.resolve({
        model: info,
        stream: () => this.requireKinfPricing(),
        preparePricedRequest: async (options) => {
          if (options.provider !== provider || options.model !== model) {
            throw new LlmError('the request does not match the prepared KINF resident route', 'INVALID_PREPARED_CALL')
          }
          options.signal?.throwIfAborted()
          const apiKey = await this.config.resolveApiKey(provider, profile)
          options.signal?.throwIfAborted()
          if (apiKey === undefined) {
            throw new LlmError('the KINF resident route requires its scoped credential', 'MISSING_CREDENTIAL')
          }
          return prepareKinfResidentChat(options, {
            baseURL: descriptor.baseUrl,
            instance,
            apiKey,
            contextWindow: descriptor.contextWindow,
            supportsMidConvoSystemMessages,
            timeoutMs: profile.timeoutMs ?? Math.ceil(profile.streamIdleTimeoutMs),
            headers: requestHeaders(profile.headers, options, descriptor.baseUrl, this.config.prepareHeaders),
          }, this.config.onResidentTiming)
        },
      })
    }
    return Promise.resolve({
      model: info,
      stream: options => this.streamWithSnapshot(options, snapshot),
    })
  }

  private requireKinfPricing(): never {
    throw new LlmError('the KINF resident route requires a prepared input count', 'INVALID_PREPARED_CALL')
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamWithSnapshot(options, this.current())
  }

  private async observation(snapshot: PiAiSnapshot, signal?: AbortSignal) {
    const resident = snapshot.profiles.get('kinf-resident-summary')
    if (!resident?.kinfResidentInstance || !resident.baseURL || !resident.apiKeyEnv || signal?.aborted) return
    try {
      const apiKey = await this.config.resolveApiKey(resident.provider, resident)
      if (apiKey) return await readKinfSnapshot({
        baseURL: resident.baseURL, instance: resident.kinfResidentInstance, apiKey,
      }, signal)
    } catch {
      // A failed observation must never retry, cancel or obscure inference.
    }
    return undefined
  }

  private measuredModels(snapshot: PiAiSnapshot): Promise<Map<string, ModelPerformance>> {
    const now = Date.now()
    if (this.benchmarks?.snapshot === snapshot && now - this.benchmarks.time < 30000) return this.benchmarks.profiles
    const profiles = this.observation(snapshot).then(data => data ? kinfMeasurements(data) : new Map<string, ModelPerformance>())
    this.benchmarks = { snapshot, time: now, profiles }
    return profiles
  }

  override requestProgress(sessionId: ActiveKinfRequest['sessionId'], signal: AbortSignal) {
    const active = this.activeKinf.get(sessionId)
    if (!active || active.signal.aborted || signal.aborted) return
    // Share a read between views of the same Session. Closing a viewer never cancels generation.
    const now = Date.now()
    if (!active.reading || now - active.reading.time >= 1000) {
      const result = this.observation(active.snapshot, active.signal).then((data): ModelRequestProgress | null => {
        if (active.signal.aborted || this.activeKinf.get(sessionId) !== active) return null
        return data ? kinfProgress(data, active) : { phase: 'unavailable' }
      })
      active.reading = { time: now, result }
    }
    return active.reading.result.then(value =>
      signal.aborted || active.signal.aborted || this.activeKinf.get(sessionId) !== active ? null : value)
  }

  /** Preserve the selector for replay. A delivered receipt alone can label the actual route. */
  private async kinfFinish(
    chunk: Extract<StreamChunk, { type: 'finish' }>,
    snapshot: PiAiSnapshot,
    started: number,
    signal: AbortSignal,
    requested: string,
    partial: boolean,
    active?: ActiveKinfRequest,
  ): Promise<StreamChunk> {
    if (chunk.reason.kind === 'error') {
      const failure = chunk.reason.failure
      if (!['SERVER', 'PI_AI_ERROR', 'TRANSPORT', 'INVALID_REQUEST'].includes(failure.code)
        && !(partial && failure.code === 'TIMEOUT')) return chunk
      // LiteLLM can return the same HTTP status for a broken stream and a
      // model refusal. Only a fresh native receipt identifies the latter.
      const data = active && await this.observation(snapshot, signal)
      signal.throwIfAborted()
      let code: 'KINF_TOOL_ARGUMENTS_REJECTED' | 'KINF_RESPONSE_INTERRUPTED'
      if (data && kinfRejectedTool(data, active)) code = 'KINF_TOOL_ARGUMENTS_REJECTED'
      else if (partial) code = 'KINF_RESPONSE_INTERRUPTED'
      else return chunk
      return { ...chunk, reason: { kind: 'error', failure: { ...failure, code } } }
    }
    const replay = chunk.replayState
    if (!replay || typeof replay.response !== 'object' || replay.response === null) return chunk
    const { responseModel: _alias, kinfTimings: _untrusted, ...response } = replay.response as Record<string, unknown>
    const id = response.responseId
    if (typeof id === 'string' && /^kinf-[0-9]{1,20}-[0-9]{1,20}$/.test(id)
      && (!active || id === active.id) && !signal.aborted) {
      const data = await this.observation(snapshot, signal)
      const job = data && deliveredKinfJob(data, id, started)
      if (job && (requested.startsWith('auto@') || requested === job.model)) {
        response.responseModel = job.model
        const timings = kinfTimings(job)
        if (timings) response.kinfTimings = timings
      }
    }
    return { ...chunk, replayState: { ...replay, response } }
  }

  private async * streamWithSnapshot(
    options: GenerateOptions,
    snapshot: PiAiSnapshot,
  ): AsyncIterable<StreamChunk> {
    if (options.stop !== undefined) {
      throw new LlmError('llm-pi-ai does not support GenerateOptions.stop', 'UNSUPPORTED_OPTION')
    }
    // One capture per stream call, taken before any await: the profile, the
    // model descriptor, and the collection all come from the same immutable
    // snapshot, and the credential freezes with them. A configuration change
    // mid-request builds a separate snapshot, so this request finishes under
    // the one it started with and the next call picks up the new one.
    const profile = this.profileOf(snapshot, options.provider)
    if (profile.kinfResidentInstance !== undefined) this.requireKinfPricing()
    const model = this.modelOf(snapshot, options.provider, options.model)
    const foreground = profile.foregroundToolModels?.has(options.model)
    if (foreground && (options.sessionId === undefined || (options as GenerateOptions<string>).purpose !== undefined
      || this.config.admitManualChat?.(options) !== true)) {
      throw new LlmError('Select this model explicitly for a new owner turn with tools.', 'UNSUPPORTED_OPTION')
    }
    if (profile.manualChatModels?.has(options.model)
      && (options.sessionId === undefined || (options as GenerateOptions<string>).purpose !== undefined || options.tools?.length
        || this.config.admitManualChat?.(options) !== true)) {
      throw new LlmError('This model needs an explicit Chat only selection and a new owner message.', 'UNSUPPORTED_OPTION')
    }
    const updates = conversationUpdates(model)
    // pi-ai collapses Anthropic tool updates without an initially active declaration.
    const tools = options.tools ?? []
    const needsPlaceholder = model.api === 'anthropic-messages' && updates.toolUpdate === 'in-history'
      && tools.every(tool => tool.deferLoading === true)
      && options.messages.some(message => message.role === 'developer'
        && message.content.some(block => block.type === 'tool-addition' || block.type === 'tool-removal'))
    const request = needsPlaceholder
      ? { ...options, tools: [ANTHROPIC_TOOL_UPDATE_PLACEHOLDER, ...tools] }
      : options
    const reasoning = resolveReasoningLevel(
      model,
      options.reasoningEffort ?? profile.reasoning,
    )
    const apiKey = await this.config.resolveApiKey(options.provider, profile)

    const consumer = new AbortController()
    const upstream = options.signal === undefined
      ? consumer.signal
      : AbortSignal.any([options.signal, consumer.signal])
    const manualTimeout = profile.manualChatTimeouts?.get(options.model)
    const streamIdleTimeoutMs = manualTimeout ?? profile.streamIdleTimeoutMs
    using watchdog = idleWatchdog(upstream, streamIdleTimeoutMs, 'LLM_STREAM_IDLE_TIMEOUT')
    let active: ActiveKinfRequest | undefined
    let partial = false

    try {
      const containsImage = options.messages.some(message => contentHasImage(message.content))
      if (containsImage && !model.input.includes('image')) {
        throw new LlmError(`pi-ai model "${model.id}" does not support image input`, 'UNSUPPORTED_CONTENT')
      }
      const attachments = containsImage ? this.config.resolveAttachments?.() : undefined
      if (containsImage && attachments === undefined) {
        throw new LlmError('pi-ai image input requires the durable attachment service', 'UNSUPPORTED_CONTENT')
      }
      const onReplayDegrade = (reason: string): void => {
        this.config.onReplayDegrade?.({ provider: options.provider, model: options.model, reason })
      }
      const prefixDigests: PrefixDigests = new Map()
      const convertedHistory = attachments === undefined
        ? toPiContext(request, undefined, onReplayDegrade, updates.systemPromptUpdate === 'in-history', prefixDigests)
        : await toPiContext({ ...request, signal: watchdog.signal }, {
          attachments,
          resolveImageAccess: ref => this.config.resolveImageAccess?.(attachments, ref),
          maxRequestImageBytes: profile.maxRequestImageBytes,
          maxRequestImages: profile.maxRequestImages,
          imageOffloadCountQuantum: profile.imageOffloadCountQuantum,
          requestImagePolicy: resolveImageRequestBudget(model, profile),
        }, onReplayDegrade, updates.systemPromptUpdate === 'in-history', prefixDigests)
      // Some non-reasoning Chat Completions endpoints stream reasoning_content
      // but reject it on input. A route that transports thinking as text
      // already keeps it out of that field and keeps pi-ai's conversion.
      const converted = model.api === 'openai-completions' && !model.reasoning
        && (model as Model<'openai-completions'>).compat?.requiresThinkingAsText !== true
        ? omitOpenAICompletionsReasoningFields(convertedHistory)
        : convertedHistory
      const manualThinking = model.reasoning && reasoning !== undefined && reasoning !== 'off'
        && (model as Model<'anthropic-messages'>).compat?.forceAdaptiveThinking !== true
      const { context, digest } = bindThinkingToPrefix(converted, model.api, prefixDigests, manualThinking, (count) => {
        this.config.onThinkingOmitted?.({ provider: options.provider, model: options.model, count })
      })
      // The last response decides: pi-ai reports each one, and a call it
      // resends ends on the response to the request it sent last.
      let lastResponse: ProviderResponse | undefined
      const kinf = options.provider === 'kinf-litellm' && model.api === 'openai-completions'
        && /^(?:auto@[a-z][a-z0-9-]{0,62}|chat-[a-zA-Z0-9_-]{1,95})$/.test(options.model)
      const started = Date.now()
      const streamOptions: SimpleStreamOptions = {
        ...profileOptions(profile, reasoning, apiKey),
        ...manualTimeout === undefined ? {} : { timeoutMs: manualTimeout },
        onResponse: (response) => { lastResponse = response },
        ...options.temperature === undefined ? {} : { temperature: options.temperature },
        ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
        ...options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) },
        signal: watchdog.signal,
        headers: requestHeaders(profile.headers, options, model.baseUrl, this.config.prepareHeaders),
      }
      const sessionId = options.sessionId
      const kinfChat = kinf && sessionId !== undefined
        && (options as GenerateOptions<string>).purpose === undefined && !options.residentBinding
      if (kinf && streamOptions.headers?.['x-kinf-prompt-scope'] !== undefined) {
        throw new LlmError('X-Kinf-Prompt-Scope is reserved for the submitting Session.', 'REQUEST_HEADERS')
      }
      if (kinfChat && sessionId
        && snapshot.profiles.get('kinf-resident-summary')?.kinfResidentInstance
        && !Object.keys(streamOptions.headers ?? {}).some(key => key.toLowerCase() === 'x-request-id')) {
        streamOptions.onPayload = (payload) => {
          if (!payload || typeof payload !== 'object' || Array.isArray(payload) || 'extra_headers' in payload) return
          active = { sessionId, snapshot, started, model: options.model, signal: watchdog.signal, id: kinfRequestId() }
          this.activeKinf.set(sessionId, active)
          // This value correlates adjacent prompts without exposing a Session ID
          // or enabling durable model affinity. Each attempt still has its own ID.
          const scope = createHmac('sha256', this.#kinfScopeKey)
            .update(JSON.stringify([model.baseUrl, options.model, sessionId])).digest('hex')
          return { ...payload, extra_headers: { 'X-Request-ID': active.id, 'X-Kinf-Prompt-Scope': scope } }
        }
      }
      // pi-ai streamSimple reserves 4096 extra input tokens, forcing one
      // output token even for an empty 2K context. Use the protocol stream
      // for those tiny manual chats and capped foreground tools. Preserve
      // smaller caller limits and the native owner's real window check.
      const manualCap = foreground || (options.provider === 'kinf-litellm' && model.api === 'openai-completions'
        && !model.reasoning && model.input.length === 1 && model.input[0] === 'text'
        && model.contextWindow <= 4096 && profile.manualChatModels?.has(options.model))
        ? profile.configuredMaxTokens.get(options.model)
        : undefined
      const events = manualCap === undefined
        ? snapshot.models.streamSimple(model, context, streamOptions)
        : snapshot.models.stream(model, context, {
          ...streamOptions,
          maxTokens: Math.min(manualCap, options.maxTokens ?? manualCap),
        })
      const chunks = toStreamChunks(events, model.contextWindow, options.signal, model.id, digest, () => lastResponse)
      const iterator = chunks[Symbol.asyncIterator]()
      let exhausted = false
      try {
        while (true) {
          const result = await watchdog.next(iterator)
          if (result.done) {
            exhausted = true
            return
          }
          const chunk = result.value
          if (kinf && chunk.type === 'finish' && (active || options.model.startsWith('auto@') || (partial && chunk.reason.kind === 'error'))) {
            yield await this.kinfFinish(chunk, snapshot, started, watchdog.signal, options.model, partial, active)
          } else {
            if (kinfChat && hasKinfOutput(chunk)) partial = true
            yield chunk
          }
        }
      } finally {
        if (!exhausted) {
          consumer.abort('pi-ai stream consumer stopped')
          // A demand the deadline abandoned can stay pending forever, and this
          // generator queues its return behind it; the abort above owns SDK termination.
          /* v8 ignore next -- the detached drain only rejects while unwinding an abandoned stream. */
          void iterator.return(undefined).catch(() => {})
        }
      }
    } catch (error: unknown) {
      if (timeoutOf(watchdog.signal, 'LLM_STREAM_IDLE_TIMEOUT') !== undefined) {
        const message = `pi-ai stream idle timeout after ${streamIdleTimeoutMs}ms`
        if (partial) throw LlmError.fromFailure({ message, code: 'KINF_RESPONSE_INTERRUPTED' }, { cause: error })
        throw new LlmError(message, 'TIMEOUT', { cause: error })
      }
      if (options.signal?.aborted) {
        throw new LlmError('pi-ai request aborted by caller', 'ABORTED', { cause: error })
      }
      throw error
    } finally {
      if (active && this.activeKinf.get(active.sessionId) === active) this.activeKinf.delete(active.sessionId)
      consumer.abort('pi-ai stream consumer stopped')
    }
  }
}
