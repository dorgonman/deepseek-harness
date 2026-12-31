import { expect, it } from 'vitest'
import { kinfMeasurements, kinfProgress, kinfRequestId, kinfTimings } from '../src/kinf-progress.ts'

const id = kinfRequestId()
const model = 'chat-test'
const node = 'local-node'
const request = { id, model: 'auto~auto', started: 123 }
const conditions = { date: '2026-12-16', samples: 1, input_tokens: 49, output_tokens: 64 }
const sample = { queue_ms: 50, first_ms: 500, wall_ms: 800, decode_tps: 12.3, prefill_tps: 88 }
const measurement = {
  short: { ...conditions, cold: sample, warm: { ...sample, first_ms: 100 } },
  agent: { ...conditions, queue_ms: 2, turn_ms: 1200, prefill_tps: 25, decode_tps: 8 },
}
const row = {
  instance: 'host', logical_model: model, serving_variant_id: model, configured: true, configuration_validated: true,
  target_config_revision: 'a'.repeat(64),
  instance_profile_allowed: true, runtime_generation: 'fixture', performance: measurement,
}
const job = {
  id, request_id: id, model, generation_complete: false, cancel_reason: '', accepted_at_unix_ms: 124,
  target_config_revision: row.target_config_revision,
  state: 'queued', progress: { phase: 'queued', requests_ahead: 0, active: 1, estimated_wait_ms: 1000 },
}
function snapshot() {
  return { host: { instance: 'host', registered_node: node }, jobs: [job], observedAt: Date.now(), models: [row] }
}

it('limits evidence to a single validated recipe and registered node', () => {
  const view = snapshot()
  const profiles = kinfMeasurements(view)
  expect(profiles.get(model)).toMatchObject({ node, runtime: 'fixture', short: {
    cold: { firstMs: 500, decodeTps: 12.3 }, warm: { firstMs: 100 },
  }, agent: { inputTokens: 49, prefillTps: 25, turnMs: 1200 } })
  expect(profiles.get(model + '~' + node)).toBe(profiles.get(model))
  expect(profiles.get(model + '~other')).toBeUndefined()
  expect(profiles.get('auto~auto')).toBeUndefined()
  for (const invalid of [
    { serving_variant_id: 'alias' }, { instance: 'remote' }, { configuration_validated: false },
    { instance_profile_allowed: false }, { configured: false }, { runtime_generation: 'bad\nname' },
    { performance: { short: { ...measurement.short, cold: { ...sample, first_ms: -1 } } } },
    { performance: { agent: { ...measurement.agent, decode_tps: Infinity } } },
  ]) expect(kinfMeasurements({ ...view, models: [{ ...row, ...invalid }] }).size).toBe(0)
  expect(kinfMeasurements({ ...view, models: [row, row] }).size).toBe(0)
  expect(kinfMeasurements({ ...view, observedAt: 0 }).size).toBe(0)
})

it('does not manufacture a queue rank from missing, mismatched, stale or terminal rows', () => {
  const view = snapshot()
  expect(kinfRequestId()).not.toBe(id)
  expect(kinfProgress(view, request)).toMatchObject({ phase: 'queued', requestsAhead: 0, active: 1, estimatedWaitMs: 1000 })
  for (const selected of [model, model + '~auto', model + '~' + node, 'auto~auto', 'auto~' + node]) {
    expect(kinfProgress(view, { ...request, model: selected })).toMatchObject({ phase: 'queued' })
  }
  for (const selected of ['auto~other', 'auto@auto', 'auto@' + node, model + '~other', 'auto~auto~auto', 'chat-wrong~auto']) {
    expect(kinfProgress(view, { ...request, model: selected })).toEqual({ phase: 'unavailable' })
  }
  expect(kinfProgress({ ...view, jobs: [] }, { ...request, started: Date.now() })).toEqual({ phase: 'assigning' })
  expect(kinfProgress({ ...view, observedAt: 0 }, request)).toEqual({ phase: 'unavailable' })
  expect(kinfProgress({
    ...view, observedAt: view.observedAt - 1, jobs: [{ ...job, accepted_at_unix_ms: view.observedAt }],
  }, request)).toEqual({ phase: 'unavailable' })
  expect(kinfProgress({ ...view, jobs: [job, job] }, request)).toEqual({ phase: 'unavailable' })
  for (const invalid of [
    { id: 'other' }, { request_id: 'other' }, { accepted_at_unix_ms: 100 }, { cancel_reason: 'stopped' },
    { progress: { ...job.progress, requests_ahead: 999 } }, { progress: { phase: 'private' } },
  ]) expect(kinfProgress({ ...view, jobs: [{ ...job, ...invalid }] }, request)).toEqual({ phase: 'unavailable' })
  expect(kinfProgress({ ...view, jobs: [{ ...job, generation_complete: true }] }, request)).toBeNull()
  for (const phase of ['handover', 'loading', 'waiting_for_tools', 'processing', 'generating']) {
    const state = phase === 'processing' || phase === 'generating' ? 'running' : 'queued'
    const result = kinfProgress({ ...view, jobs: [{ ...job, state, progress: { ...job.progress, phase } }] }, request)
    expect(result).toMatchObject({ phase, node, model })
    expect(result).not.toHaveProperty('estimatedWaitMs')
    if (state === 'running') expect(result).not.toHaveProperty('requestsAhead')
  }
})

it('keeps a live rank but hides a sample for a replaced or unverified deployment', () => {
  const view = snapshot()
  expect(kinfProgress(view, request)).toMatchObject({ performance: { node, runtime: 'fixture' } })
  for (const target_config_revision of ['b'.repeat(64), '', undefined]) {
    const result = kinfProgress({ ...view, jobs: [{ ...job, target_config_revision }] }, request)
    expect(result).toMatchObject({ phase: 'queued', model, node, requestsAhead: 0, active: 1 })
    expect(result).not.toHaveProperty('performance')
    const changed = kinfProgress({ ...view, models: [{ ...row, target_config_revision }] }, request)
    expect(changed).not.toHaveProperty('performance')
  }
})

it('keeps empirical output spans and native counters distinct', () => {
  const span = { ...sample, decode_tps: undefined, output_span_tps: 33 }
  const profiles = kinfMeasurements({ ...snapshot(), models: [
    { ...row, performance: { short: { ...conditions, cold: span, warm: span } } },
  ] })
  expect(profiles.get(model)?.short?.warm.outputSpanTps).toBe(33)
  expect(profiles.get(model)?.short?.warm.decodeTps).toBeUndefined()
  const timings = { queue_ms: 5, ttft_ms: 15, llama: 'omit' }
  expect(kinfTimings({ timings })).toEqual({ queueMs: 5, serviceTtftMs: 15 })
  expect(kinfTimings({ timings: { ...timings, llamacpp: {
    prompt_n: 5, prompt_ms: 20, predicted_n: 9, predicted_ms: 27,
  } } })).toEqual({ queueMs: 5, serviceTtftMs: 15, evaluated: 5, prefillMs: 20, generated: 9, decodeMs: 27 })
  expect(kinfTimings({ timings: { ...timings, queue_ms: -1 } })).toBeUndefined()
})
