// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createPortal } from 'react-dom'
import type { ComponentProps, FC, ReactNode } from 'react'
import type { AgentDirectoryState } from '../src/client/directory.ts'
import { AgentSelect } from '../src/client/AgentSelect.tsx'
import { zh } from '../src/client/locales.ts'

/** The renderer's portal into this test document, as a mounted Slot receives it. */
const Portal: FC<{ children?: ReactNode }> = ({ children }) => createPortal(children, document.body)

/** The Session the picker's seat belongs to. */
const sessionId = brandString<SessionId>('agent-select')

/** The picker's translate seat, reading the package's own Chinese dictionary. */
const t: ComponentProps<typeof AgentSelect>['t'] = (key, params) => {
  const template = (zh as Record<string, string>)[key] ?? key
  return params === undefined
    ? template
    : template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

/** The roster the Host serves: the native agent and the configured external one. */
const roster = [
  { id: 'native', name: 'Native agent', kind: 'native' as const },
  { id: 'vela', name: 'Vela', kind: 'external' as const },
]

/** A directory snapshot over the roster. */
function state(overrides: Partial<AgentDirectoryState> = {}): AgentDirectoryState {
  return {
    agents: roster,
    current: 'native',
    status: 'ready',
    pending: null,
    failure: null,
    ...overrides,
  }
}

afterEach(cleanup)

describe('AgentSelect', () => {
  it('shows the bound agent and lists every agent of the roster', () => {
    const directory = createSnapshotStore(state())
    render(<AgentSelect
      directory={directory}
      load={vi.fn()}
      select={vi.fn()}
      t={t}
      useDocumentPortal={() => Portal}
    />)

    const trigger = screen.getByRole('button', { name: '选择智能体，当前 Native agent' })
    expect(trigger.textContent).toContain('Native agent')

    fireEvent.click(trigger)
    const rows = screen.getAllByRole('menuitemradio')
    expect(rows.map(row => row.textContent)).toEqual(['Native agent内置', 'Vela外部'])
    expect(rows[0]!.getAttribute('aria-checked')).toBe('true')
    expect(rows[1]!.getAttribute('aria-checked')).toBe('false')
  })

  it('reads a restored binding before the menu opens', () => {
    const load = vi.fn()
    render(<AgentSelect
      directory={createSnapshotStore(state({ current: null, status: 'idle' }))}
      load={load}
      select={vi.fn()}
      t={t}
      useDocumentPortal={() => Portal}
    />)
    expect(load).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('moves through the menu with arrow keys and lets Tab leave the picker', () => {
    render(<AgentSelect
      directory={createSnapshotStore(state())}
      load={vi.fn()}
      select={vi.fn()}
      t={t}
      useDocumentPortal={() => Portal}
    />)
    const trigger = screen.getByRole('button', { name: /选择智能体/ })
    fireEvent.click(trigger)
    const rows = screen.getAllByRole('menuitemradio')
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rows[0])
    fireEvent.keyDown(rows[0]!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(rows[1])
    expect(fireEvent.keyDown(rows[1]!, { key: 'Tab' })).toBe(true)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('submits the chosen agent and closes the menu', async () => {
    const directory = createSnapshotStore(state())
    const select = vi.fn(async () => {
      directory.set(state({ current: 'vela' }))
      return { ok: true as const, value: { sessionId, agent: 'vela' } }
    })
    render(<AgentSelect
      directory={directory}
      load={vi.fn()}
      select={select}
      t={t}
      useDocumentPortal={() => Portal}
    />)

    fireEvent.click(screen.getByRole('button', { name: /选择智能体/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Vela/ }))
    await waitFor(() => { expect(select).toHaveBeenCalledWith('vela') })
    await waitFor(() => { expect(screen.queryByRole('menu')).toBeNull() })
    expect(screen.getByRole('button', { name: '选择智能体，当前 Vela' })).toBeTruthy()
  })

  it('surfaces a refused selection with the Host’s reason', async () => {
    const directory = createSnapshotStore(state())
    const select = vi.fn(async () => {
      directory.set(state({
        status: 'error',
        failure: { code: 'acp-agent/locked', message: 'This session has already started' },
      }))
      return { ok: false as const, error: new RemoteError('gateway/internal', 'locked', {}) }
    })
    render(<AgentSelect
      directory={directory}
      load={vi.fn()}
      select={select}
      t={t}
      useDocumentPortal={() => Portal}
    />)

    fireEvent.click(screen.getByRole('button', { name: /选择智能体/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Vela/ }))
    await waitFor(() => {
      expect(screen.getByText('本会话已开始对话，无法更换智能体。')).toBeTruthy()
    })
    // The menu stays open: the roster and the bound agent are unchanged.
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(screen.getByRole('button', { name: '选择智能体，当前 Native agent' })).toBeTruthy()
  })

  it('names an unknown agent failure with the Host’s code and message', async () => {
    const directory = createSnapshotStore(state({
      status: 'error',
      failure: { code: 'acp-agent/not-found', message: 'Unknown agent: vela' },
    }))
    render(<AgentSelect
      directory={directory}
      load={vi.fn()}
      select={vi.fn()}
      t={t}
      useDocumentPortal={() => Portal}
    />)

    fireEvent.click(screen.getByRole('button', { name: /选择智能体/ }))
    expect(screen.getByText('智能体操作失败：Unknown agent: vela')).toBeTruthy()
  })
})
