/**
 * AgentSelect: the composer's agent seat (`conversation.input.right`).
 *
 * One level of selection, beside the model picker: the trigger shows the
 * agent the Session is bound to, and the menu lists every agent the Host's
 * roster names. Choosing one commits the binding through the Host's `select`
 * Remote; a Session that already started a turn keeps its agent, and the
 * refusal is shown in the menu instead of being swallowed.
 *
 * The roster and the binding come from the per-session agent directory the
 * resolver owns; the picker reads that store and writes through its verbs.
 */
import {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconUserOutlineRegular,
  MenuSurface,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type FocusEvent, type ReactNode } from 'react'
import clsx from 'clsx'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
// Type-only: the `useDocumentPortal` standard prop merge.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: the `conversation.input.right` slot declaration.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { AgentSelectInjected } from './slots.ts'
import type { AgentKey } from './locales.ts'
import css from './AgentSelect.module.css'

/**
 * Render the composer agent seat.
 * @param props - the injected face (directory store and verbs) plus the standard locale seat.
 * @returns the trigger and, while open, the agent menu.
 */
export function AgentSelect(
  { directory, load, select, t, useDocumentPortal }:
    AgentSelectInjected & Pick<PropsRuntime<'conversation.input.right'>, 'useDocumentPortal'> & PropsLocale<'agent'>,
): ReactNode {
  const state = useSyncExternalStore(
    fn => directory.subscribe(fn),
    () => directory.getSnapshot(),
  )
  const Portal = useDocumentPortal()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const id = useId()
  const anchorStyle: CSSProperties & Record<'--dsh-agent-anchor', string> = {
    '--dsh-agent-anchor': `--dsh-agent-${id.replace(/[^\w-]/g, '')}`,
  }

  const current = state.agents.find(agent => agent.id === state.current)
  const busy = state.status === 'loading' || state.status === 'selecting'
  const waiting = current === undefined && state.status === 'loading'
  const label = waiting ? t('trigger.loading') : current?.name ?? t('trigger.fallback')
  const failure = state.failure

  useEffect(() => {
    if (state.status === 'idle') load()
  }, [state.status, load])

  const show = (): void => {
    triggerRef.current?.focus()
    setOpen(true)
    if (!busy) load()
  }

  const close = (restoreFocus = false): void => {
    setOpen(false)
    if (restoreFocus) queueMicrotask(() => { triggerRef.current?.focus() })
  }

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: MouseEvent): void => {
      if (rootRef.current?.contains(event.target as Node) === true) return
      if (menuRef.current?.contains(event.target as Node) === true) return
      close()
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('mousedown', closeOutside)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('mousedown', closeOutside)
    }
  }, [open])

  const moveFocus = (offset: number): void => {
    const items = itemRefs.current.filter(item => item !== null && !item.disabled)
    if (items.length === 0) return
    const active = items.findIndex(item => item === document.activeElement)
    const start = offset > 0 ? 0 : items.length - 1
    const next = active === -1 ? start : (active + offset + items.length) % items.length
    items[next]?.focus()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!open) return
    if (event.key === 'Escape') {
      event.preventDefault()
      close(true)
      return
    }
    if (event.key === 'Tab') {
      close()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveFocus(event.key === 'ArrowDown' ? 1 : -1)
    }
  }

  const onBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (rootRef.current?.contains(event.relatedTarget) === true) return
    if (menuRef.current?.contains(event.relatedTarget) === true) return
    close()
  }

  const choose = (agentId: string): void => {
    void select(agentId).then((result) => {
      if (result === undefined) return
      // The refusal keeps the menu open: the roster and the bound agent are
      // unchanged, and the menu names the reason.
      if (result.ok) close(true)
    })
  }

  const failureText = (code: string, message: string, translate: (key: AgentKey, params?: Record<string, unknown>) => string): string => {
    if (code === 'acp-agent/locked') return translate('error.locked')
    return translate('error.action', { message: code === 'acp-agent/not-found' ? message : `${code}: ${message}` })
  }

  const kindLabel = (kind: 'native' | 'external'): string => (kind === 'native' ? t('kind.native') : t('kind.external'))

  return (
    <div
      ref={rootRef}
      className={css.root}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      onMouseDown={(event) => {
        // Pressing non-focusable card content would move focus to the body
        // and close the menu through onBlur; the rows keep their default.
        const target = event.target as Partial<Element>
        if (target.closest?.('button') != null
          && menuRef.current?.contains(event.target as Node) === true
          && target.closest('a[href], input, select, textarea, [role="button"], [contenteditable], [tabindex]') === null
        ) event.preventDefault()
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        style={anchorStyle}
        aria-label={current === undefined ? t('trigger.fallback') : t('trigger.aria', { agent: current.name })}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${id}-menu` : undefined}
        title={label}
        aria-busy={busy}
        onClick={() => {
          if (open) {
            close(true)
          } else {
            show()
          }
        }}
      >
        <IconUserOutlineRegular className={css.triggerIcon} size={16} />
        <span className={css.triggerLabel}>{label}</span>
        {busy
          ? <StateDot state="ongoing" />
          : <IconChevronDownOutlineRegular className={clsx(css.chevron, open && css.chevronOpen)} />}
      </button>

      {open && <Portal>
        <MenuSurface
          ref={menuRef}
          id={`${id}-menu`}
          className={css.menu}
          style={anchorStyle}
          role="menu"
          aria-label={t('menu.aria')}
          aria-busy={busy}
        >
          {state.status === 'loading' && <div className={css.status}>{t('status.loading')}</div>}
          {failure !== null && (
            <div className={css.error}>
              <span>{failureText(failure.code, failure.message, t)}</span>
              <button type="button" className={css.retry} onClick={load}>{t('retry')}</button>
            </div>
          )}
          <div className={css.groups}>
            {state.agents.map((agent, index) => {
              const selected = agent.id === state.current
              return (
                <button
                  ref={(node) => { itemRefs.current[index] = node }}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className={clsx(css.option, selected && css.selected)}
                  key={agent.id}
                  title={agent.name}
                  disabled={busy}
                  onClick={() => { choose(agent.id) }}
                >
                  <span className={css.optionCopy}>
                    <span className={css.agentName}>{agent.name}</span>
                    <span className={css.agentKind}>{kindLabel(agent.kind)}</span>
                  </span>
                  <span className={css.check}>
                    {state.pending === agent.id && <StateDot state="ongoing" />}
                    {state.pending !== agent.id && selected && <IconCheckOutlineRegular />}
                  </span>
                </button>
              )
            })}
          </div>
          {state.status === 'ready' && state.agents.length === 0 && (
            <div className={css.empty} role="status">{t('menu.empty')}</div>
          )}
        </MenuSurface>
      </Portal>}
    </div>
  )
}
