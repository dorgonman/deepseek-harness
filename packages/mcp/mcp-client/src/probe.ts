/**
 * One-shot MCP server probe: connect, read the server identity, list tools,
 * close. Nothing registers on `ctx.tools` and no `serverName` is reserved.
 * OAuth refreshes persist updated credentials. The probe answers a configuration surface's
 * "test this server" without touching the live instance set. Expected
 * failures return a stage-classified value rather than throwing, so a wire
 * caller renders the outcome without exception mapping.
 *
 * HTTP 429 retries share the probe deadline and honor Retry-After. Each
 * attempt reports retry metadata separately from its public diagnostic.
 * A new transport opens only after confirmed cleanup.
 *
 * @module
 */

import { Client, SdkHttpError } from '@modelcontextprotocol/client'
import type { Context } from '@deepseek-ai/cordis'
import type { FetchLike } from '@modelcontextprotocol/client'
import type { McpCloseResult, McpProbeFailure, McpProbeResult, McpProbeStage, McpProbeSuccess } from './types.ts'
import { McpTemplateBinding } from './credentials.ts'
import { McpGeneration } from './generation.ts'
import { McpLocalError, oauthFailure } from './diagnostic.ts'
import type { McpAuthorizationRequired } from './diagnostic.ts'
import { McpOAuthCredentials } from './oauth-credentials.ts'
import type { Config } from './index.ts'

/** Options for one {@link probeServer} call. */
export interface McpProbeOptions {
  /** Budget for the whole probe (connect + listing) in milliseconds; default 10000. */
  timeoutMs?: number
  /** Maximum listing pages before returning a truncated result; default 16. */
  maxPages?: number
  /** Maximum raw tool names retained in the result; default 512. */
  maxToolNames?: number
  /**
   * Abort the in-flight probe; settles as a failure at the current stage after
   * bounded generation cleanup.
   */
  signal?: AbortSignal
}

/** Default whole-probe budget (ms): interactive surfaces need a bounded answer. */
const DEFAULT_PROBE_TIMEOUT_MS = 10_000

/** Listing page cap: a cursor loop or firehose server ends as truncation, not a hang. */
const PROBE_MAX_PAGES = 16

/** Tool-name cap on the returned list. */
const PROBE_MAX_TOOL_NAMES = 512

/** Maximum retry attempts for rate-limited (429) responses. */
const MAX_RATE_LIMIT_RETRIES = 3

/** Initial backoff delay for 429 retries (ms). */
const INITIAL_RETRY_DELAY_MS = 1000

/** HTTP status that marks a rate-limited response. */
const RATE_LIMIT_STATUS = 429

/**
 * An explicit mention of the 429 status. Used only when a failure carries no
 * structured status; arbitrary prose such as "rate limit" is not classified.
 */
const RATE_LIMIT_STATUS_MENTION = /\b429\b/

/** Typed retry metadata of one rate-limited attempt. */
interface McpProbeRetry {
  /** HTTP status the transport reported. */
  status: number
  /** Server-requested wait in milliseconds, when the transport exposed one. */
  retryAfterMs?: number
  /** Zero-based index of the attempt that failed. */
  attempt: number
}

/** One attempt's outcome: its public result, its cleanup result, and retry metadata. */
type McpProbeAttempt =
  | { ok: true; result: McpProbeSuccess; cleanup: McpCloseResult }
  | { ok: false; result: McpProbeFailure; cleanup: McpCloseResult; retry?: McpProbeRetry }

/** The HTTP failure the transport's responses reported during one attempt. */
interface McpHttpObservation {
  /** HTTP status of the last non-OK response. */
  status?: number
  /** Server-requested wait in milliseconds, from the last non-OK response. */
  retryAfterMs?: number
}

/**
 * The HTTP status a transport failure carries, when the transport exposes one.
 *
 * The MCP SDK reports HTTP failures as `SdkHttpError`, whose `status` getter
 * carries the response's status code; other transports may expose a plain
 * `status` or `statusCode` field instead.
 * @param error - the caught failure.
 * @returns the structured HTTP status, or undefined when the failure carries none.
 */
