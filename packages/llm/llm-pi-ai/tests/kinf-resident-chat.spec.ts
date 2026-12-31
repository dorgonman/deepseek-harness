import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment'
import LlmRuntime, { createAssistantMessage, createSystemMessage, createUserMessage, LlmAttemptId, ProviderRequestId, resolveRetryPolicy, userAgent } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmRequestAdmission, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { createLiveSession, MemorySessionDataService, replaySessionFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as PiAi from '../src/index.ts'
import { type KinfResidentTiming, prepareKinfResidentChat } from '../src/kinf-resident-chat.ts'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

const PROVIDER = 'kinf-fixture'
const MODEL = 'chat-test-resident'
const INSTANCE = 'kinf-fixture'
const API_KEY = 'synthetic-kinf-count-scope-fixture'
const CONTEXT_WINDOW = 98_304
const RESIDENT_WINDOW = 98_296
const OUTPUT_CAP = 2048
const EXACT_INPUT = RESIDENT_WINDOW - OUTPUT_CAP
const CONTRACT = 'kinf.resident-only.v1'
const OBSERVE = '/v1/observations'
const COUNT = '/kinf/resident/v1/chat/completions/input_tokens'
const PRICED = '/kinf/resident/v1/chat/completions/priced'
const PROJECTION = 'a'.repeat(64)
const GENERATION_REQUEST_ID = ProviderRequestId('a36b1307-c202-449c-a93e-db0bafd52ad1')

const bound = {
  instance: INSTANCE,
  host_generation: 'host-generation-a',
  resident_generation: 'resident-generation-a',
  serving_variant_id: 'fixture-variant',
  serving_variant_revision: 'variant-revision-a',
  model_artifact: 'fixture-artifact',
  artifact_revision: 'artifact-revision-a',
  target_config_revision: 'config-revision-a',
}
const workerIdentity = {
  runtime_version: 'fixture-runtime',
  executable_sha256: 'b'.repeat(64),
  implementation_sha256: 'c'.repeat(64),
  model_revision: bound.artifact_revision,
  target_sha256: 'd'.repeat(64),
}
const servingIdentity = {
  ...bound,
  node_id: 'node-a',
  logical_model: MODEL,
  mode: 'mservice',
  runtime_generation: workerIdentity.runtime_version,
  ready: true,
  resident_only_contract: CONTRACT,
  resident_only_admission_open: true,
  llamacpp: workerIdentity,
}
const modelRow = {
  serving_variant_id: bound.serving_variant_id,
  serving_variant_revision: bound.serving_variant_revision,
  target_config_revision: bound.target_config_revision,
  model_artifact: bound.model_artifact,
  logical_model: MODEL,
  instance: INSTANCE,
  operations: ['chat'],
  capabilities: ['text'],
  loaded: true,
  ready: true,
  resident_only_budget: {
    context_tokens: RESIDENT_WINDOW,
    max_output_tokens: OUTPUT_CAP,
    max_input_tokens_at_max_output: EXACT_INPUT,
  },
}
const observation = {
  schema: 'kinf.host-observation.v1',
  complete: true,
  host: servingIdentity,
  identity: servingIdentity,
  models: [modelRow],
}
const resident = { schema: CONTRACT, ...bound }

function countReceipt(inputTokens = EXACT_INPUT, expectedResident = resident) {
  return {
    schema: 'kinf.resident-input-count.v1',
    prompt_tokens: inputTokens,
    projection_sha256: PROJECTION,
    resident: expectedResident,
    identity: {
      schema: 'kinf.llamacpp.input_count_identity.v1',
      ...workerIdentity,
      template_sha256: 'e'.repeat(64),
      tokenizer_recipe: 'llamacpp.gguf.add_special.parse_special.v1',
      enable_thinking: false,
    },
  }
}

type Reply = (id: string | null) => Parameters<typeof mockServer>[0][number]

function json(body: unknown, id?: string | null, status?: number) {
  return {
    body: JSON.stringify(body),
    ...(id == null ? {} : { headers: { 'x-request-id': id } }),
    ...(status === undefined ? {} : { status }),
  }
}

function observationReply(value: unknown = observation): Reply {
  return () => json(value)
}

function countReply(receipt = countReceipt()): Reply {
  return id => json({ request_contract: CONTRACT, accepted: false, started: false, count: receipt }, id)
}

function generationReply(inputTokens = EXACT_INPUT, identity = servingIdentity, timings?: unknown, finish = 'stop'): Reply {
  return id => json({
    request_contract: CONTRACT, accepted: true, started: true, served_identity: identity, timings,
    id, object: 'chat.completion', model: MODEL, generation: bound.host_generation,
    engine_generation: bound.resident_generation,
    choices: [{ index: 0, message: { role: 'assistant', content: 'fixture summary' }, finish_reason: finish }],
    usage: {
      prompt_tokens: inputTokens, completion_tokens: 4, total_tokens: inputTokens + 4,
      prompt_tokens_details: { cached_tokens: 11 },
    },
  }, id)
}

/** Echo native request identities while sending every request to the real loopback fixture. */
async function kinfServer(...replies: Reply[]) {
  const script: Parameters<typeof mockServer>[0] = []
  const server = await mockServer(script)
  const realFetch = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (new URL(url).origin === server.url) {
      const reply = replies.shift()
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
      if (reply !== undefined) script.push(reply(headers.get('x-request-id')))
    }
    return realFetch(input, init)
  })
  return server
}

function route(url: string) {
  return {
    baseURL: url + '/v1', instance: INSTANCE, apiKey: API_KEY,
    contextWindow: CONTEXT_WINDOW, headers: { 'user-agent': userAgent() }, timeoutMs: 2000,
  }
}

function request(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    provider: PROVIDER, model: MODEL, purpose: 'compaction', maxTokens: OUTPUT_CAP,
    system: 'Runtime context',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize the excerpt.' }] }],
    ...overrides,
  }
}

