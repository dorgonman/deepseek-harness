/** Session-scoped request status, independent of the transcript and running clock. */
import { memo, useEffect, useState } from 'react'
import type { ModelRequestProgress } from '@deepseek-ai/dsh-llm/types'
import type { ChatFlowDataInjected, ChatViewSlotProps } from '../contract/slots.ts'
import { formatRunDuration } from './message-chrome.ts'
import css from './ChatView.module.css'

interface Props {
  readonly read: NonNullable<ChatFlowDataInjected['readRequestProgress']>
  readonly t: ChatViewSlotProps['t']
}

/**
 * Read one request at a time while the page is visible. A new Session or
 * hidden page retires both the pending read and the displayed queue position.
 * @param props - scoped read capability and localized Chat copy.
 * @returns the current verified phase and optional estimates, or no line between requests.
 */
export const RequestProgress = memo(function RequestProgress({ read, t }: Props) {
  const [current, setCurrent] = useState<{ owner: Props['read']; value: ModelRequestProgress }>()
  useEffect(() => {
    let visible: AbortController | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    async function refresh(lifetime: AbortSignal): Promise<void> {
      const deadline = new AbortController()
      const signal = AbortSignal.any([lifetime, deadline.signal])
      timer = setTimeout(() => {
        deadline.abort()
        setCurrent(undefined)
      }, 4_000)
      let value: ModelRequestProgress | null = null
      try {
        value = await read(signal)
      } catch (_error) {
        // A failed progress read clears the rank without interrupting the Turn.
      }
      if (lifetime.aborted) return
      clearTimeout(timer)
      if (value && !signal.aborted) setCurrent({ owner: read, value })
      else setCurrent(undefined)
      timer = setTimeout(() => { void refresh(lifetime) }, 2_000)
    }
    function onVisibility(): void {
      visible?.abort()
      clearTimeout(timer)
      if (document.hidden) {
        setCurrent(undefined)
        return
      }
      visible = new AbortController()
      void refresh(visible.signal)
    }
    document.addEventListener('visibilitychange', onVisibility)
    onVisibility()
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      visible?.abort()
      clearTimeout(timer)
    }
  }, [read])
  if (current?.owner !== read) return null
  const { value } = current
  const status = [t(`progress.${value.phase}`)]
  if (!('node' in value)) {
    return <div className={css.requestProgress} role="status" data-request-phase={value.phase}>{status[0]}</div>
  }
  if (value.requestsAhead !== undefined && value.active !== undefined) {
    status.push(t('progress.ahead', { ahead: value.requestsAhead, active: value.active }))
  }
  if (value.estimatedWaitMs !== undefined) {
    const duration = formatRunDuration(Math.max(value.estimatedWaitMs, 1000), t).map(p => p.text).join('')
    status.push(t('progress.wait', { duration }))
  }
  const short = value.performance?.short
  return (
    <div className={css.requestProgress} data-request-phase={value.phase}>
      <div role="status" aria-atomic="true">{status.join(' · ')}</div>
      <div className={css.requestDetail}>{value.node} · {value.model}</div>
      {short && value.phase !== 'generating' && (
        <div className={css.requestDetail}>
          {t('progress.sample', {
            input: short.inputTokens,
            cold: (short.cold.firstMs / 1000).toFixed(1), warm: (short.warm.firstMs / 1000).toFixed(1),
          })}
        </div>
      )}
    </div>
  )
})