function httpStatusOf(error: unknown): number | undefined {
  if (error instanceof SdkHttpError) return error.status
  if (typeof error !== 'object' || error === null) return undefined
  const status = (error as { status?: unknown }).status
  if (typeof status === 'number' && Number.isInteger(status)) return status
  const statusCode = (error as { statusCode?: unknown }).statusCode
  if (typeof statusCode === 'number' && Number.isInteger(statusCode)) return statusCode
  return undefined
}

/**
 * Whether a failure explicitly names the 429 status. Arbitrary prose does not
 * count: only the status itself, written out, marks a rate limit.
 * @param error - the caught failure.
 * @returns true when the failure's text names the 429 status.
 */
function namesRateLimitStatus(error: unknown): boolean {
  if (error instanceof Error) return RATE_LIMIT_STATUS_MENTION.test(error.message)
  return typeof error === 'string' && RATE_LIMIT_STATUS_MENTION.test(error)
}

/**
 * The server-requested wait carried by an HTTP response, when it exposes one.
 *
 * `Retry-After` is either a delay in seconds or an HTTP date; both forms are
 * read from the response header, never from prose.
 * @param response - the observed HTTP response.
 * @returns the delay in milliseconds, or undefined when the response carries no usable value.
 */
function retryAfterOf(response: Response): number | undefined {
  const header = response.headers.get('retry-after')
  if (header === null || header.trim() === '') return undefined
  const seconds = Number(header.trim())
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000))
  const date = Date.parse(header)
  if (Number.isNaN(date)) return undefined
  return Math.max(0, date - Date.now())
}

/** Records the HTTP failures the transport's responses reported during one attempt. */
class McpHttpObserver {
  private observation: McpHttpObservation = {}

  /**
   * Record one response, keeping only the latest one: a successful response
   * clears earlier failure metadata, so a later non-HTTP failure is not
   * misclassified by a 429 that the transport already recovered from.
   * @param response - the response the transport received.
   */
  observe(response: Response): void {
    if (response.ok) {
      this.observation = {}
      return
    }
    const retryAfterMs = retryAfterOf(response)
    this.observation = { status: response.status, ...retryAfterMs === undefined ? {} : { retryAfterMs } }
  }

  /** The observed HTTP failure metadata, if the transport reported any. */
  get failure(): McpHttpObservation {
    return this.observation
  }
}

/**
 * Wrap the transport's request function so the probe observes the HTTP
 * responses the transport receives.
 * @param base - the transport's request function; the global fetch when none is bound.
 * @param observer - the observer recording non-OK responses.
 * @returns the wrapped request function.
 */
function observedFetch(base: FetchLike | undefined, observer: McpHttpObserver): FetchLike {
  const request = base ?? ((url: string | URL, init?: RequestInit) => globalThis.fetch(url, init))
  return async (url, init) => {
    const response = await request(url, init)
    observer.observe(response)
    return response
  }
}

/**
 * The typed retry metadata of one failed attempt, when the failure may be retried.
 *
 * A structured status decides: the transport's own HTTP status first, the
 * observed response status second. Only a failure without any structured
 * status falls back to the narrow explicit mention of the 429 status.
 * @param error - the attempt's raw failure.
 * @param observed - the HTTP failure the transport's responses reported.
 * @param attempt - zero-based index of the attempt that failed.
 * @returns the retry metadata, or undefined when the failure is not a rate limit.
 */
function retryMetadataOf(error: unknown, observed: McpHttpObservation, attempt: number): McpProbeRetry | undefined {
  const status = httpStatusOf(error) ?? observed.status
  if (status !== undefined) {
    if (status !== RATE_LIMIT_STATUS) return undefined
    const retryAfterMs = observed.status === status ? observed.retryAfterMs : undefined
    return { status, ...retryAfterMs === undefined ? {} : { retryAfterMs }, attempt }
  }
  if (!namesRateLimitStatus(error)) return undefined
  return { status: RATE_LIMIT_STATUS, attempt }
}

/**
 * The wait before the next attempt: the exponential backoff, extended to the
 * server-requested wait when the transport exposed one.
 * @param attempt - zero-based index of the attempt that failed.
 * @param retryAfterMs - server-requested wait, when the transport exposed one.
 * @returns the wait in milliseconds.
 */