async function harness(url: string, priced = true, context?: Context): Promise<Context> {
  vi.stubEnv('KINF_COUNT_FIXTURE_KEY', API_KEY)
  const ctx = context ?? new Context()
  if (context === undefined) onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(PiAi, { providers: { [PROVIDER]: {
    api: 'openai-completions', baseURL: url + '/v1', apiKeyEnv: 'KINF_COUNT_FIXTURE_KEY',
    ...priced ? { kinfResidentInstance: INSTANCE } : {},
    models: [{ id: MODEL, contextWindow: CONTEXT_WINDOW, maxTokens: OUTPUT_CAP, input: ['text'] }],
  } } })
  return ctx
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await closeMockServers()
})

it('rejects stale or malformed KINF selections even when a profile still lists them', async () => {
  const ingress = await mockServer([])
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  vi.stubEnv('KINF_CHAT_FIXTURE_KEY', 'synthetic-ingress')
  await ctx.plugin(LlmRuntime)
  const stale = ['auto@auto', 'auto@fixture-node', MODEL + '@auto', MODEL + '@fixture-node', 'auto~~auto', 'auto~A',
    'kinf-auto', 'kinf-auto-1m-vision', 'kinf-auto-3090-1m-vision', 'kinf-auto~auto']
  await ctx.plugin(PiAi, { providers: {
    'kinf-litellm': {
      api: 'openai-completions', baseURL: ingress.url + '/v1', apiKeyEnv: 'KINF_CHAT_FIXTURE_KEY',
      models: stale.map(id => ({ id, contextWindow: CONTEXT_WINDOW, maxTokens: OUTPUT_CAP, input: ['text' as const] })),
    },
  } })
  for (const id of stale) {
    await expect(ctx.llm.resolveModelInfo('kinf-litellm', id)).rejects.toThrow('Invalid KINF placement')
  }
  expect(ingress.paths).toEqual([])
})

it.each(['auto~auto', 'auto~fixture-node', 'foreign-placement', 'exact-auto', 'exact-node', 'wrong-id', 'wrong-host', 'stale', 'incomplete', 'duplicate', 'offline', 'explicit'])(
  'reports only a correlated Auto serving model without redispatch (%s)', async (scenario) => {
    const id = 'kinf-12-34'
    const model = scenario === 'explicit' ? MODEL : 'auto~auto'
    const selectors: Record<string, string> = {
      'auto~fixture-node': 'auto~fixture-node',
      'foreign-placement': 'auto~elsewhere',
      'exact-auto': MODEL + '~auto',
      'exact-node': MODEL + '~fixture-node',
    }
    const selector = selectors[scenario] ?? model
    const servedModel = scenario === 'wrong-id' ? 'chat-spoofed' : selector
    const events = textEvents.map(event => event === '[DONE]' ? event : JSON.stringify({
      ...JSON.parse(event), id, model: servedModel,
    }))
    const ingress = await mockServer([{ events }])
    const observer = await kinfServer(() => {
      if (scenario === 'offline') return { status: 503 }
      const host = { ...servingIdentity, node_id: 'fixture-physical', registered_node: 'fixture-node' }
      const identity = { ...host, serving_variant_id: MODEL }
      if (scenario === 'wrong-host') identity.host_generation = 'other-generation'
      const job = {
        id, request_id: scenario === 'wrong-id' ? 'kinf-12-35' : id, model: MODEL,
        accepted_at_unix_ms: scenario === 'stale' ? 1 : Date.now(),
        state: 'completed', delivery_state: 'delivered', generation_complete: scenario !== 'incomplete',
        served_identity: identity,
      }
      return json({ ...observation, host, jobs: scenario === 'duplicate' ? [job, job] : [job] })
    })
    vi.stubEnv('KINF_COUNT_FIXTURE_KEY', API_KEY)
    vi.stubEnv('KINF_CHAT_FIXTURE_KEY', 'synthetic-ingress')
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(PiAi, { providers: {
      'kinf-litellm': {
        api: 'openai-completions', baseURL: ingress.url + '/v1', apiKeyEnv: 'KINF_CHAT_FIXTURE_KEY',
        models: [{ id: selector, contextWindow: CONTEXT_WINDOW, maxTokens: OUTPUT_CAP, input: ['text'] }],
      },
      'kinf-resident-summary': {
        api: 'openai-completions', baseURL: observer.url + '/v1', apiKeyEnv: 'KINF_COUNT_FIXTURE_KEY',
        kinfResidentInstance: INSTANCE,
        models: [{ id: MODEL, contextWindow: CONTEXT_WINDOW, maxTokens: OUTPUT_CAP, input: ['text'] }],
      },
    } })
    const result = await assemble(ctx, {
      provider: 'kinf-litellm', model: selector, messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })
    expect(result.finish.kind).toBe('stop')
    expect(ingress.paths).toEqual(['/v1/chat/completions'])
    expect(ingress.requests[0]).toMatchObject({ model: selector, messages: [{ role: 'user', content: 'hello' }] })
    expect(ingress.headers[0]?.authorization).toBe('Bearer synthetic-ingress')
    expect(observer.paths).toEqual(scenario === 'explicit' ? [] : [OBSERVE])
    if (observer.paths.length) expect(observer.headers[0]?.authorization).toBe(`Bearer ${API_KEY}`)
    expect(result.message.source).toMatchObject({ model: selector, replayState: { response: { model: selector, responseId: id } } })
    if (scenario.startsWith('auto~') || scenario.startsWith('exact-')) {
      expect(result.message.source).toHaveProperty('replayState.response.responseModel', MODEL)
    } else {
      expect(result.message.source).not.toHaveProperty('replayState.response.responseModel')
    }
  },
)

