/**
 * Exact pricing and one-shot delivery for direct KINF resident Chat.
 * @module dsh-llm-pi-ai/kinf-resident-chat
 */

import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ResidentCallBinding, ResidentTarget } from '@deepseek-ai/dsh-llm'
import { attributionHeaders, LlmError } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { GenerateOptions, PricedAdapterRequest, ProviderRequestId, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { sanitizeSurrogates } from '@earendil-works/pi-ai/utils/sanitize-unicode'
import { toPiAssistant } from './replay.ts'

const RESIDENT_CONTRACT = 'kinf.resident-only.v1'
const COUNT_CONTRACT = 'kinf.resident-input-count.v1'
const IDENTITY_CONTRACT = 'kinf.llamacpp.input_count_identity.v1'
const TOKENIZER_RECIPE = 'llamacpp.gguf.add_special.parse_special.v1'
const CHAT_PATH = '/kinf/resident/v1/chat/completions'
const COUNT_DEADLINE_MS = 10_000
const COUNT_SPACING_MS = 250
const REQUEST_BYTES = 1024 * 1024
const RESPONSE_BYTES = 4 * 1024 * 1024
const HEX_DIGEST = /^[0-9a-f]{64}$/
const NATIVE_NAME = /^[A-Za-z0-9_-]{1,100}$/
const TRANSPORT_HEADERS = new Set([
  'connection', 'content-encoding', 'content-length', 'cookie', 'expect', 'host',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'x-request-id',
])

const COUNT_IDENTITY_FIELDS = [
  'runtime_version', 'executable_sha256', 'implementation_sha256', 'model_revision', 'target_sha256',
] as const

/** Captured configuration and scoped credential for one direct resident route. */
export interface KinfResidentRoute {
  readonly baseURL: string
  readonly instance: string
  readonly apiKey: string
  readonly contextWindow: number
  readonly timeoutMs: number
  readonly headers: Readonly<Record<string, string>>
  /** Keep an in-history system update as system text when the selected model supports it. */
  readonly supportsMidConvoSystemMessages?: boolean
}

/**
 * Resolve the exact native listener used for resident pricing and generation.
 * @param baseURL - configured IPv4 loopback Chat API URL with an explicit port.
 * @returns the listener URL without the OpenAI-compatible API path.
 */
export function kinfResidentOrigin(baseURL: string): URL {
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/v1\/?$/.test(baseURL)) {
    throw new LlmError('KINF resident Chat requires a direct http://127.0.0.1:<port>/v1 endpoint', 'INVALID_CONFIG')
  }
  try {
    return new URL('/', baseURL)
  } catch (_invalidPort) {
    throw new LlmError('KINF resident Chat requires a valid loopback port', 'INVALID_CONFIG')
  }
}

type JsonObject = Record<string, unknown>

function object(value: unknown): JsonObject | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as JsonObject
}

function whole(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function digest(value: unknown): value is string {
  return typeof value === 'string' && HEX_DIGEST.test(value)
}

function invalidReply(): LlmError {
  return new LlmError('KINF resident Chat returned invalid or mismatched evidence', 'INVALID_RESPONSE')
}

function wireToken(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:+/-]{1,128}$/.test(value)
    || value.startsWith('/') || value.includes('..')) throw invalidReply()
  return value
}

function matchesFields(value: unknown, expected: Readonly<Record<string, string>>): boolean {
  const row = object(value)
  return row !== undefined && Object.entries(expected).every(([key, field]) => row[key] === field)
}

type TextMessage = { role: 'system' | 'user' | 'assistant'; content: string }