function backoffMs(attempt: number, retryAfterMs?: number): number {
  const backoff = INITIAL_RETRY_DELAY_MS * 2 ** attempt
  return retryAfterMs === undefined ? backoff : Math.max(backoff, retryAfterMs)
}

/**
 * Wait out the backoff, or stop when the signal aborts.
 *
 * The abort listener is removed after the timer completes and after the
 * cancellation alike, so a cancelled wait leaves no listener behind.
 * @param delayMs - the wait in milliseconds.
 * @param signal - optional abort signal that cancels the wait.
 * @returns true when the wait completed, false when the signal aborted it.
 */
async function retryBackoff(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    let settled = false
    const timeout = setTimeout(() => { finish(true) }, delayMs)
    function finish(completed: boolean): void {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      signal?.removeEventListener('abort', abort)
      resolve(completed)
    }
    function abort(): void {
      finish(false)
    }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}

function resolveProbeOptions(options: McpProbeOptions) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const maxPages = options.maxPages ?? PROBE_MAX_PAGES
  const maxToolNames = options.maxToolNames ?? PROBE_MAX_TOOL_NAMES
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('probeServer: timeoutMs must be a positive finite number')
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new TypeError('probeServer: maxPages must be a positive safe integer')
  if (!Number.isSafeInteger(maxToolNames) || maxToolNames < 1) throw new TypeError('probeServer: maxToolNames must be a positive safe integer')
  return { timeoutMs, maxPages, maxToolNames, signal: options.signal }
}

/**
 * Probe a server without registering tools or reserving its namespace.
 *
 * One budget covers every attempt and every backoff: the attempt bound and the
 * remaining budget both stop the loop. A rate limit is retried only after the
 * previous generation's cleanup was confirmed, and only when the wait fits the
 * remaining budget; otherwise the failure is returned as it stands.
 * @param ctx - context providing template sources when expansion is enabled.
 * @param config - transport configuration; its startup budget does not bound the probe.
 * @param options - whole-probe budget, listing caps, and cancellation signal.
 * @returns the connect/list outcome and independent cleanup result after bounded closure.
 * @throws for invalid options, malformed templates, or a missing required credentials provider.
 */
export async function probeServer(ctx: Context, config: Config, options: McpProbeOptions = {}): Promise<McpProbeResult> {
  const spec = resolveProbeOptions(options)
  const startedAt = Date.now()
  const remaining = (): number => spec.timeoutMs - (Date.now() - startedAt)
  let attempt = 0
  for (;;) {
    const outcome = await probeAttempt(ctx, config, spec, startedAt, attempt)
    const result = { ...outcome.result, ...outcome.cleanup }
    if (outcome.ok || outcome.retry === undefined) return result
    if (outcome.retry.attempt >= MAX_RATE_LIMIT_RETRIES) return result
    // An unconfirmed or failed cleanup leaves the transport state unknown: no new generation opens.
    if (!outcome.cleanup.closeConfirmed || outcome.cleanup.cleanupError !== undefined) return result
    const wait = backoffMs(outcome.retry.attempt, outcome.retry.retryAfterMs)
    // The wait must fit the remaining budget, or the probe stops instead of overspending it.
    if (wait >= remaining()) return result
    if (!(await retryBackoff(wait, spec.signal))) {
      return {
        ok: false,
        stage: outcome.result.stage,
        message: 'probe aborted',
        durationMs: Date.now() - startedAt,
        ...outcome.cleanup,
      }
    }
    if (remaining() <= 0) return { ...result, durationMs: Date.now() - startedAt }
    attempt += 1
  }
}

/**
 * Open and settle one transport generation within the shared probe budget.
 *
 * The attempt keeps the typed retry metadata of its failure next to the
 * public diagnostic text, so the retry loop never parses the text back.
 * @param ctx - context providing template sources when expansion is enabled.
 * @param config - transport configuration; its startup budget does not bound the probe.
 * @param spec - the resolved probe options.
 * @param startedAt - epoch milliseconds when the probe started.
 * @param attempt - zero-based index of this attempt.
 * @returns the attempt's public result, its cleanup result, and retry metadata.
 */