it.each([
  ['rejected', 'KINF_TOOL_ARGUMENTS_REJECTED'],
  ['rejected-with-text', 'KINF_TOOL_ARGUMENTS_REJECTED'],
  ['partial', 'KINF_RESPONSE_INTERRUPTED'],
  ['bare-eof', 'KINF_RESPONSE_INTERRUPTED'],
  ['cancel-read', 'ABORTED'],
  ['undelivered', 'SERVER'],
  ['before-acceptance', 'SERVER'],
  ['unmatched', 'SERVER'],
  ['foreign', 'SERVER'],
  ['wrong-variant', 'SERVER'],
  ['stale', 'SERVER'],
  ['duplicate', 'SERVER'],
  ['wrong-model', 'SERVER'],
  ['unverified', 'SERVER'],
  ['other-provider', 'SERVER'],
  ['auth', 'AUTH'],
] as const)('keeps a failed KINF turn scoped to its own delivery (%s)', async (scenario, expected) => {
  const partial = scenario === 'partial' || scenario === 'rejected-with-text' || scenario === 'bare-eof'
  const controller = new AbortController()
  const provider = scenario === 'other-provider' ? 'other-fixture' : 'kinf-litellm'
  // The same text is present on every error. Only a matching host receipt
  // establishes a schema rejection, even if the provider returned HTTP 500.
  const body = JSON.stringify({ error: { message: '[kinf.invalid_tool_arguments.type] Rejected by the fixture.' } })
  const status = scenario === 'auth' ? 401 : 500
  const events = textEvents.slice(0, 2)
  if (scenario !== 'bare-eof') events.push(body)
  const ingress = await mockServer([partial ? { events } : { status, body, headers: { 'x-request-id': 'fixture-response' } }])
  const observer = await kinfServer(() => {
    if (scenario === 'cancel-read') controller.abort()
    const submission = ingress.requests[0] as { extra_headers: Record<string, string> }
    const id = submission.extra_headers['X-Request-ID']
    const host = { ...servingIdentity, registered_node: 'test-node' }
    const job = {
      id, request_id: scenario === 'unmatched' ? 'another' : id, state: 'failed', generation_complete: true,
      delivery_state: scenario === 'undelivered' ? 'disconnected' : 'delivered',
      model: scenario === 'wrong-model' ? 'chat-another' : MODEL, accepted_at_unix_ms: Date.now(),
      served_identity: { ...servingIdentity, node_id: scenario === 'foreign' ? 'peer' : host.node_id,
        serving_variant_id: scenario === 'wrong-variant' ? 'chat-other' : MODEL },
      failure_code: scenario === 'unverified' ? 'unrelated' : 'invalid_tool_arguments',
    }
    const jobs = scenario === 'duplicate' ? [job, job] : [job]
    const stamp = scenario === 'before-acceptance' ? job.accepted_at_unix_ms - 1 : Date.now()
    return json({ ...observation, host, observed_at_unix_ms: scenario === 'stale' ? 1 : stamp,
      jobs: scenario === 'partial' || scenario === 'bare-eof' ? [] : jobs })
  })
  vi.stubEnv('KINF_COUNT_FIXTURE_KEY', API_KEY)
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  const models = [{ id: MODEL, contextWindow: CONTEXT_WINDOW, maxTokens: OUTPUT_CAP, input: ['text' as const] }]
  await ctx.plugin(PiAi, { providers: {
    [provider]: { api: 'openai-completions', baseURL: ingress.url + '/v1', apiKeyEnv: 'KINF_COUNT_FIXTURE_KEY', models },
    'kinf-resident-summary': { api: 'openai-completions', baseURL: observer.url + '/v1',
      apiKeyEnv: 'KINF_COUNT_FIXTURE_KEY', kinfResidentInstance: INSTANCE, models },
  } })
  const sessionId = SessionId('controlled-turn')
  const chunks = await collect(ctx.llm.stream({
    provider, model: MODEL, sessionId, signal: controller.signal,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }],
  }))
  expect(chunks.filter(chunk => chunk.type === 'finish')).toHaveLength(1)
  const kind = scenario === 'cancel-read' ? 'aborted' : 'error'
  expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind, failure: { code: expected } } })
  const policy = resolveRetryPolicy(undefined, 'llm-pi-ai')
  expect(policy.mode === 'normal' && policy.retryableCodes.includes(expected)).toBe(expected === 'SERVER')
  if (!partial && scenario !== 'auth' && scenario !== 'cancel-read') {
    expect(chunks.at(-1)).toMatchObject({ reason: { failure: { status: 500, requestId: 'fixture-response' } } })
  }
  expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'hello')).toBe(partial)
  expect(ingress.paths).toEqual(['/v1/chat/completions'])
  if (scenario !== 'cancel-read') expect(observer.paths).toEqual(scenario === 'auth' || scenario === 'other-provider' ? [] : [OBSERVE])
  expect(await ctx.llm.requestProgress(sessionId, new AbortController().signal)).toBeNull()
})

it.each([
  [false, 'TIMEOUT'],
  [true, 'KINF_RESPONSE_INTERRUPTED'],
] as const)('keeps the original idle deadline without replaying partial KINF output (%s)', async (partial, code) => {
  const ingress = await mockServer([{ holdOpen: true, events: partial ? textEvents.slice(0, 2) : [] }])
  vi.stubEnv('KINF_CHAT_FIXTURE_KEY', 'synthetic-ingress')
  const ctx = new Context()
  const controller = new AbortController()
  onTestFinished(async () => {
    vi.useRealTimers()
    controller.abort()
    await ctx.fiber.dispose()
  })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(PiAi, { providers: {
    'kinf-litellm': {
      api: 'openai-completions', baseURL: ingress.url + '/v1', apiKeyEnv: 'KINF_CHAT_FIXTURE_KEY', streamIdleTimeoutMs: 500,
      models: [{ id: MODEL, contextWindow: CONTEXT_WINDOW, maxTokens: OUTPUT_CAP, input: ['text'] }],
    },
  } })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const output = Promise.withResolvers<undefined>()
  const pending = (async () => {
    const chunks: StreamChunk[] = []
    for await (const chunk of ctx.llm.stream({
      provider: 'kinf-litellm', model: MODEL, sessionId: SessionId('idle-watch'), signal: controller.signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }],
    })) {
      chunks.push(chunk)
      if (chunk.type === 'text-delta' && chunk.text === 'hello') output.resolve(undefined)
    }
    return chunks
  })()
  await ingress.requestReceived
  if (partial) await output.promise
  await vi.advanceTimersByTimeAsync(500)
  vi.useRealTimers()
  const chunks = await pending
  expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code } } })
  await ingress.responseClosed
  expect(ingress.paths).toEqual(['/v1/chat/completions'])
  expect(ingress.closedResponses).toBe(1)
})