/** Project the plain OpenAI history accepted by the resident Chat renderer. */
function projectText(options: GenerateOptions<string>, supportsMidConvoSystemMessages: boolean): TextMessage[] {
  if (options.purpose !== 'compaction' || options.tools?.length || options.toolHistory !== undefined
    || options.stop !== undefined
    || (options.reasoningEffort !== undefined && options.reasoningEffort !== 'off')
    || (options.temperature !== undefined && options.temperature !== 0)) {
    throw new LlmError('KINF resident Chat accepts only text compaction with the native sampling policy', 'UNSUPPORTED_OPTION')
  }
  const system = options.system ? [options.system] : []
  const history: TextMessage[] = []
  let leadingSystem = true
  for (const message of options.messages) {
    const { role, content } = message
    if ((role !== 'system' && role !== 'user' && role !== 'assistant') || content.some(block => block.type !== 'text')) {
      throw new LlmError('KINF resident Chat accepts only system, user and assistant text', 'UNSUPPORTED_CONTENT')
    }
    if (role === 'system') {
      const text = extractTextContent(content, { separator: '\n\n', trim: true })
      if (text.length > 0) {
        if (leadingSystem) system.push(text)
        else if (supportsMidConvoSystemMessages) history.push({ role, content: sanitizeSurrogates(text) })
        else {
          const reminder = text.replaceAll('</system-reminder>', '<\\/system-reminder>')
          history.push({ role: 'user', content: sanitizeSurrogates(`<system-reminder>\n${reminder}\n</system-reminder>`) })
        }
      }
      continue
    }
    leadingSystem = false
    if (role === 'assistant') {
      const assistant = toPiAssistant(message)
      if (assistant.stopReason === 'error' || assistant.stopReason === 'aborted') continue
      const text = assistant.content
        .flatMap(block => block.type === 'text' && block.text.trim().length > 0 ? [sanitizeSurrogates(block.text)] : [])
        .join('')
      if (text.length > 0) history.push({ role, content: text })
      continue
    }
    const nonempty = content.filter(block => block.type === 'text' && block.text.length > 0)
    const text = extractTextContent(nonempty, { separator: '\n\n' })
    if (text.length > 0) history.push({ role, content: sanitizeSurrogates(text) })
  }
  if (system.length > 0) history.unshift({ role: 'system', content: sanitizeSurrogates(system.join('\n\n')) })
  if (history.length === 0) throw new LlmError('KINF resident Chat requires text input', 'INVALID_REQUEST')
  return history
}

function readObservation(payload: unknown, instance: string, model: string) {
  const observation = object(payload)
  const host = object(observation?.host)
  if (observation?.schema !== 'kinf.host-observation.v1' || observation.complete !== true
    || !Array.isArray(observation.models) || host?.instance !== instance || host.mode !== 'mservice'
    || host.logical_model !== model || host.ready !== true
    || host.resident_only_admission_open !== true || host.resident_only_contract !== RESIDENT_CONTRACT) {
    throw new LlmError('KINF resident Chat has no matching ready deployment accepting resident work', 'INVALID_RESPONSE')
  }
  const identity = {
    instance,
    host_generation: wireToken(host.host_generation),
    serving_variant_id: wireToken(host.serving_variant_id),
    serving_variant_revision: wireToken(host.serving_variant_revision),
    model_artifact: wireToken(host.model_artifact),
    artifact_revision: wireToken(host.artifact_revision),
    target_config_revision: wireToken(host.target_config_revision),
    resident_generation: wireToken(host.resident_generation),
  }
  const rows = observation.models.map(object).filter(row => row?.logical_model === model
    && row.instance === instance && row.loaded === true && row.ready === true)
  const row = rows[0]
  if (rows.length !== 1 || row === undefined
    || !Array.isArray(row.operations) || row.operations.length !== 1 || row.operations[0] !== 'chat'
    || !matchesFields(row, {
      serving_variant_id: identity.serving_variant_id,
      serving_variant_revision: identity.serving_variant_revision,
      model_artifact: identity.model_artifact,
      target_config_revision: identity.target_config_revision,
    })) throw invalidReply()
  const budget = object(row.resident_only_budget)
  const contextWindow = budget?.context_tokens
  const maxOutput = budget?.max_output_tokens
  if (!whole(contextWindow) || !whole(maxOutput) || maxOutput < 1 || contextWindow <= maxOutput
    || (budget?.max_input_tokens_at_max_output !== undefined
      && budget.max_input_tokens_at_max_output !== contextWindow - maxOutput)) throw invalidReply()
  const runtime = object(host.llamacpp)
  if (runtime === undefined || runtime.runtime_version !== host.runtime_generation
    || runtime.model_revision !== identity.artifact_revision || !digest(runtime.executable_sha256)
    || !digest(runtime.implementation_sha256) || !digest(runtime.target_sha256)) throw invalidReply()
  const countedRuntime = {
    runtime_version: wireToken(runtime.runtime_version),
    model_revision: runtime.model_revision,
    executable_sha256: runtime.executable_sha256,
    implementation_sha256: runtime.implementation_sha256,
    target_sha256: runtime.target_sha256,
  }
  return { identity, resident: { schema: RESIDENT_CONTRACT, ...identity }, runtime: countedRuntime, contextWindow, maxOutput }
}

