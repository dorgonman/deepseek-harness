/**
 * Project the managed host's read-only observations into bounded, display-only measurements.
 * @module dsh-llm-pi-ai/kinf-progress
 */

import { randomBytes } from 'node:crypto'
import type { ModelLatencySample, ModelPerformance, ModelRequestProgress, ModelWorkload } from '@deepseek-ai/dsh-llm'
import { deliveredKinfJob, type KinfSnapshot } from './kinf-resident-chat.ts'

type Fields = Record<string, unknown>
const nodeName = /^[a-z][a-z0-9-]{0,62}$/
const variant = /^chat-[A-Za-z0-9][A-Za-z0-9_-]{0,94}$/
const maxElapsed = 96 * 60 * 60 * 1000

function fields(value: unknown): Fields | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Fields
  return undefined
}

function number(value: unknown, max: number, min = 0): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

function count(value: unknown, max: number, min = 0): value is number {
  return number(value, max, min) && Number.isSafeInteger(value)
}

function rate(value: unknown): value is number {
  return number(value, 1e7) && value > 0
}

function freshNode(snapshot: KinfSnapshot): string | undefined {
  const node = snapshot.host.registered_node
  const stamp = snapshot.observedAt
  if (typeof node !== 'string' || !nodeName.test(node) || node === 'auto'
    || typeof stamp !== 'number' || !Number.isSafeInteger(stamp) || stamp > Date.now() || Date.now() - stamp > 10000) return
  return node
}

/**
 * Check a direct model or placement against the verified serving identity.
 * @param requested - Original KINF request model.
 * @param model - Observed serving variant.
 * @param node - Observed registered node for node-specific requests.
 * @returns Whether both requested constraints match the observation.
 */
export function matchesKinfSelection(requested: string, model: unknown, node: unknown): boolean {
  if (typeof model !== 'string' || !variant.test(model)) return false
  if (requested === model || requested === model + '~auto' || requested === 'auto~auto') return true
  return typeof node === 'string' && node !== 'auto' && nodeName.test(node)
    && (requested === model + '~' + node || requested === 'auto~' + node)
}

function workload(data: Fields): ModelWorkload | undefined {
  if (typeof data.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.date)
    || !count(data.samples, 1000000, 1) || !count(data.input_tokens, 1e8, 1) || !count(data.output_tokens, 1e8, 1)) return
  return { date: data.date, samples: data.samples, inputTokens: data.input_tokens, outputTokens: data.output_tokens }
}

function latency(data: Fields | undefined): ModelLatencySample | undefined {
  if (!data || !number(data.first_ms, maxElapsed, 1) || !number(data.wall_ms, maxElapsed, data.first_ms)
    || !number(data.queue_ms, data.first_ms)) return
  const common = { firstMs: data.first_ms, wallMs: data.wall_ms, queueMs: data.queue_ms }
  if (rate(data.decode_tps)) return {
    ...common, decodeTps: data.decode_tps,
    ...rate(data.prefill_tps) ? { prefillTps: data.prefill_tps } : {},
  }
  if (rate(data.output_span_tps)) return { ...common, outputSpanTps: data.output_span_tps }
  return undefined
}

function measurements(model: Fields, node: string): ModelPerformance | undefined {
  const runtime = model.runtime_generation
  if (typeof runtime !== 'string' || !/^[\w.-]{1,80}$/.test(runtime)) return
  const raw = fields(model.performance)
  const pair = fields(raw?.short)
  const cold = latency(fields(pair?.cold))
  const warm = latency(fields(pair?.warm))
  const conditions = pair && workload(pair)
  const short = conditions && cold && warm && (cold.decodeTps === undefined) === (warm.decodeTps === undefined)
    ? { ...conditions, cold, warm } : undefined
  const task = fields(raw?.agent)
  const agentWork = task && workload(task)
  const agent = agentWork && number(task.queue_ms, maxElapsed) && rate(task.prefill_tps)
    && rate(task.decode_tps) && number(task.turn_ms, maxElapsed, task.queue_ms)
    ? { ...agentWork, prefillTps: task.prefill_tps, decodeTps: task.decode_tps, queueMs: task.queue_ms, turnMs: task.turn_ms }
    : undefined
  if (!short && !agent) return
  return { node, runtime, ...short && { short }, ...agent && { agent } }
}

/** Match catalog evidence only to the verified node and exact serving variant.
 * @param snapshot - one passive host observation.
 * @returns matched display profiles, excluding duplicates and unsupported models.
 */
export function kinfMeasurements(snapshot: KinfSnapshot): Map<string, ModelPerformance> {
  const output = new Map<string, ModelPerformance>()
  const node = freshNode(snapshot)
  if (!node) return output
  const seen = new Set<string>()
  for (const model of snapshot.models) {
    const id = model?.logical_model
    if (!model || typeof id !== 'string' || !variant.test(id)) continue
    if (seen.has(id)) {
      output.delete(id)
      output.delete(id + '~' + node)
      continue
    }
    seen.add(id)
    if (model.serving_variant_id !== id || model.instance !== snapshot.host.instance
      || model.configured !== true || model.configuration_validated !== true || model.instance_profile_allowed !== true) continue
    const profile = measurements(model, node)
    if (profile) {
      output.set(id, profile)
      output.set(id + '~' + node, profile)
    }
  }
  return output
}