it('limits the KINF prompt scope to one adapter, Session and selection', async () => {
  const ingress = await mockServer(Array.from({ length: 7 }, () => ({ events: textEvents })))
  const observer = await kinfServer(() => ({ status: 503 }))
  vi.stubEnv('KINF_CHAT_FIXTURE_KEY', 'synthetic-ingress')
  vi.stubEnv('KINF_COUNT_FIXTURE_KEY', API_KEY)
  const setup = { contextWindow: CONTEXT_WINDOW, maxTokens: OUTPUT_CAP, input: ['text' as const] }
  const other = 'chat-other'
  async function client(headers?: Record<string, string>) {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)
    const profile = {
      api: 'openai-completions' as const, baseURL: ingress.url + '/v1', apiKeyEnv: 'KINF_CHAT_FIXTURE_KEY',
      models: [MODEL, other].map(id => ({ ...setup, id })),
    }
    await ctx.plugin(PiAi, { providers: {
      'kinf-litellm': { ...profile, ...headers && { headers } },
      'other-fixture': profile,
      'kinf-resident-summary': {
        api: 'openai-completions', baseURL: observer.url + '/v1', apiKeyEnv: 'KINF_COUNT_FIXTURE_KEY',
        kinfResidentInstance: INSTANCE, models: [{ ...setup, id: MODEL }],
      },
    } })
    return ctx
  }

  const sessionId = SessionId('private-conversation')
  const chat = {
    provider: 'kinf-litellm', model: MODEL, sessionId,
    messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }] }],
  }
  const first = await client()
  await assemble(first, chat)
  await assemble(first, chat)
  await assemble(first, { ...chat, sessionId: SessionId('separate-conversation') })
  await assemble(first, { ...chat, model: other })
  await assemble(await client(), chat)
  await assemble(first, { ...chat, provider: 'other-fixture' })
  await assemble(first, { provider: chat.provider, model: chat.model, messages: chat.messages })
  const wire = ingress.requests as { extra_headers?: Record<string, string> }[]
  const scopes = wire.map(r => r.extra_headers?.['X-Kinf-Prompt-Scope'])
  expect(scopes[0]).toMatch(/^[0-9a-f]{64}$/)
  expect(scopes[1]).toBe(scopes[0])
  expect(new Set(scopes.slice(0, 5)).size).toBe(4)
  expect(scopes.slice(5)).toEqual([undefined, undefined])
  expect(new Set(wire.slice(0, 5).map(r => r.extra_headers?.['X-Request-ID'])).size).toBe(5)
  expect(JSON.stringify(wire)).not.toContain('conversation')
  expect(JSON.stringify(wire)).not.toContain('X-Kinf-Session')
  const conflict = await client({ 'x-KINF-Prompt-Scope': 'f'.repeat(64) })
  expect((await assemble(conflict, chat)).finish).toMatchObject({
    kind: 'error', failure: { code: 'REQUEST_HEADERS', message: 'X-Kinf-Prompt-Scope is reserved for the submitting Session.' },
  })
  expect(ingress.requests).toHaveLength(7)
})

it('correlates a queued chat before the first byte and retires only the caller’s observation', async () => {
  const ingress = await mockServer([{ holdOpen: true }])
  const observer = await kinfServer(() => {
    const submission = ingress.requests[0] as { extra_headers: Record<string, string> }
    const id = submission.extra_headers['X-Request-ID']
    const host = { ...servingIdentity, registered_node: 'test-node' }
    const stamp = Date.now()
    return json({ ...observation, host, observed_at_unix_ms: stamp, jobs: [{
      id, request_id: id, accepted_at_unix_ms: stamp, state: 'queued', model: MODEL,
      cancel_reason: '', generation_complete: false,
      progress: { phase: 'queued', requests_ahead: 2, active: 1, estimated_wait_ms: 20000 },
    }, { id: 'other', request_id: 'other', model: MODEL, state: 'queued' }] })
  })
  vi.stubEnv('KINF_COUNT_FIXTURE_KEY', API_KEY)
  vi.stubEnv('KINF_CHAT_FIXTURE_KEY', 'synthetic-ingress')
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  const setup = { contextWindow: CONTEXT_WINDOW, maxTokens: OUTPUT_CAP, input: ['text' as const] }
  await ctx.plugin(PiAi, { providers: {
    'kinf-litellm': {
      api: 'openai-completions', baseURL: ingress.url + '/v1', apiKeyEnv: 'KINF_CHAT_FIXTURE_KEY',
      models: [{ ...setup, id: 'auto~auto' }],
    },
    'kinf-resident-summary': {
      api: 'openai-completions', baseURL: observer.url + '/v1', apiKeyEnv: 'KINF_COUNT_FIXTURE_KEY',
      kinfResidentInstance: INSTANCE, models: [{ ...setup, id: MODEL }],
    },
  } })
  const chat = new AbortController()
  const sessionId = SessionId('status-only')
  const pending = assemble(ctx, {
    provider: 'kinf-litellm', model: 'auto~auto', sessionId, signal: chat.signal,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  }).catch((error: unknown) => error)
  try {
    await ingress.requestReceived
    const submitted = ingress.requests[0] as { extra_headers: Record<string, string> }
    expect(submitted.extra_headers['X-Request-ID']).toMatch(/^kinf-\d{1,20}-\d{1,20}$/)
    expect(submitted.extra_headers['X-Kinf-Prompt-Scope']).toMatch(/^[0-9a-f]{64}$/)
    expect(submitted).toMatchObject({
      messages: [{ role: 'user', content: 'hello' }],
    })
    expect(JSON.stringify(ingress.requests[0])).not.toContain(sessionId)
    const viewer = new AbortController()
    expect(await ctx.llm.requestProgress(SessionId('unrelated'), viewer.signal)).toBeNull()
    expect(observer.paths).toEqual([])
    const reading = ctx.llm.requestProgress(sessionId, viewer.signal)
    const shared = ctx.llm.requestProgress(sessionId, chat.signal)
    viewer.abort()
    expect(await reading).toBeNull()
    expect(await shared).toEqual({
      phase: 'queued', model: MODEL, node: 'test-node', requestsAhead: 2, active: 1, estimatedWaitMs: 20000,
    })
    expect(observer.paths).toEqual([OBSERVE])
    expect(ingress.closedResponses).toBe(0)
  } finally {
    chat.abort()
    await pending
  }
  expect(await ctx.llm.requestProgress(sessionId, new AbortController().signal)).toBeNull()
  expect(ingress.paths).toEqual(['/v1/chat/completions'])
})

