/**
 * Tests for the one-shot server probe: stage classification, listing
 * pagination and caps, the shared budget, close containment, and the
 * rate-limit retry contract (structured status, backoff, whole-probe deadline,
 * and cleanup gating).
 * Isolated file so vi.mock of the MCP SDK doesn't pollute other test suites.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { FetchLike, Transport } from '@modelcontextprotocol/client'
import { SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client'
import { Config } from '@deepseek-ai/dsh-mcp-client'

const {
  mockConnect, mockClose, mockListTools, mockGetServerVersion, mockEvents, mockServer, MockClient, MockTransport,
} = vi.hoisted(() => {
  const mockConnect = vi.fn<() => Promise<void>>()
  const mockClose = vi.fn<() => Promise<void>>()
  const mockListTools = vi.fn<(_params?: Record<string, unknown>) => Promise<unknown>>()
  const mockGetServerVersion = vi.fn<() => { name: string; version: string } | undefined>()
  const mockRequest = vi.fn(async (
    request: { method: string; params?: Record<string, unknown> },
  ): Promise<unknown> => {
    if (request.method === 'tools/list') return await mockListTools(request.params)
    throw new Error(`unexpected MCP request: ${request.method}`)
  })
  /**
   * Ordered trace of the transport lifecycle: a generation opens
   * (`transport`), connects (`connect`), and cleans up (`close`). The trace
   * orders the generations against each other without any timing assumption.
   */
  const mockEvents: string[] = []
  /** The fixture server: when enabled, the transport asks it for the response. */
  const mockServer = { enabled: false, secondRequestSucceeds: false }
  class MockTransport {
    onclose?: () => void
    url: URL
    options?: { fetch?: FetchLike }
    constructor(url: URL, options?: { fetch?: FetchLike }) {
      this.url = url
      if (options !== undefined) this.options = options
    }
    start = async () => {
      if (!mockServer.enabled) return
      mockEvents.push('connect')
      const response = await this.options?.fetch?.(this.url, { method: 'GET' })
      // Exercise a transport that retries its own HTTP request: the probe must
      // read only the latest response, so a recovered 429 cannot classify a
      // later non-HTTP failure as a rate limit.
      if (mockServer.secondRequestSucceeds) {
        const second = await this.options?.fetch?.(this.url, { method: 'GET' })
        if (response !== undefined && !response.ok && second !== undefined && second.ok) {
          throw new Error('stream ended before the server sent an event')
        }
      }
      // The SDK answers a non-OK HTTP response with a typed HTTP error that
      // carries the response's status code.
      if (response !== undefined && !response.ok) {
        throw new SdkHttpError(SdkErrorCode.ClientHttpFailedToOpenStream, `Failed to open SSE stream: ${response.statusText}`, {
          status: response.status,
          statusText: response.statusText,
        })
      }
    }
    send = async () => {}
    close = async () => { this.onclose?.() }
  }
  class MockClient {
    transport: Transport | undefined
    async connect(transport: Transport): Promise<void> {
      this.transport = transport
      await transport.start()
      await mockConnect()
    }
    getServerCapabilities = () => ({ tools: {} })
    close = mockClose
    request = mockRequest
    getServerVersion = mockGetServerVersion
  }
  return { mockConnect, mockClose, mockListTools, mockGetServerVersion, mockEvents, mockServer, MockClient, MockTransport }
})

vi.mock('@modelcontextprotocol/client', async importOriginal => ({
  ...await importOriginal<typeof import('@modelcontextprotocol/client')>(),
  Client: MockClient,
  StreamableHTTPClientTransport: vi.fn(function (url: URL, options?: { fetch?: FetchLike }) {
    mockEvents.push('transport')
    return new MockTransport(url, options)
  }),
}))
vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn(function () { return new MockTransport(new URL('stdio://probe')) }),
}))

import { probeServer } from '@deepseek-ai/dsh-mcp-client/src/probe.ts'

// Typed views of vitest's asymmetric matchers: their `any` return would
// otherwise trip no-unsafe-assignment inside expectation literals.
const anyNumber = expect.any(Number) as number
const containing = (text: string): string => expect.stringContaining(text) as string