function eligibleText(payload: JsonObject, instance: string, model: string): boolean {
  if (!Array.isArray(payload.models)) throw invalidReply()
  const matches = payload.models.map(object).filter(row =>
    row?.logical_model === model && row.instance === instance && row.loaded === true && row.ready === true)
  const row = matches[0]
  if (matches.length !== 1 || !row) throw invalidReply()
  const budget = object(row.resident_only_budget)
  return Array.isArray(row.operations) && row.operations.length === 1 && row.operations[0] === 'chat'
    && Array.isArray(row.capabilities) && row.capabilities.includes('text')
    && !row.capabilities.includes('decision-only') && !row.capabilities.includes('decision_only')
    && whole(budget?.context_tokens) && whole(budget.max_output_tokens)
    && budget.max_output_tokens > 0 && budget.context_tokens > budget.max_output_tokens
}

function bindObservation(origin: URL, payload: JsonObject, observed: ReturnType<typeof readObservation>): ResidentCallBinding {
  const id = observed.identity
  return Object.freeze({
    schema: RESIDENT_CONTRACT, nodeId: wireToken(object(payload.host)?.node_id), observedOrigin: origin.origin,
    instance: id.instance, hostGeneration: id.host_generation, servingVariantId: id.serving_variant_id,
    servingVariantRevision: id.serving_variant_revision, modelArtifact: id.model_artifact,
    artifactRevision: id.artifact_revision, targetConfigRevision: id.target_config_revision,
    residentGeneration: id.resident_generation,
  })
}

/**
 * Query a single configured native listener. The catalog alone never proves residency.
 * @param route - scoped observation capability.
 * @param signal - cancellation shared with the compaction operation.
 * @returns a bounded text target when the active deployment supports counted Chat.
 */
export async function observeKinfResident(
  route: Omit<KinfResidentRoute, 'contextWindow'>, signal?: AbortSignal,
): Promise<ResidentTarget | undefined> {
  const origin = kinfResidentOrigin(route.baseURL)
  const reply = await exchange(origin, '/v1/observations', requestHeaders(route), Math.min(route.timeoutMs, COUNT_DEADLINE_MS), signal)
  if (reply.status !== 200) throw refused(reply, 'observation')
  const host = object(reply.payload.host)
  if (reply.payload.schema !== 'kinf.host-observation.v1' || reply.payload.complete !== true
    || host?.instance !== route.instance || host.mode !== 'mservice') throw invalidReply()
  if (host.ready !== true || host.resident_only_admission_open !== true) return undefined
  const model = wireToken(host.logical_model)
  if (!NATIVE_NAME.test(model) || model === 'auto') throw invalidReply()
  if (host.resident_only_contract !== RESIDENT_CONTRACT || !eligibleText(reply.payload, route.instance, model)) return undefined
  const observed = readObservation(reply.payload, route.instance, model)
  return Object.freeze({
    model, contextWindow: observed.contextWindow, maxOutput: observed.maxOutput,
    binding: bindObservation(origin, reply.payload, observed),
  })
}