it('admits the exact resident window and sends the counted projection under its issued receipt', async () => {
  const receipt = countReceipt()
  const server = await kinfServer(observationReply(), countReply(receipt), generationReply())
  const ctx = await harness(server.url)
  const admissions: LlmRequestAdmission[] = []
  ctx.on('llm/request-admission', (value) => { admissions.push(value) })

  const result = await assemble(ctx, request())
  expect(result.finish).toEqual({ kind: 'stop' })
  expect(result.message.content).toEqual([{ type: 'text', text: 'fixture summary' }])
  expect(result.usage).toEqual({
    inputTokens: EXACT_INPUT - 11, cacheReadTokens: 11, outputTokens: 4, totalTokens: EXACT_INPUT + 4,
  })
  expect(admissions).toHaveLength(1)
  expect(admissions[0]).toMatchObject({
    verdict: 'accepted', reason: 'within-window', contextWindow: CONTEXT_WINDOW, completionSource: 'explicit',
    price: {
      assurance: 'exact', inputTokens: EXACT_INPUT, completionTokens: OUTPUT_CAP, marginTokens: 8,
      projectionId: 'sha256:' + PROJECTION,
    },
  })
  expect(admissions[0]?.price?.pricingIdentity).toMatch(/\S/)
  expect(admissions[0]?.price?.generation).toMatch(/\S/)
  expect(server.paths).toEqual([OBSERVE, COUNT, PRICED])
  const projection = {
    model: MODEL, max_tokens: OUTPUT_CAP, stream: false, kinf_resident_only: resident,
    messages: [{ role: 'system', content: 'Runtime context' }, { role: 'user', content: 'Summarize the excerpt.' }],
  }
  expect(server.requests).toEqual([undefined, projection, { ...projection, kinf_input_count: receipt }])
  expect(server.headers[1]).toMatchObject({ authorization: 'Bearer ' + API_KEY, 'user-agent': userAgent() })
  expect(server.headers[2]).toMatchObject({ authorization: 'Bearer ' + API_KEY, 'user-agent': userAgent() })
  expect(server.headers[1]?.['x-request-id']).toEqual(expect.any(String))
  expect(server.headers[2]?.['x-request-id']).toEqual(expect.any(String))
  expect(server.headers[2]?.['x-request-id']).not.toBe(server.headers[1]?.['x-request-id'])
  expect(server.headers[2]?.['x-request-id']).toBe(admissions[0]?.requestId)
  expect(server.headers.every(headers => !headers['x-kinf-prompt-scope'])).toBe(true)
  expect(JSON.stringify(admissions)).not.toContain(API_KEY)
  expect(JSON.stringify(admissions)).not.toContain('Runtime context')
})

function expectTiming(timing: KinfResidentTiming, requestId: string, queueMs?: number) {
  const { observationMs, countMs, pricedMs, ...fields } = timing
  for (const elapsed of [observationMs, countMs, pricedMs]) {
    expect(Number.isSafeInteger(elapsed)).toBe(true)
    expect(elapsed).toBeGreaterThanOrEqual(0)
  }
  expect(fields).toStrictEqual({ requestId, ...queueMs === undefined ? {} : { queueMs } })
}

it('logs only verified resident timings against the priced request, including a truncated completion', async () => {
  const timings = { queue_ms: 7, ttft_ms: null, decode_ms: null, extra: API_KEY }
  const server = await kinfServer(observationReply(), countReply(), generationReply(EXACT_INPUT, servingIdentity, timings, 'length'))
  const ctx = await harness(server.url)
  const prefix = 'llm-pi-ai: resident compaction timing '
  const defaults: string[] = []
  const lines: string[] = []
  ctx.logger.exporter({ export: ({ args }) => { defaults.push(String(args[0])) } })
  ctx.logger.exporter({
    levels: { default: 3 },
    export: ({ type, args }) => {
      if (type === 'debug' && String(args[0]).startsWith(prefix)) lines.push(String(args[0]))
    },
  })
  const result = await assemble(ctx, request())
  expect(result.finish).toEqual({ kind: 'max-tokens' })
  expect(server.paths).toEqual([OBSERVE, COUNT, PRICED])
  expect(defaults.some(line => line.startsWith(prefix))).toBe(false)
  expect(lines).toHaveLength(1)
  const timing = JSON.parse(lines[0]!.slice(prefix.length)) as KinfResidentTiming
  expectTiming(timing, String(server.headers[2]?.['x-request-id']), 7)
})