async function probeAttempt(
  ctx: Context,
  config: Config,
  spec: ReturnType<typeof resolveProbeOptions>,
  startedAt: number,
  attempt: number,
): Promise<McpProbeAttempt> {
  const remaining = (): number => {
    const budget = spec.timeoutMs - (Date.now() - startedAt)
    if (budget <= 0) throw new McpLocalError('MCP operation timed out', 'MCP_TIMEOUT')
    return budget
  }
  const binding = new McpTemplateBinding(ctx, config)
  const client = new Client({ name: 'dsh-mcp-probe', version: '0.0.1' }, { capabilities: {}, versionNegotiation: { mode: 'auto' } })
  const generation = new McpGeneration(client, config.closeTimeoutMs, error => binding.diagnostic(error, 'cleanup'))
  const abort = (): void => { void generation.close() }
  spec.signal?.addEventListener('abort', abort, { once: true })
  if (spec.signal?.aborted) abort()
  let stage: McpProbeStage = 'connect'
  let result: McpProbeSuccess | McpProbeFailure
  let authorizationFailure: McpAuthorizationRequired | undefined
  let retry: McpProbeRetry | undefined
  const observer = new McpHttpObserver()
  if (config.transport === 'streamable-http' && config.oauth !== undefined) client.onerror = (error) => {
    const required = oauthFailure(error)
    if (required !== undefined) { authorizationFailure = required; abort() }
  }
  try {
    const resolved = await generation.run(signal => binding.resolve(signal), remaining())
    const oauthConfig = resolved.transport === 'streamable-http' ? resolved.oauth : undefined
    const oauth = resolved.transport === 'streamable-http' && oauthConfig !== undefined
      ? await generation.run(async (signal) => {
        const credentials = new McpOAuthCredentials(ctx, oauthConfig)
        const grant = await credentials.read(new URL(resolved.url).href, signal)
        binding.remember(grant.tokens.access_token)
        return credentials.transport(grant, signal, (url, init) => generation.run(() => globalThis.fetch(url, init)))
      }, remaining()) : undefined
    await generation.connect(resolved, remaining(), observedFetch(oauth?.fetch, observer), oauth === undefined ? undefined : {
      ...oauth.authProvider,
      token: async () => binding.remember(await oauth.authProvider.token()),
    })
    const identity = client.getServerVersion()
    const serverInfo = identity === undefined ? undefined : { name: identity.name, version: identity.version }
    stage = 'list'
    const toolNames: string[] = []
    let truncated = false
    let cursor: string | undefined
    if (client.getServerCapabilities()?.tools !== undefined) {
      for (let page = 0; page < spec.maxPages; page++) {
        const response = await generation.run(signal => client.request(
          { method: 'tools/list', ...cursor === undefined ? {} : { params: { cursor } } }, { signal },
        ), remaining())
        for (const tool of response.tools) {
          if (toolNames.length >= spec.maxToolNames) { truncated = true; break }
          toolNames.push(tool.name)
        }
        cursor = response.nextCursor
        if (cursor === undefined || truncated) break
        if (page === spec.maxPages - 1) truncated = true
      }
    }
    if (authorizationFailure !== undefined) throw authorizationFailure
    result = { ok: true, ...serverInfo === undefined ? {} : { serverInfo }, toolNames, truncated, durationMs: Date.now() - startedAt }
  } catch (error) {
    const cause = authorizationFailure ?? error
    let message: string
    if (spec.signal?.aborted) {
      message = 'probe aborted'
    } else if (cause instanceof McpLocalError && cause.code === 'MCP_TIMEOUT') {
      message = `MCP probe timed out after ${spec.timeoutMs} ms. Check live server status separately.`
    } else {
      message = binding.diagnostic(cause, stage)
      if (config.transport === 'streamable-http' && authorizationFailure === undefined) {
        retry = retryMetadataOf(cause, observer.failure, attempt)
      }
    }
    result = { ok: false, stage, message, durationMs: Date.now() - startedAt }
  } finally {
    spec.signal?.removeEventListener('abort', abort)
  }
  const cleanup = await generation.close()
  if (result.ok) return { ok: true, result, cleanup }
  return { ok: false, result, cleanup, ...retry === undefined ? {} : { retry } }
}
