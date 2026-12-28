/** Deployment measurements for the currently highlighted picker entry. */
import clsx from 'clsx'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ModelLabelOwner } from './slots.ts'
import css from './ModelSelect.module.css'

function seconds(ms: number): string {
  return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + 's'
}

/** Keep benchmark conditions beside the figures and separate short prompts from tool turns.
 * @param props - focused catalog entry and model translations.
 * @returns a passive note, or nothing for providers without deployment measurements.
 */
export function PerformanceNote({ model, t }: Pick<ModelLabelOwner, 'model'> & PropsLocale<'model'>) {
  const data = model.performance
  if (!data && model.automaticPlacement === undefined) return null
  if (!data) return (
    <div className={clsx(css.performance, 'scrollable')} role="status" data-model-performance={model.id}>
      {model.automaticPlacement ? t('speed.auto') : t('speed.unknown')}
    </div>
  )
  const { short, agent } = data
  const rate = short?.warm.decodeTps === undefined ? t('speed.span') : t('speed.decode')
  return (
    <div className={clsx(css.performance, 'scrollable')} role="status" data-model-performance={model.id}>
      <div className={css.reference}>
        <strong>{data.node}</strong>
        <span>{data.runtime} · {short?.date ?? agent?.date}</span>
      </div>
      {short && <>
        <div>{t('speed.sample', { input: short.inputTokens, output: short.outputTokens, count: short.samples })}</div>
        <div className={css.comparison}>
          <span /><span>{t('speed.cold')}</span><span>{t('speed.warm')}</span>
          <span className={css.metric}>{t('speed.first')}</span>
          <strong>{seconds(short.cold.firstMs)}</strong><strong>{seconds(short.warm.firstMs)}</strong>
          {short.cold.prefillTps !== undefined && short.warm.prefillTps !== undefined && <>
            <span className={css.metric}>{t('speed.prefill')} · {t('speed.rateUnit')}</span>
            <span>{short.cold.prefillTps}</span><span>{short.warm.prefillTps}</span>
          </>}
          <span className={css.metric}>{rate} · {t('speed.rateUnit')}</span>
          <span>{short.cold.decodeTps ?? short.cold.outputSpanTps}</span>
          <span>{short.warm.decodeTps ?? short.warm.outputSpanTps}</span>
        </div>
      </>}
      {agent && <div className={css.agentSample}>
        {t('speed.agent', { input: agent.inputTokens, output: agent.outputTokens, count: agent.samples })}
        {short && short.date !== agent.date && <> · {agent.date}</>}
        <div>{t('speed.prefill')} {agent.prefillTps} · {t('speed.decode')} {agent.decodeTps} {t('speed.rateUnit')}</div>
        <div>{t('speed.queue')} {seconds(agent.queueMs)} · {t('speed.turn')} {seconds(agent.turnMs)}</div>
      </div>}
    </div>
  )
}