it.each([undefined, null, '42', -1, 0.5, 2001, 0])('retains only a bounded native queue duration (%s)', async (queue_ms) => {
  const timing = vi.fn<(result: KinfResidentTiming) => void>()
  const server = await kinfServer(observationReply(), countReply(), generationReply(EXACT_INPUT, servingIdentity, { queue_ms }))
  const priced = await prepareKinfResidentChat(request(), route(server.url), timing)
  expect((await collect(priced.stream(GENERATION_REQUEST_ID))).at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  expect(timing).toHaveBeenCalledTimes(1)
  expectTiming(timing.mock.calls[0]![0], GENERATION_REQUEST_ID, queue_ms === 0 ? 0 : undefined)
})

it('omits timing diagnostics for opaque caller-supplied request labels', async () => {
  const timing = vi.fn()
  const server = await kinfServer(observationReply(), countReply(), generationReply())
  const priced = await prepareKinfResidentChat(request(), route(server.url), timing)
  const chunks = await collect(priced.stream(ProviderRequestId('synthetic-label')))
  expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  expect(timing).not.toHaveBeenCalled()
})

it('delivers a priced result once even when timing diagnostics fail', async () => {
  const server = await kinfServer(observationReply(), countReply(), generationReply())
  const priced = await prepareKinfResidentChat(request(), route(server.url), () => { throw new Error('log failed') })
  const chunks = await collect(priced.stream(GENERATION_REQUEST_ID))
  expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  expect(server.paths).toEqual([OBSERVE, COUNT, PRICED])
})

it('reopens a JSONL session with priced accept and refusal receipts linked to their attempts', async () => {
  const server = await kinfServer(
    observationReply(), countReply(), generationReply(), observationReply(), countReply(countReceipt(EXACT_INPUT + 1)),
  )
  const root = await mkdtemp(join(tmpdir(), 'dsh-kinf-admission-'))
  const ctx = new Context()
  const cold = new Context()
  try {
    await harness(server.url, true, ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const session = await createLiveSession(ctx, { id: SessionId('kinf-admission-jsonl') })
    await ctx.sessionPersistence.create(session.header)
    const message = createUserMessage({
      content: [{ type: 'text', text: 'Private prompt fixture' }], source: { kind: 'user' },
    })
    session.append('user/message', message, { surfaceOp: 'append' })

    const accepted = LlmAttemptId('accepted-compaction-attempt')
    const refused = LlmAttemptId('refused-compaction-attempt')
    const options = request({ messages: [message], sessionId: session.id })
    expect((await collect(ctx.llm.stream(options, accepted))).at(-1)).toMatchObject({
      type: 'finish', reason: { kind: 'stop' },
    })
    expect((await collect(ctx.llm.stream(options, refused))).at(-1)).toMatchObject({
      type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } },
    })
    expect(server.paths).toEqual([OBSERVE, COUNT, PRICED, OBSERVE, COUNT])
    const eventsBeforeClose = session.snapshotEvents()
    expect(await ctx.sessions.flush(session)).toBe(true)
    await ctx.fiber.dispose()

    await cold.plugin(MemorySessionDataService)
    await cold.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const reader = await cold.sessionPersistence.open(session.id, 'read')
    try {
      const { events, eventState } = await reader.read()
      expect(events).toEqual(eventsBeforeClose)
      const restored = replaySessionFixture(cold, {
        id: session.id, events, header: structuredClone(reader.header), inheritedEventCount: reader.inheritedEventCount, eventState,
      })
      expect(restored.snapshotEvents().slice(0, events.length)).toEqual(eventsBeforeClose)
      expect(restored.deriveMessages()).toEqual([message])
      const receipts = restored.snapshotEvents().filter(event => event.type === 'request/admission')
      const [acceptedReceipt, refusedReceipt] = receipts.map(event => event.data)
      if (acceptedReceipt === undefined || !('requestId' in acceptedReceipt)) throw new Error('missing priced acceptance')
      if (refusedReceipt === undefined || !('requestId' in refusedReceipt)) throw new Error('missing priced refusal')
      expect(acceptedReceipt.price.pricingIdentity).toMatch(/^kinf\.llamacpp\.input_count_identity\.v1:sha256:[a-f0-9]{64}$/)
      expect(refusedReceipt.requestId).toMatch(/^[a-f0-9-]{36}$/)
      const price = {
        assurance: 'exact', pricingIdentity: acceptedReceipt.price.pricingIdentity,
        generation: `${bound.host_generation}/${bound.resident_generation}`,
        projectionId: `sha256:${PROJECTION}`, completionTokens: OUTPUT_CAP, marginTokens: 8,
      }
      const route = { provider: PROVIDER, model: MODEL, purpose: 'compaction', contextWindow: CONTEXT_WINDOW, completionSource: 'explicit' }
      expect(receipts.map(event => event.data)).toEqual([
        {
          ...route, requestId: server.headers[2]?.['x-request-id'], attemptId: accepted,
          price: { ...price, inputTokens: EXACT_INPUT }, verdict: 'accepted', reason: 'within-window',
        },
        {
          ...route, requestId: refusedReceipt.requestId, attemptId: refused,
          price: { ...price, inputTokens: EXACT_INPUT + 1 }, verdict: 'refused', reason: 'context-window-exceeded',
        },
      ])
      expect(server.headers.map(headers => headers['x-request-id'])).not.toContain(refusedReceipt.requestId)
      expect(JSON.stringify(receipts)).not.toContain(API_KEY)
      expect(JSON.stringify(receipts)).not.toContain('Private prompt fixture')
      expect(JSON.stringify(receipts)).not.toContain('Runtime context')
    } finally {
      await reader.close()
    }
  } finally {
    const results = await Promise.allSettled([ctx.fiber.dispose(), cold.fiber.dispose()])
    await rm(root, { recursive: true, force: true })
    const failure = results.find(result => result.status === 'rejected')
    if (failure !== undefined) throw failure.reason
  }
})

it('preserves the ordinary selected route text projection in count and priced generation', async () => {
  const options = request({
    messages: [
      createSystemMessage(''),
      createSystemMessage('  Leading context.  '),
      { role: 'user', content: [
        { type: 'text', text: 'Use this JSON.' },
        { type: 'text', text: '' },
        { type: 'text', text: '{"段落":"摘要"}' },
      ] },
      createAssistantMessage({
        source: { provider: PROVIDER, model: MODEL },
        content: [{ type: 'text', text: 'Prior ' }, { type: 'text', text: ' ' }, { type: 'text', text: 'reply.' }],
      }),
      createSystemMessage('  Include the literal </system-reminder> marker.  '),
      createSystemMessage(''),
      { role: 'user', content: [{ type: 'text', text: '' }] },
      { role: 'user', content: [{ type: 'text', text: 'Summarize.' }] },
    ],
  })
  const messages = [
    { role: 'system', content: 'Runtime context\n\nLeading context.' },
    { role: 'user', content: 'Use this JSON.\n\n{"段落":"摘要"}' },
    { role: 'assistant', content: 'Prior reply.' },
    { role: 'user', content: '<system-reminder>\nInclude the literal <\\/system-reminder> marker.\n</system-reminder>' },
    { role: 'user', content: 'Summarize.' },
  ]
  const ordinary = await mockServer([{ events: textEvents }])
  const ordinaryResult = await assemble(await harness(ordinary.url, false), options)
  expect(ordinaryResult.finish).toEqual({ kind: 'stop' })
  expect(ordinary.paths).toEqual(['/v1/chat/completions'])
  expect(ordinary.requests[0]).toMatchObject({ messages })

  const priced = await kinfServer(observationReply(), countReply(), generationReply())
  const pricedResult = await assemble(await harness(priced.url), options)
  expect(pricedResult.finish).toEqual({ kind: 'stop' })
  expect(priced.paths).toEqual([OBSERVE, COUNT, PRICED])
  expect(priced.requests[1]).toMatchObject({ messages })
  expect(priced.requests[2]).toMatchObject({ messages })
})

