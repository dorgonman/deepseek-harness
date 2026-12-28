// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import type { ModelRequestProgress } from '@deepseek-ai/dsh-llm/types'
import { RequestProgress } from '../src/client/chat/RequestProgress.tsx'
import { RunningStatus } from '../src/client/chat/RunningStatus.tsx'
import { en } from '../src/client/locale.ts'

const t = makeTranslate(en, commonEn)
const queued = {
  phase: 'queued', node: 'test-node', model: 'chat-example', requestsAhead: 3, active: 1, estimatedWaitMs: 60000,
} as const

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('stops observing a disconnected or closing Turn and keeps its running row', async () => {
  vi.useFakeTimers()
  const read = vi.fn<(signal: AbortSignal) => Promise<ModelRequestProgress | null>>().mockResolvedValue(queued)
  const props = { readProgress: read, t, startTime: Date.now() }
  const view = render(<RunningStatus {...props} paused={false} />)
  await act(() => vi.advanceTimersByTimeAsync(0))
  const running = view.container.querySelector('[data-chat-running]')
  expect(running?.textContent).toContain('ahead')
  view.rerender(<RunningStatus {...props} paused />)
  expect(read.mock.calls[0]![0].aborted).toBe(true)
  expect(running?.textContent).not.toContain('ahead')
  await act(() => vi.advanceTimersByTimeAsync(5_000))
  expect(read).toHaveBeenCalledTimes(1)
  view.rerender(<RunningStatus {...props} paused={false} />)
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(read).toHaveBeenCalledTimes(2)
  view.rerender(<RunningStatus {...props} paused={false} holding />)
  expect(read.mock.calls[1]![0].aborted).toBe(true)
  expect(view.container.querySelector('[data-chat-running]')).toBe(running)
  expect(running?.getAttribute('aria-hidden')).toBe('true')
  expect(running?.textContent).not.toContain('ahead')
})

it('retires the old rank in a hidden tab and resumes on a fresh reading', async () => {
  vi.useFakeTimers()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const read = vi.fn<(signal: AbortSignal) => Promise<ModelRequestProgress | null>>()
    .mockResolvedValueOnce(queued).mockResolvedValueOnce({ phase: 'assigning' })
  const view = render(<RequestProgress t={t} read={read} />)
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(view.container.textContent).toContain('ahead')
  hidden.mockReturnValue(true)
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  await act(() => vi.advanceTimersByTimeAsync(10000))
  expect(read).toHaveBeenCalledTimes(1)
  expect(read.mock.calls[0]?.[0].aborted).toBe(true)
  expect(view.container.textContent).toBe('')
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(view.container.textContent).toContain('Awaiting node')
  expect(read).toHaveBeenCalledTimes(2)
})

it('separates node assignment, approximate queue depth, and execution and clears on failure', async () => {
  vi.useFakeTimers()
  const read = vi.fn<(signal: AbortSignal) => Promise<ModelRequestProgress | null>>()
    .mockResolvedValueOnce({ phase: 'assigning' }).mockResolvedValueOnce(queued)
    .mockResolvedValueOnce({ phase: 'processing', model: queued.model, node: queued.node })
    .mockRejectedValueOnce(new Error('offline'))
  const view = render(<RequestProgress t={t} read={read} />)
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(screen.getByRole('status').textContent).toContain('Awaiting node')
  expect(view.container.textContent).not.toContain('ahead')
  await act(() => vi.advanceTimersByTimeAsync(2000))
  expect(screen.getByRole('status').textContent).toContain('Requests ahead ≈ 3 · 1 running')
  expect(view.container.textContent).toContain('Est. wait')
  expect(view.container.textContent).toContain('test-node')
  await act(() => vi.advanceTimersByTimeAsync(2000))
  expect(screen.getByRole('status').textContent).toContain('Processing input')
  expect(view.container.textContent).not.toContain('ahead')
  await act(() => vi.advanceTimersByTimeAsync(2000))
  expect(view.container.textContent).toBe('')
  view.unmount()
  await act(() => vi.advanceTimersByTimeAsync(6000))
  expect(read).toHaveBeenCalledTimes(4)
})

it.each([0, 1])('keeps the running request separate with %i ahead', async (requestsAhead) => {
  const read = async (): Promise<ModelRequestProgress> => ({ ...queued, requestsAhead })
  render(<RequestProgress t={t} read={read} />)
  expect((await screen.findByRole('status')).textContent).toContain(`Requests ahead ≈ ${requestsAhead} · 1 running`)
})

it('clears a stale rank on timeout and ignores a late result without overlapping reads', async () => {
  vi.useFakeTimers()
  const pending = Promise.withResolvers<ModelRequestProgress>()
  const read = vi.fn<(signal: AbortSignal) => Promise<ModelRequestProgress | null>>()
    .mockResolvedValueOnce(queued).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(null)
  const view = render(<RequestProgress t={t} read={read} />)
  await act(() => vi.advanceTimersByTimeAsync(2_000))
  expect(view.container.textContent).toContain('ahead')
  await act(() => vi.advanceTimersByTimeAsync(4_000))
  expect(read.mock.calls[1]![0].aborted).toBe(true)
  expect(read).toHaveBeenCalledTimes(2)
  expect(view.container.textContent).toBe('')
  await act(async () => { pending.resolve(queued); await pending.promise })
  expect(view.container.textContent).toBe('')
  await act(() => vi.advanceTimersByTimeAsync(2_000))
  expect(read).toHaveBeenCalledTimes(3)
  expect(view.container.textContent).toBe('')
})

it('distinguishes measured startup latency from queue estimates and drops it during generation', async () => {
  vi.useFakeTimers()
  const performance = {
    node: queued.node, runtime: 'test-runtime',
    short: {
      date: '2026-01-01', samples: 2, inputTokens: 32, outputTokens: 8,
      cold: { firstMs: 5_200, wallMs: 6_000, queueMs: 0 }, warm: { firstMs: 400, wallMs: 1_000, queueMs: 0 },
    },
  }
  const read = vi.fn<(signal: AbortSignal) => Promise<ModelRequestProgress | null>>()
    .mockResolvedValueOnce({ ...queued, performance })
    .mockResolvedValueOnce({ phase: 'generating', node: queued.node, model: queued.model, performance })
  const view = render(<RequestProgress t={t} read={read} />)
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(view.container.textContent).toContain('32-token test · First output 5.2s cold / 0.4s resident')
  await act(() => vi.advanceTimersByTimeAsync(2_000))
  expect(screen.getByRole('status').textContent).toBe('Generating')
  expect(view.container.textContent).not.toContain('First output')
  expect(view.container.textContent).not.toContain('Est. wait')
})

it('drops late responses from the previous session and never keeps a timer after unmount', async () => {
  const { promise, resolve } = Promise.withResolvers<ModelRequestProgress>()
  const oldRead = vi.fn((_signal: AbortSignal) => promise)
  const view = render(<RequestProgress t={t} read={oldRead} />)
  const nextRead = async (): Promise<ModelRequestProgress> => ({ phase: 'unavailable' })
  view.rerender(<RequestProgress t={t} read={nextRead} />)
  expect(oldRead.mock.calls[0]![0].aborted).toBe(true)
  await act(async () => { resolve(queued); await promise })
  expect(screen.getByRole('status').textContent).toContain('unavailable')
  expect(view.container.textContent).not.toContain('test-node')
})