function readCount(payload: JsonObject, observed: ReturnType<typeof readObservation>) {
  const receipt = object(payload.count)
  const resident = object(receipt?.resident)
  const identity = object(receipt?.identity)
  const inputTokens = receipt?.prompt_tokens
  const projection = receipt?.projection_sha256
  if (payload.request_contract !== RESIDENT_CONTRACT || payload.accepted !== false || payload.started !== false
    || receipt?.schema !== COUNT_CONTRACT || Object.keys(receipt).length !== 5
    || !whole(inputTokens) || inputTokens < 1 || !digest(projection)
    || resident === undefined || Object.keys(resident).length !== 9 || !matchesFields(resident, observed.resident)
    || identity?.schema !== IDENTITY_CONTRACT || Object.keys(identity).length !== 9
    || identity.tokenizer_recipe !== TOKENIZER_RECIPE || typeof identity.enable_thinking !== 'boolean'
    || !digest(identity.template_sha256)
    || !COUNT_IDENTITY_FIELDS.every(field => identity[field] === observed.runtime[field])) throw invalidReply()
  const identityHash = createHash('sha256')
    .update(JSON.stringify(Object.keys(identity).sort().map(key => [key, identity[key]]))).digest('hex')
  return { receipt, inputTokens, projection, identityHash }
}

function requestHeaders(route: Omit<KinfResidentRoute, 'contextWindow'>, model?: string): Headers {
  if (!NATIVE_NAME.test(route.instance) || (model !== undefined && !NATIVE_NAME.test(model))
    || !Number.isSafeInteger(route.timeoutMs) || route.timeoutMs < 100 || route.timeoutMs > 999_999) {
    throw new LlmError('KINF resident Chat requires native instance and model identifiers and a bounded timeout', 'INVALID_CONFIG')
  }
  if (!/^[!-~]{32,8192}$/.test(route.apiKey)) {
    throw new LlmError('KINF resident Chat requires a scoped bearer credential', 'INVALID_CREDENTIAL')
  }
  let headers: Headers
  try {
    headers = new Headers(route.headers)
  } catch (_invalidHeader) {
    throw new LlmError('KINF resident Chat requires valid route headers', 'INVALID_CONFIG')
  }
  for (const key of [...headers.keys()]) {
    if (key.startsWith('x-kinf-') || TRANSPORT_HEADERS.has(key)) headers.delete(key)
  }
  for (const [key, value] of Object.entries(attributionHeaders())) headers.set(key, value)
  headers.set('authorization', `Bearer ${route.apiKey}`)
  headers.set('accept', 'application/json')
  headers.set('x-kinf-mode', 'mservice')
  headers.set('x-kinf-instance', route.instance)
  return headers
}

function serializeBody(payload: JsonObject): string {
  const body = JSON.stringify(payload)
  if (Buffer.byteLength(body) > REQUEST_BYTES) {
    throw new LlmError('KINF resident Chat request exceeds the native ingress capacity', 'INVALID_REQUEST')
  }
  return body
}