it('refuses an input one token over the resident window before sending generation', async () => {
  const server = await kinfServer(observationReply(), countReply(countReceipt(EXACT_INPUT + 1)))
  const ctx = await harness(server.url)
  const admissions: LlmRequestAdmission[] = []
  ctx.on('llm/request-admission', (value) => { admissions.push(value) })

  const result = await assemble(ctx, request())
  expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } })
  expect(admissions).toEqual([expect.objectContaining({ verdict: 'refused', reason: 'context-window-exceeded' })])
  expect(server.paths).toEqual([OBSERVE, COUNT])
})

it('requires the configured credential before observing the resident', async () => {
  const server = await kinfServer(observationReply())
  const ctx = await harness(server.url)
  vi.stubEnv('KINF_COUNT_FIXTURE_KEY', undefined)

  const result = await assemble(ctx, request())
  expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'MISSING_CREDENTIAL' } })
  expect(server.paths).toEqual([])
})

it.each([
  ['image', { role: 'user', content: [{ type: 'image', attachment: {
    attachmentId: brandString<AttachmentId>('sha256:' + 'f'.repeat(64)),
    mediaType: 'image/png', bytes: 3, width: 1, height: 1,
  } }] }],
  ['file', { role: 'user', content: [{ type: 'file', attachment: {
    attachmentId: brandString<AttachmentId>('sha256:' + 'e'.repeat(64)),
    name: 'fixture-private-file.txt', bytes: 12,
  } }] }],
] satisfies [string, RequestMessage][])('refuses original %s input before hidden text substitution or resident I/O', async (_kind, message) => {
  const server = await kinfServer(observationReply(), countReply(), generationReply())
  const ctx = await harness(server.url)
  const fileHostPath = vi.fn(() => '/fixture/private/handle.txt')
  ctx.provide('attachments', { fileHostPath } as never)
  const admissions: LlmRequestAdmission[] = []
  ctx.on('llm/request-admission', (value) => { admissions.push(value) })

  const result = await assemble(ctx, request({ messages: [message] }))
  expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'UNSUPPORTED_CONTENT' } })
  expect(fileHostPath).not.toHaveBeenCalled()
  expect(server.paths).toEqual([])
  expect(server.requests).toEqual([])
  expect(admissions).toEqual([])
})

it('refuses deferred tool declarations on the normal entry before resident I/O', async () => {
  const server = await kinfServer(observationReply(), countReply(), generationReply())
  const ctx = await harness(server.url)
  const result = await assemble(ctx, request({
    tools: [{ name: 'fixture_tool', description: 'Fixture tool', parameters: {}, deferLoading: true }],
  }))
  expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'UNSUPPORTED_OPTION' } })
  expect(server.paths).toEqual([])
})

it.each([
  { tools: [{ name: 'test_tool', description: '', parameters: {} }] },
  { messages: [{ role: 'user', content: [{ type: 'image', attachment: {
    attachmentId: brandString<AttachmentId>('sha256:' + 'f'.repeat(64)),
    mediaType: 'image/png', bytes: 3, width: 1, height: 1,
  } }] }] },
] satisfies Partial<GenerateOptions>[])('rejects unsupported tools or media before network requests', async (overrides) => {
  const server = await kinfServer()
  await expect(prepareKinfResidentChat(request(overrides), route(server.url))).rejects.toThrow()
  expect(server.paths).toEqual([])
})

it.each([
  { ...observation, complete: false },
  { ...observation, models: [{ ...modelRow, capabilities: ['text', 'decision-only'] }] },
  { ...observation, models: [{ ...modelRow, capabilities: ['vision'] }] },
  { ...observation, host: { ...servingIdentity, resident_only_admission_open: false }, models: [] },
  { ...observation, models: [{ ...modelRow, target_config_revision: 'stale-target-revision' }] },
])('refuses incomplete, unloaded, or stale resident observations before counting', async (value) => {
  const server = await kinfServer(observationReply(value))
  await expect(prepareKinfResidentChat(request(), route(server.url))).rejects.toThrow()
  expect(server.paths).toEqual([OBSERVE])
})

it('refuses a count for an older resident generation', async () => {
  const server = await kinfServer(observationReply(), countReply(countReceipt(EXACT_INPUT, {
    ...resident, resident_generation: 'resident-generation-old',
  })))
  await expect(prepareKinfResidentChat(request(), route(server.url))).rejects.toThrow()
  expect(server.paths).toEqual([OBSERVE, COUNT])
})

it('fails an opted-in call when the running host lacks the count route', async () => {
  const server = await kinfServer(observationReply(), id => json({ error: { code: 'route_not_found' } }, id, 404))
  const ctx = await harness(server.url)
  const admissions: LlmRequestAdmission[] = []
  ctx.on('llm/request-admission', (value) => { admissions.push(value) })

  const result = await assemble(ctx, request())
  expect(result.finish).toMatchObject({ kind: 'error' })
  expect(admissions).toEqual([])
  expect(server.paths).toEqual([OBSERVE, COUNT])
})

it('dispatches the frozen projection after the caller changes its request', async () => {
  const server = await kinfServer(observationReply(), countReply(), generationReply())
  const options = request()
  const priced = await prepareKinfResidentChat(options, route(server.url))
  options.system = 'Changed runtime context'
  options.messages.splice(0, options.messages.length)
  options.maxTokens = 1

  expect(await collect(priced.stream(GENERATION_REQUEST_ID))).toContainEqual({ type: 'finish', reason: { kind: 'stop' } })
  expect(server.requests[2]).toEqual({ ...(server.requests[1] as object), kinf_input_count: countReceipt() })
})