function httpConfig(): Config {
  return Config({
    transport: 'streamable-http',
    serverName: 'probe',
    url: 'http://localhost:9',
    headers: {},
    toolCallTimeoutMs: 60_000,
    startupTimeoutMs: 30_000,
    failOnStartupError: false,
  })
}

function page(names: string[], nextCursor?: string): unknown {
  return {
    tools: names.map(name => ({ name, inputSchema: { type: 'object' } })),
    ...nextCursor === undefined ? {} : { nextCursor },
  }
}

/** Count the trace entries of one kind, such as the real connect attempts. */
function events(kind: string): string[] {
  return mockEvents.filter(event => event === kind)
}

describe('probeServer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockConnect.mockResolvedValue(undefined)
    mockClose.mockImplementation(async function (this: InstanceType<typeof MockClient>) {
      mockEvents.push('close')
      await this.transport?.close()
    })
    mockGetServerVersion.mockReturnValue({ name: 'fixture', version: '1.0.0' })
    mockListTools.mockResolvedValue(page(['add', 'greet']))
    mockServer.enabled = false
    mockServer.secondRequestSucceeds = false
    mockEvents.length = 0
  })

  it('answers with the server identity and paginated tool names, then closes', async () => {
    mockListTools
      .mockResolvedValueOnce(page(['add'], 'cursor-1'))
      .mockResolvedValueOnce(page(['greet']))
    const result = await probeServer(new Context(), httpConfig())
    expect(result).toEqual({
      ok: true,
      closeConfirmed: true,
      serverInfo: { name: 'fixture', version: '1.0.0' },
      toolNames: ['add', 'greet'],
      truncated: false,
      durationMs: anyNumber,
    })
    expect(mockListTools).toHaveBeenCalledTimes(2)
    expect(mockListTools).toHaveBeenLastCalledWith({ cursor: 'cursor-1' })
    expect(mockClose).toHaveBeenCalledTimes(1)
  })

  it('omits serverInfo when the SDK captured no identity, and accepts an abort signal', async () => {
    mockGetServerVersion.mockReturnValue(undefined)
    const result = await probeServer(new Context(), httpConfig(), { signal: new AbortController().signal })
    expect(result).toMatchObject({ ok: true, toolNames: ['add', 'greet'] })
    expect(result).not.toHaveProperty('serverInfo')
  })

  it('classifies a connect failure and contains a failing close', async () => {
    mockConnect.mockRejectedValue(new Error('refused'))
    mockClose.mockImplementation(async function (this: InstanceType<typeof MockClient>) {
      await this.transport?.close()
      throw new Error('nothing to close')
    })
    const result = await probeServer(new Context(), httpConfig())
    expect(result).toEqual({
      ok: false,
      closeConfirmed: true,
      cleanupError: containing('nothing to close'),
      stage: 'connect',
      message: containing('refused'),
      durationMs: anyNumber,
    })
  })

  it('classifies a listing failure', async () => {
    mockListTools.mockRejectedValue(new Error('tools exploded'))
    const result = await probeServer(new Context(), httpConfig())
    expect(result).toMatchObject({ ok: false, stage: 'list', message: containing('tools exploded') })
  })

  it('fails at the current stage when the budget elapses', async () => {
    vi.useFakeTimers()
    const entered: PromiseWithResolvers<void> = Promise.withResolvers()
    const gate: PromiseWithResolvers<void> = Promise.withResolvers()
    mockConnect.mockImplementation(() => { entered.resolve(); return gate.promise })
    mockClose.mockImplementation(async function (this: InstanceType<typeof MockClient>) {
      gate.reject(new Error('closed'))
      await this.transport?.close()
    })
    try {
      const pending = probeServer(new Context(), httpConfig(), { timeoutMs: 40 })
      await entered.promise
      await vi.advanceTimersByTimeAsync(41)
      expect(await pending).toMatchObject({ ok: false, stage: 'connect', message: containing('timed out'), closeConfirmed: true })
    } finally {
      gate.resolve()
      vi.useRealTimers()
    }
  })

  it('truncates instead of following an unbounded cursor chain', async () => {
    mockListTools.mockImplementation(() => Promise.resolve(page(['a', 'b'], 'again')))
    const result = await probeServer(new Context(), httpConfig())
    expect(result).toMatchObject({ ok: true, truncated: true })
    expect((result as { toolNames: string[] }).toolNames).toHaveLength(32)
    expect(mockListTools).toHaveBeenCalledTimes(16)
  })

  it('caps the returned tool-name list', async () => {
    const names = Array.from({ length: 600 }, (_, index) => `tool-${String(index)}`)
    mockListTools.mockResolvedValue(page(names))
    const result = await probeServer(new Context(), httpConfig())
    expect(result).toMatchObject({ ok: true, truncated: true })
    expect((result as { toolNames: string[] }).toolNames).toHaveLength(512)
  })

  it('answers a pre-aborted signal without ever connecting', async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await probeServer(new Context(), httpConfig(), { signal: controller.signal })
    expect(result).toMatchObject({ ok: false, stage: 'connect', message: 'probe aborted', closeConfirmed: true })
    expect(mockConnect).not.toHaveBeenCalled()
  })

  it('breaks a hung connect by closing the client when the signal aborts', async () => {
    const gate: PromiseWithResolvers<void> = Promise.withResolvers()
    const entered: PromiseWithResolvers<void> = Promise.withResolvers()
    mockConnect.mockImplementation(() => { entered.resolve(); return gate.promise })
    mockClose.mockImplementation(async function (this: InstanceType<typeof MockClient>) {
      await this.transport?.close()
      gate.reject(new Error('closed by abort'))
      // A client that never connected rejects its close; both the abort
      // lever's catch and the final close containment must absorb it.
      return Promise.reject(new Error('never connected'))
    })
    const controller = new AbortController()
    const pending = probeServer(new Context(), httpConfig(), { signal: controller.signal })
    await entered.promise
    controller.abort()
    const result = await pending
    expect(result).toMatchObject({ ok: false, stage: 'connect', message: 'probe aborted' })
    expect(mockClose).toHaveBeenCalled()
  })

  it('rejects a non-positive budget before doing anything', async () => {
    await expect(probeServer(new Context(), httpConfig(), { timeoutMs: 0 })).rejects.toThrow(TypeError)
    expect(mockConnect).not.toHaveBeenCalled()
  })

  it.each([
    { maxPages: 0 },
    { maxPages: 1.5 },
    { maxToolNames: 0 },
    { maxToolNames: 1.5 },
  ])('rejects invalid listing caps %j before connecting', async (options) => {
    await expect(probeServer(new Context(), httpConfig(), options)).rejects.toThrow(TypeError)
    expect(mockConnect).not.toHaveBeenCalled()
  })

  it('applies caller-supplied listing caps', async () => {
    mockListTools.mockResolvedValue(page(['add', 'greet'], 'next'))
    const result = await probeServer(new Context(), httpConfig(), { maxPages: 1, maxToolNames: 1 })
    expect(result).toMatchObject({ ok: true, toolNames: ['add'], truncated: true, closeConfirmed: true })
    expect(mockListTools).toHaveBeenCalledTimes(1)
  })

  it('normalizes a non-Error connect rejection into the failure message', async () => {
    mockConnect.mockRejectedValue('string reason')
    const result = await probeServer(new Context(), httpConfig())
    expect(result).toMatchObject({ ok: false, stage: 'connect', message: containing('string reason') })
  })
})