async function readJson(response: Response): Promise<JsonObject> {
  if (response.body === null) throw invalidReply()
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = ''
  let bytes = 0
  let drained = false
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > RESPONSE_BYTES) throw invalidReply()
      text += decoder.decode(chunk.value, { stream: true })
    }
    drained = true
    const parsed: unknown = JSON.parse(text + decoder.decode())
    const result = object(parsed)
    if (result === undefined) throw invalidReply()
    return result
  } finally {
    if (!drained) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

interface Exchange {
  status: number
  payload: JsonObject
  requestId: ProviderRequestId
}

interface Post {
  readonly model: string
  readonly body: string
  readonly timeoutMs: number
  readonly requestId?: ProviderRequestId
}

/** Only the two count-bound POSTs carry request IDs and admission metadata. */
async function exchange(
  origin: URL,
  path: string,
  baseHeaders: Headers,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  post?: Post,
): Promise<Exchange> {
  const requestId = post?.requestId ?? brandString<ProviderRequestId>(randomUUID())
  const headers = new Headers(baseHeaders)
  if (post !== undefined) {
    headers.set('content-type', 'application/json')
    headers.set('x-request-id', requestId)
    headers.set('x-kinf-service', post.model)
    headers.set('x-kinf-request-timeout-ms', String(post.timeoutMs))
  }
  const deadline = AbortSignal.timeout(timeoutMs)
  const combined = signal === undefined ? deadline : AbortSignal.any([deadline, signal])
  try {
    combined.throwIfAborted()
    const response = await fetch(new URL(path, origin), {
      headers,
      redirect: 'error',
      signal: combined,
      ...post === undefined ? {} : { method: 'POST', body: post.body },
    })
    if (post !== undefined && response.headers.get('x-request-id') !== requestId) {
      await response.body?.cancel().catch(() => undefined)
      throw invalidReply()
    }
    const payload = await readJson(response)
    combined.throwIfAborted()
    return { status: response.status, payload, requestId }
  } catch (error) {
    if (signal?.aborted) throw new LlmError('KINF resident Chat was cancelled', 'ABORTED')
    if (error instanceof LlmError) throw error
    if (deadline.aborted) {
      throw new LlmError('KINF resident Chat exceeded its response deadline', 'INVALID_RESPONSE')
    }
    throw new LlmError('KINF resident Chat did not return a verified response', 'INVALID_RESPONSE')
  }
}

/**
 * Read one bounded, authenticated snapshot without invoking admission or pricing.
 * @param route - configured local observation endpoint and scoped credential.
 * @param signal - caller cancellation for this read.
 * @returns host and job data for local projection only.
 */
export async function readKinfSnapshot(
  route: Pick<KinfResidentRoute, 'baseURL' | 'instance' | 'apiKey'>,
  signal?: AbortSignal,
): Promise<KinfSnapshot | undefined> {
  const origin = kinfResidentOrigin(route.baseURL)
  const timeoutMs = 1000
  const headers = requestHeaders({ ...route, timeoutMs, headers: {} })
  const { status, payload } = await exchange(origin, '/v1/observations', headers, timeoutMs, signal)
  const host = object(payload.host)
  if (status !== 200 || payload.schema !== 'kinf.host-observation.v1' || payload.complete !== true
    || host?.instance !== route.instance || host.mode !== 'mservice' || !Array.isArray(payload.jobs)
    || typeof host.host_generation !== 'string' || !host.host_generation
    || typeof host.node_id !== 'string' || !host.node_id) return undefined
  return { host, jobs: payload.jobs.map(object), models: Array.isArray(payload.models) ? payload.models.map(object) : [],
    observedAt: payload.observed_at_unix_ms }
}

/** Verified observation data kept inside this provider. */
export interface KinfSnapshot {
  readonly observedAt: unknown
  readonly host: JsonObject
  readonly jobs: readonly (JsonObject | undefined)[]
  readonly models: readonly (JsonObject | undefined)[]
}

/**
 * Read a delivered outcome behind a LiteLLM response without consulting current residency.
 * @param snapshot - locally authenticated host observation.
 * @param id - response ID carried through the gateway stream.
 * @param started - local timestamp immediately before the SDK call.
 * @param state - the required generation outcome, independent of HTTP delivery.
 * @returns the exact delivered job when serving identity matches.
 */
export function deliveredKinfJob(snapshot: KinfSnapshot, id: string, started: number, state: 'completed' | 'failed' = 'completed'): JsonObject | undefined {
  const { host } = snapshot
  const matches = snapshot.jobs.filter(job => job?.request_id === id)
  const job = matches[0]
  if (matches.length !== 1 || job?.id !== id || job.state !== state || job.generation_complete !== true
    || job.delivery_state !== 'delivered' || !whole(job.accepted_at_unix_ms) || job.accepted_at_unix_ms < started || job.accepted_at_unix_ms > Date.now()) return undefined
  const served = object(job.served_identity)
  if (served?.mode !== 'mservice' || served.instance !== host.instance || served.host_generation !== host.host_generation
    || served.node_id !== host.node_id || served.logical_model !== job.model || served.serving_variant_id !== job.model
    || typeof job.model !== 'string' || !/^chat-[A-Za-z0-9][A-Za-z0-9_-]{0,94}$/.test(job.model)) return undefined
  return job
}

function refused(reply: Exchange, operation: 'observation' | 'count' | 'generation'): LlmError {
  const facts = { status: reply.status, requestId: reply.requestId }
  if (operation === 'observation') {
    return new LlmError('KINF resident observation was unavailable', 'INVALID_RESPONSE', facts)
  }
  if (reply.payload.request_contract !== RESIDENT_CONTRACT
    || reply.payload.accepted !== false || reply.payload.started !== false) {
    return new LlmError('KINF resident Chat ended without a verified pre-admission refusal', 'INVALID_RESPONSE', facts)
  }
  if (reply.status === 401 || reply.status === 403) {
    return new LlmError('KINF resident Chat rejected the scoped credential', 'AUTH', facts)
  }
  if (operation === 'generation' && object(reply.payload.error)?.code === 'request_context_budget_exceeded') {
    return new LlmError('KINF priced generation exceeds the current resident window', 'CONTEXT_WINDOW_EXCEEDED', facts)
  }
  return new LlmError(`KINF resident Chat rejected ${operation} before admission`, 'INVALID_REQUEST', facts)
}

async function count(
  origin: URL, headers: Headers, timeoutMs: number, signal: AbortSignal | undefined, model: string, body: string,
): Promise<JsonObject> {
  const post = { model, body, timeoutMs }
  let reply = await exchange(origin, `${CHAT_PATH}/input_tokens`, headers, timeoutMs, signal, post)
  if (reply.status === 429 && reply.payload.request_contract === RESIDENT_CONTRACT
    && reply.payload.accepted === false && reply.payload.started === false
    && object(reply.payload.error)?.code === 'input_count_busy') {
    try {
      await delay(COUNT_SPACING_MS, undefined, { signal })
    } catch (_cancelled) {
      throw new LlmError('KINF resident Chat was cancelled before counting', 'ABORTED')
    }
    reply = await exchange(origin, `${CHAT_PATH}/input_tokens`, headers, timeoutMs, signal, post)
  }
  if (reply.status !== 200) throw refused(reply, 'count')
  return reply.payload
}

function readCompletion(
  reply: Exchange, identity: Readonly<Record<string, string>>, model: string, inputTokens: number, maxTokens: number,
): { text: string; usage: TokenUsage; stopped: boolean } {
  if (reply.status !== 200) throw refused(reply, 'generation')
  const { payload } = reply
  if (payload.request_contract !== RESIDENT_CONTRACT || payload.accepted !== true || payload.started !== true
    || payload.id !== reply.requestId || payload.object !== 'chat.completion' || payload.model !== model
    || payload.generation !== identity.host_generation || payload.engine_generation !== identity.resident_generation
    || !matchesFields(payload.served_identity, { ...identity, logical_model: model })
    || !Array.isArray(payload.choices) || payload.choices.length !== 1) throw invalidReply()
  const choice = object(payload.choices[0])
  const message = object(choice?.message)
  const text = message?.content
  const reason = choice?.finish_reason
  const usage = object(payload.usage)
  const output = usage?.completion_tokens
  const total = usage?.total_tokens
  const details = usage?.prompt_tokens_details
  const cached = details === undefined ? 0 : object(details)?.cached_tokens
  if (choice?.index !== 0 || message?.role !== 'assistant' || typeof text !== 'string'
    || message.tool_calls !== undefined || (reason !== 'stop' && reason !== 'length')
    || (reason === 'stop' && text.length === 0)
    || usage?.prompt_tokens !== inputTokens || !whole(output) || output > maxTokens
    || !whole(total) || total !== inputTokens + output || !whole(cached) || cached > inputTokens) throw invalidReply()
  return {
    text,
    usage: {
      inputTokens: inputTokens - cached,
      outputTokens: output,
      totalTokens: total,
      ...cached === 0 ? {} : { cacheReadTokens: cached },
    },
    stopped: reason === 'stop',
  }
}

/** Client round trips for a verified completion. Only queueMs comes from KINF. */
export interface KinfResidentTiming {
  readonly requestId: ProviderRequestId
  readonly observationMs: number
  readonly countMs: number
  readonly pricedMs: number
  readonly queueMs?: number
}

/**
 * Measure a frozen native request, then bind its sole generation to that receipt.
 * @param options - resolved text compaction request with an explicit completion cap.
 * @param route - exact configured listener, model context, and scoped credential.
 * @param onTiming - optional synchronous observer for the verified generation, including truncation.
 * @returns exact token evidence and the only dispatch permitted for this quote.
 */
export async function prepareKinfResidentChat(
  options: GenerateOptions<string>, route: KinfResidentRoute, onTiming?: (timing: KinfResidentTiming) => void,
): Promise<PricedAdapterRequest> {
  const { maxTokens, model, signal } = options
  const { instance, timeoutMs, contextWindow } = route
  const messages = projectText(options, route.supportsMidConvoSystemMessages === true)
  if (!whole(maxTokens) || maxTokens < 1 || !whole(contextWindow) || contextWindow <= maxTokens) {
    throw new LlmError('KINF resident Chat needs an explicit output allowance within the configured context window', 'INVALID_REQUEST')
  }
  const origin = kinfResidentOrigin(route.baseURL)
  const headers = requestHeaders(route, model)
  const countTimeoutMs = Math.min(timeoutMs, COUNT_DEADLINE_MS)
  const observationStart = performance.now()
  const observation = await exchange(origin, '/v1/observations', headers, countTimeoutMs, signal)
  const observationMs = Math.round(performance.now() - observationStart)
  if (observation.status !== 200) throw refused(observation, 'observation')
  const observed = readObservation(observation.payload, instance, model)
  if (!eligibleText(observation.payload, instance, model)) throw invalidReply()
  const pinned = options.residentBinding
  if (pinned !== undefined) {
    const current = bindObservation(origin, observation.payload, observed)
    if (Object.keys(current).some(key => current[key as keyof ResidentCallBinding] !== pinned[key as keyof ResidentCallBinding])) {
      throw new LlmError('resident deployment changed before pricing', 'INVALID_PREPARED_CALL')
    }
  }
  if (maxTokens > observed.maxOutput) {
    throw new LlmError('KINF resident Chat output allowance exceeds the observed deployment cap', 'INVALID_REQUEST')
  }
  const body = { model, messages, max_tokens: maxTokens, stream: false, kinf_resident_only: observed.resident }
  const countStart = performance.now()
  const quote = readCount(await count(origin, headers, countTimeoutMs, signal, model, serializeBody(body)), observed)
  const countMs = Math.round(performance.now() - countStart)
  const pricedBody = serializeBody({ ...body, kinf_input_count: quote.receipt })
  let dispatched = false
  return {
    price: Object.freeze({
      assurance: 'exact',
      pricingIdentity: `${IDENTITY_CONTRACT}:sha256:${quote.identityHash}`,
      generation: `${observed.identity.host_generation}/${observed.identity.resident_generation}`,
      projectionId: `sha256:${quote.projection}`,
      inputTokens: quote.inputTokens,
      completionTokens: maxTokens,
      marginTokens: Math.max(0, contextWindow - observed.contextWindow),
    }),
    async * stream(requestId: ProviderRequestId): AsyncIterable<StreamChunk> {
      if (dispatched) throw new LlmError('KINF priced generation can only be dispatched once', 'INVALID_PREPARED_CALL')
      dispatched = true
      const pricedStart = performance.now()
      const reply = await exchange(origin, `${CHAT_PATH}/priced`, headers, timeoutMs, signal, {
        model, body: pricedBody, timeoutMs, requestId,
      })
      const pricedMs = Math.round(performance.now() - pricedStart)
      const expected = pinned ? { ...observed.identity, node_id: pinned.nodeId } : observed.identity
      const result = readCompletion(reply, expected, model, quote.inputTokens, maxTokens)
      if (onTiming && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId)) {
        const queueMs = object(reply.payload.timings)?.queue_ms
        try {
          onTiming({
            requestId, observationMs, countMs, pricedMs,
            ...whole(queueMs) && queueMs <= timeoutMs ? { queueMs } : {},
          })
        } catch (_observerError) {
          // The completion has already consumed its quote. Diagnostics must not prevent delivery.
        }
      }
      if (result.text.length > 0) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: result.text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: result.text } }
      }
      yield { type: 'usage', usage: result.usage }
      yield { type: 'finish', reason: { kind: result.stopped ? 'stop' : 'max-tokens' } }
    },
  }
}