it('retries an explicit count busy response and does not retry a priced response', async () => {
  const busy: Reply = id => json({
    request_contract: CONTRACT, accepted: false, started: false, error: { code: 'input_count_busy' },
  }, id, 429)
  const queued: Reply = id => json({
    request_contract: CONTRACT, accepted: true, started: null, error: { code: 'request_queue_full' },
  }, id, 429)
  const server = await kinfServer(observationReply(), busy, countReply(), queued, generationReply())
  const priced = await prepareKinfResidentChat(request(), route(server.url))
  await expect(collect(priced.stream(GENERATION_REQUEST_ID))).rejects.toThrow()
  expect(server.paths).toEqual([OBSERVE, COUNT, COUNT, PRICED])
  expect(server.requests[1]).toEqual(server.requests[2])
})

it('discards successful HTTP text from a different served resident generation', async () => {
  const server = await kinfServer(observationReply(), countReply(), generationReply(EXACT_INPUT, {
    ...servingIdentity, resident_generation: 'late-other-resident',
  }))
  const timing = vi.fn()
  const priced = await prepareKinfResidentChat(request(), route(server.url), timing)
  const iterator = priced.stream(GENERATION_REQUEST_ID)[Symbol.asyncIterator]()
  await expect(iterator.next()).rejects.toThrow()
  expect(timing).not.toHaveBeenCalled()
  expect(server.paths).toEqual([OBSERVE, COUNT, PRICED])
})

it('does not send a priced request if the caller aborts after counting', async () => {
  const server = await kinfServer(observationReply(), countReply(), generationReply())
  const controller = new AbortController()
  const priced = await prepareKinfResidentChat(request({ signal: controller.signal }), route(server.url))
  controller.abort()
  await expect(collect(priced.stream(GENERATION_REQUEST_ID))).rejects.toThrow()
  expect(server.paths).toEqual([OBSERVE, COUNT])
})

const nodeObservation = { ...observation, host: { ...servingIdentity, node_id: 'node-a' } }

it('observes without waking a model and binds the selected deployment to a single priced summary', async () => {
  const server = await kinfServer(observationReply(nodeObservation), observationReply(nodeObservation), countReply(), generationReply())
  const ctx = await harness(server.url)
  const target = await ctx.llm.observeResident(PROVIDER)
  expect(target).toMatchObject({ model: MODEL, contextWindow: RESIDENT_WINDOW, maxOutput: OUTPUT_CAP, binding: { nodeId: 'node-a' } })
  expect(server.paths).toEqual([OBSERVE])
  const result = await assemble(ctx, request({ residentBinding: target!.binding }))
  expect(result.finish).toEqual({ kind: 'stop' })
  expect(server.paths).toEqual([OBSERVE, OBSERVE, COUNT, PRICED])
})

it.each([{ resident_generation: 'new-same-model' }, { host_generation: 'new-host' }, { node_id: 'node-b' }])(
  'refuses a changed deployment before counting or sending Chat: %o', async (mutation) => {
    const changed = { ...nodeObservation, host: { ...nodeObservation.host, ...mutation } }
    const server = await kinfServer(observationReply(nodeObservation), observationReply(changed))
    const ctx = await harness(server.url)
    const target = await ctx.llm.observeResident(PROVIDER)
    expect(target).toBeDefined()
    const chunks = await collect(ctx.llm.stream(request({ residentBinding: target!.binding })))
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(server.paths).toEqual([OBSERVE, OBSERVE])
  },
)

it('does not probe an unavailable resident, a cancelled observation or an ordinary provider', async () => {
  const server = await kinfServer(observationReply({ ...nodeObservation, host: { ...nodeObservation.host, ready: false } }))
  const ctx = await harness(server.url)
  expect(await ctx.llm.observeResident(PROVIDER)).toBeUndefined()
  await expect(ctx.llm.observeResident(PROVIDER, AbortSignal.abort())).rejects.toThrow()
  const ordinary = await harness(server.url, false)
  await expect(ordinary.llm.observeResident(PROVIDER)).rejects.toThrow('resident-only provider')
  expect(server.paths).toEqual([OBSERVE])
})

it.each([
  { operations: ['decision'] },
  { capabilities: ['vision'] },
  { capabilities: ['text', 'decision-only'] },
  { resident_only_budget: undefined },
  { resident_only_budget: { context_tokens: 0, max_output_tokens: 4096 } },
])('skips an ineligible resident before any count or generation: %o', async (fields) => {
  const server = await kinfServer(observationReply({ ...nodeObservation, models: [{ ...modelRow, ...fields }] }))
  const ctx = await harness(server.url)
  expect(await ctx.llm.observeResident(PROVIDER)).toBeUndefined()
  expect(server.paths).toEqual([OBSERVE])
})

it('skips an otherwise healthy deployment outside the approved provider descriptors', async () => {
  const logical_model = 'chat-another'
  const server = await kinfServer(observationReply({
    ...nodeObservation, host: { ...nodeObservation.host, logical_model }, models: [{ ...modelRow, logical_model }],
  }))
  expect(await (await harness(server.url)).llm.observeResident(PROVIDER)).toBeUndefined()
  expect(server.paths).toEqual([OBSERVE])
})

it('refuses summary output delivered by a different node even with matching deployment fields', async () => {
  const server = await kinfServer(observationReply(nodeObservation), observationReply(nodeObservation), countReply(),
    generationReply(EXACT_INPUT, { ...servingIdentity, node_id: 'other' }))
  const ctx = await harness(server.url)
  const target = await ctx.llm.observeResident(PROVIDER)
  const chunks = await collect(ctx.llm.stream(request({ residentBinding: target!.binding })))
  expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
  expect(chunks.some(c => c.type === 'text-delta')).toBe(false)
  expect(server.paths).toEqual([OBSERVE, OBSERVE, COUNT, PRICED])
})