describe('probeServer rate-limit retry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockConnect.mockResolvedValue(undefined)
    mockClose.mockImplementation(async function (this: InstanceType<typeof MockClient>) {
      mockEvents.push('close')
      await this.transport?.close()
    })
    mockGetServerVersion.mockReturnValue({ name: 'fixture', version: '1.0.0' })
    mockListTools.mockResolvedValue(page(['add', 'greet']))
    mockServer.enabled = true
    mockServer.secondRequestSucceeds = false
    mockEvents.length = 0
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    mockServer.enabled = false
    mockServer.secondRequestSucceeds = false
  })

  it('retries the classified 429 and connects again after the first generation is cleaned up', async () => {
    const responses = [
      new Response('rate limited', { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '2' } }),
      new Response('{}', { status: 200, statusText: 'OK' }),
    ]
    const asked: number[] = []
    const fetchMock = vi.fn(async () => {
      asked.push(Date.now())
      return responses.shift() ?? new Response('{}', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.useFakeTimers()
    try {
      const pending = probeServer(new Context(), httpConfig(), { timeoutMs: 60_000 })
      await vi.advanceTimersByTimeAsync(10_000)
      const result = await pending
      expect(result).toMatchObject({ ok: true, toolNames: ['add', 'greet'], closeConfirmed: true })
      // Two real generations, and the first one's cleanup precedes the second connect.
      expect(mockEvents).toEqual(['transport', 'connect', 'close', 'transport', 'connect', 'close'])
      expect(events('connect')).toHaveLength(2)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      // The server asked for two seconds; the probe waited at least that long.
      expect(asked[1]! - asked[0]!).toBeGreaterThanOrEqual(2_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for the server-requested Retry-After before the next attempt', async () => {
    vi.useFakeTimers()
    const asked: number[] = []
    let first = true
    vi.stubGlobal('fetch', vi.fn(async () => {
      asked.push(Date.now())
      if (first) {
        first = false
        return new Response('rate limited', {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'retry-after': new Date(Date.now() + 10_000).toUTCString() },
        })
      }
      return new Response('{}', { status: 200, statusText: 'OK' })
    }))
    try {
      const pending = probeServer(new Context(), httpConfig(), { timeoutMs: 60_000 })
      await vi.advanceTimersByTimeAsync(20_000)
      const result = await pending
      expect(result).toMatchObject({ ok: true, closeConfirmed: true })
      expect(asked).toHaveLength(2)
      // The HTTP-date form of Retry-After, truncated to whole seconds.
      expect(asked[1]! - asked[0]!).toBeGreaterThanOrEqual(9_000)
      expect(asked[1]! - asked[0]!).toBeLessThanOrEqual(10_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops at the attempt bound when every attempt is rate limited', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('rate limited', { status: 429, statusText: 'Too Many Requests' })))
    vi.useFakeTimers()
    try {
      const pending = probeServer(new Context(), httpConfig(), { timeoutMs: 600_000 })
      await vi.advanceTimersByTimeAsync(60_000)
      const result = await pending
      expect(result).toMatchObject({ ok: false, stage: 'connect', closeConfirmed: true })
      // The initial attempt plus three retries.
      expect(events('connect')).toHaveLength(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps one budget across attempts and backoff', async () => {
    const asked: number[] = []
    vi.stubGlobal('fetch', vi.fn(async () => {
      asked.push(Date.now())
      return new Response('rate limited', { status: 429, statusText: 'Too Many Requests' })
    }))
    vi.useFakeTimers()
    try {
      const pending = probeServer(new Context(), httpConfig(), { timeoutMs: 1_200 })
      await vi.advanceTimersByTimeAsync(10_000)
      const result = await pending
      expect(result).toMatchObject({ ok: false, stage: 'connect' })
      // The first backoff fits the budget; the second does not, so no third attempt.
      expect(events('connect')).toHaveLength(2)
      expect(asked[1]! - asked[0]!).toBeLessThanOrEqual(1_200)
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses to wait when the remaining budget cannot hold the backoff', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('rate limited', { status: 429, statusText: 'Too Many Requests' })))
    const result = await probeServer(new Context(), httpConfig(), { timeoutMs: 50 })
    expect(result).toMatchObject({ ok: false, stage: 'connect', closeConfirmed: true })
    expect(events('connect')).toHaveLength(1)
  })

  it('refuses to wait when the server asks for more than the remaining budget', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('rate limited', {
      status: 429,
      statusText: 'Too Many Requests',
      headers: { 'retry-after': '120' },
    })))
    const result = await probeServer(new Context(), httpConfig(), { timeoutMs: 5_000 })
    expect(result).toMatchObject({ ok: false, stage: 'connect', closeConfirmed: true })
    expect(events('connect')).toHaveLength(1)
  })

  it.each([401, 403, 500])('does not retry an HTTP %i response', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status, statusText: 'Nope' })))
    const result = await probeServer(new Context(), httpConfig())
    expect(result).toMatchObject({ ok: false, stage: 'connect' })
    expect(events('connect')).toHaveLength(1)
    expect(events('close')).toHaveLength(1)
  })

  it('prefers the structured status over a 429 mention in the failure text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500, statusText: '429 Too Many Requests' })))
    const result = await probeServer(new Context(), httpConfig())
    expect(result).toMatchObject({ ok: false, stage: 'connect' })
    expect(events('connect')).toHaveLength(1)
  })

  it('retries a failure that names the 429 status without a structured status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, statusText: 'OK' })))
    mockConnect.mockRejectedValueOnce(new Error('upstream replied 429')).mockResolvedValue(undefined)
    vi.useFakeTimers()
    try {
      const pending = probeServer(new Context(), httpConfig())
      await vi.advanceTimersByTimeAsync(1_001)
      expect(await pending).toMatchObject({ ok: true, closeConfirmed: true })
      expect(events('connect')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('restarts a rate-limited listing from its first page after confirmed cleanup', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
    mockListTools.mockResolvedValueOnce(page(['discarded'], 'cursor'))
      .mockRejectedValueOnce(Object.assign(new Error('request failed'), { statusCode: 429 }))
      .mockResolvedValueOnce(page(['retained']))
    vi.useFakeTimers()
    try {
      const pending = probeServer(new Context(), httpConfig())
      await vi.advanceTimersByTimeAsync(1_001)
      expect(await pending).toMatchObject({ ok: true, toolNames: ['retained'], closeConfirmed: true })
      expect(mockListTools.mock.calls).toEqual([[undefined], [{ cursor: 'cursor' }], [undefined]])
      expect(mockEvents).toEqual(['transport', 'connect', 'close', 'transport', 'connect', 'close'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry a failure whose text only mentions a rate limit', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, statusText: 'OK' })))
    mockConnect.mockRejectedValue(new Error('rate limit exceeded'))
    const result = await probeServer(new Context(), httpConfig())
    expect(result).toMatchObject({ ok: false, stage: 'connect' })
    expect(events('connect')).toHaveLength(1)
  })

  it('does not retry a non-HTTP failure after the transport recovered from a 429', async () => {
    const responses = [
      new Response('rate limited', { status: 429, statusText: 'Too Many Requests' }),
      new Response('{}', { status: 200, statusText: 'OK' }),
    ]
    vi.stubGlobal('fetch', vi.fn(async () => responses.shift() ?? new Response('{}', { status: 200 })))
    // The transport retries its own request: the probe must classify the latest
    // response, not the 429 that was already recovered from.
    mockServer.secondRequestSucceeds = true
    const result = await probeServer(new Context(), httpConfig())
    expect(result).toMatchObject({ ok: false, stage: 'connect' })
    expect(events('connect')).toHaveLength(1)
  })

  it('returns the abort failure and makes no new call when the signal aborts during the backoff', async () => {
    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn(async () => {
      setTimeout(() => { controller.abort() }, 10)
      return new Response('rate limited', { status: 429, statusText: 'Too Many Requests' })
    }))
    const result = await probeServer(new Context(), httpConfig(), { signal: controller.signal })
    expect(result).toMatchObject({ ok: false, stage: 'connect', message: 'probe aborted', closeConfirmed: true })
    expect(events('connect')).toHaveLength(1)
  })

  it('does not open another generation when the previous cleanup failed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('rate limited', { status: 429, statusText: 'Too Many Requests' })))
    mockClose.mockImplementation(async function (this: InstanceType<typeof MockClient>) {
      mockEvents.push('close')
      await this.transport?.close()
      throw new Error('cleanup failed')
    })
    const result = await probeServer(new Context(), httpConfig())
    expect(result).toMatchObject({ ok: false, stage: 'connect', cleanupError: containing('cleanup failed') })
    expect(events('connect')).toHaveLength(1)
  })
})
