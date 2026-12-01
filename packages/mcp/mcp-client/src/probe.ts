/**
 * One-shot MCP server probe: connect, read the server identity, list tools,
 * close. Nothing registers on `ctx.tools` and no `serverName` is reserved.
 * OAuth refreshes persist updated credentials. The probe answers a configuration surface's
 * "test this server" without touching the live instance set. Expected
 * failures return a stage-classified value rather than throwing, so a wire
 * caller renders the outcome without exception mapping.
 *
 * @module
 */

import { Client } from '@modelcontextprotocol/client'
import type { Context } from '@deepseek-ai/cordis'
import type { McpProbeFailure, McpProbeResult, McpProbeStage, McpProbeSuccess } from './types.ts'
import { McpTemplateBinding } from './credentials.ts'
import { McpGeneration } from './generation.ts'
import { oauthFailure } from './diagnostic.ts'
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
 * Check if an error is a rate-limit (429) response from an SSE transport.
 * @param error - caught error that may contain HTTP status information.
 * @returns true if this appears to be a 429 Too Many Requests error.
 */
function isRateLimitError(error: unknown): boolean {
  // Check for common 429 error patterns
  if (error instanceof Error) {
    const message = error.message.toLowerCase()
    return message.includes('429') || message.includes('too many requests') || message.includes('rate limit')
  }
  // Check for structured error with status code
  if (error !== null && typeof error === 'object' && 'status' in error) {
    return (error as { status: unknown }).status === 429
  }
  return false
}

/**
 * Exponential backoff sleep for retry attempts.
 * @param attempt - current retry attempt (0-based).
 * @param signal - optional abort signal to cancel the sleep.
 */
async function retryBackoff(attempt: number, signal?: AbortSignal): Promise<void> {
  const delay = INITIAL_RETRY_DELAY_MS * Math.pow(2, attempt)
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(resolve, delay)
    const abort = (): void => {
      clearTimeout(timeout)
      reject(signal?.reason ?? new Error('Probe aborted during retry backoff'))
    }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}

/**
 * Probe a server without registering tools or reserving its namespace.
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
  
  // Retry loop for rate-limited connections
  let lastError: unknown
  for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt++) {
    if (attempt > 0) {
      // Exponential backoff before retry
      await retryBackoff(attempt - 1, spec.signal)
      if (remaining() <= 0) {
        // Budget exhausted during backoff
        lastError = new Error('Probe timeout exhausted during rate-limit retry backoff')
        break
      }
    }
    
    try {
      return await probeAttempt(ctx, config, spec, startedAt)
    } catch (error) {
      lastError = error
      // Only retry on 429 errors
      if (isRateLimitError(error) && attempt < MAX_RATE_LIMIT_RETRIES) {
        ctx.logger?.info(`MCP probe rate-limited (429), retrying (attempt ${attempt + 1}/${MAX_RATE_LIMIT_RETRIES})...`)
        continue
      }
      // Non-retryable error or max retries exceeded
      throw error
    }
  }
  
  // All retries exhausted
  throw lastError
}

/**
 * Single probe attempt (factored out to support retry loop).
 */
async function probeAttempt(
  ctx: Context,
  config: Config,
  spec: ReturnType<typeof resolveProbeOptions> & { signal?: AbortSignal },
  startedAt: number,
): Promise<McpProbeResult> {
  const remaining = (): number => spec.timeoutMs - (Date.now() - startedAt)
  const binding = new McpTemplateBinding(ctx, config)
  const client = new Client({ name: 'dsh-mcp-probe', version: '0.0.1' }, { capabilities: {}, versionNegotiation: { mode: 'auto' } })
  const generation = new McpGeneration(client, config.closeTimeoutMs, error => binding.diagnostic(error, 'cleanup'))
  const abort = (): void => { void generation.close() }
  spec.signal?.addEventListener('abort', abort, { once: true })
  if (spec.signal?.aborted) abort()
  let stage: McpProbeStage = 'connect'
  let result: McpProbeSuccess | McpProbeFailure
  let authorizationFailure: McpAuthorizationRequired | undefined
  if (config.transport === 'streamable-http' && config.oauth !== undefined) client.onerror = (error) => {
    const failure = oauthFailure(error)
    if (failure !== undefined) { authorizationFailure = failure; abort() }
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
    await generation.connect(resolved, remaining(), oauth?.fetch, oauth === undefined ? undefined : {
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
    result = { ok: false, stage, message: spec.signal?.aborted ? 'probe aborted' : binding.diagnostic(authorizationFailure ?? error, stage), durationMs: Date.now() - startedAt }
  } finally {
    spec.signal?.removeEventListener('abort', abort)
  }
  return { ...result, ...await generation.close() }
}