/** Fresh random ID in the Gateway's response namespace, independent of the prompt scope.
 * @returns an opaque, independently generated ID for one submission.
 */
export function kinfRequestId(): string {
  const bytes = randomBytes(16)
  return 'kinf-' + bytes.readBigUInt64BE(0).toString() + '-' + bytes.readBigUInt64BE(8).toString()
}

/**
 * Confirm a generated tool refusal without interpreting proxy message text.
 * @param observation - authenticated host snapshot.
 * @param request - the submitting Session's in-flight Chat request.
 * @returns whether the exact model delivered a tool argument refusal.
 */
export function kinfRejectedTool(
  observation: KinfSnapshot,
  request: { readonly id: string; readonly model: string; readonly started: number },
): boolean {
  const node = freshNode(observation)
  if (!node) return false
  const job = deliveredKinfJob(observation, request.id, request.started, 'failed')
  return job?.failure_code === 'invalid_tool_arguments'
    && typeof observation.observedAt === 'number' && typeof job.accepted_at_unix_ms === 'number'
    && observation.observedAt >= job.accepted_at_unix_ms
    && matchesKinfSelection(request.model, job.model, node)
}

/** Display only a fresh, unique, request-bound reading. A missing job does not imply queue admission.
 * @param observation - passive host snapshot from the configured local authority.
 * @param request - one in-flight Chat submission on this Session.
 * @returns anonymous progress or null at settlement.
 */
export function kinfProgress(
  observation: KinfSnapshot,
  request: { readonly id: string; readonly model: string; readonly started: number },
): ModelRequestProgress | null {
  const node = freshNode(observation)
  const unavailable = { phase: 'unavailable' } as const
  if (!node) return unavailable
  const matches = observation.jobs.filter(j => j?.request_id === request.id)
  if (matches.length === 0) return Date.now() - request.started < 10000 ? { phase: 'assigning' } : unavailable
  const job = matches[0]
  const model = job?.model
  if (matches.length !== 1 || !job || job.id !== request.id
    || typeof observation.observedAt !== 'number'
    || !count(job.accepted_at_unix_ms, observation.observedAt, request.started)
    || typeof model !== 'string' || !variant.test(model)
    || !matchesKinfSelection(request.model, model, node)) return unavailable
  if (job.generation_complete === true || job.state === 'cancelling') return null
  const detail = fields(job.progress)
  if (!detail || job.generation_complete !== false || job.cancel_reason !== '') return unavailable
  const phase = detail.phase
  // Inventory can change while an admitted request retains its original target.
  // The rank still belongs to this job, but the new recipe's times may not.
  const revision = job.target_config_revision
  const profile = typeof revision === 'string' && /^[0-9a-f]{64}$/.test(revision)
    && observation.models.find(row => row?.logical_model === model)?.target_config_revision === revision
    ? kinfMeasurements(observation).get(model) : undefined
  const identity = { node, model, ...profile && { performance: profile } }
  if (job.state === 'running' && (phase === 'processing' || phase === 'generating')) return { ...identity, phase }
  if (job.state !== 'queued' || !count(detail.requests_ahead, 80) || !count(detail.active, 80)
    || (phase !== 'queued' && phase !== 'loading' && phase !== 'waiting_for_tools' && phase !== 'handover')) return unavailable
  return {
    ...identity, phase, requestsAhead: detail.requests_ahead, active: detail.active,
    ...phase === 'queued' && count(detail.estimated_wait_ms, maxElapsed, 1) ? { estimatedWaitMs: detail.estimated_wait_ms } : {},
  }
}

interface KinfTimingSample {
  readonly queueMs: number
  readonly serviceTtftMs: number
  readonly prefillMs?: number
  readonly evaluated?: number
  readonly decodeMs?: number
  readonly generated?: number
}

/** Extract only provider time intervals and validated native counters, never the raw job.
 * @param job - verified delivered response for the current step.
 * @returns optional metrics for the settled reply.
 */
export function kinfTimings(job: Fields): KinfTimingSample | undefined {
  const times = fields(job.timings)
  if (!times || !number(times.queue_ms, maxElapsed) || !number(times.ttft_ms, maxElapsed)) return
  const native = fields(times.llamacpp)
  return {
    queueMs: times.queue_ms, serviceTtftMs: times.ttft_ms,
    ...native && count(native.prompt_n, 1e8, 1) && number(native.prompt_ms, maxElapsed) && native.prompt_ms > 0
      ? { prefillMs: native.prompt_ms, evaluated: native.prompt_n } : {},
    ...native && count(native.predicted_n, 1e8, 1) && number(native.predicted_ms, maxElapsed) && native.predicted_ms > 0
      ? { decodeMs: native.predicted_ms, generated: native.predicted_n } : {},
  }
}
