// 使用须知's gate: the app is not rendered until accepted; 同意并继续 only once all 8 are ticked (the counter follows);
// no Esc or outside click closes it; 不同意 quits Penguin; the 中文 / EN pill switches the language.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const VIEW = { required: true, termsVersion: '2026-12', record: null }
const ACCEPTED = { required: false, termsVersion: '2026-12', record: { termsVersion: '2026-12', acceptedAt: 1, name: 'Zhang San', appVersion: '1.16.0' } }
// App storage answers empty (it loads as the page starts; the language pill writes to it).
const invoke = vi.hoisted(() => vi.fn(async (command: string, _args?: unknown): Promise<unknown> => (command === 'db_list_app_values' ? {} : command.startsWith('db_list_') ? [] : null)))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
const exit = vi.hoisted(() => vi.fn(async (_code?: number) => undefined))
vi.mock('@tauri-apps/plugin-process', () => ({ exit }))

import { getLanguage, setLanguage } from '../lib/i18n'
import { TermsGate } from './TermsGate'

beforeEach(() => {
  invoke.mockClear()
  invoke.mockImplementation(async (command: string) => (command === 'terms_status' ? VIEW : command === 'terms_accept' ? ACCEPTED : storage(command)))
  exit.mockClear()
  ;(window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
})
afterEach(() => {
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  setLanguage('en', { remember: false })
})

// App storage (the language pill remembers the choice) answers empty.
const storage = (command: string): unknown => (command === 'db_list_app_values' ? {} : command.startsWith('db_list_') ? [] : null)
const app = <div data-testid="app">app</div>

describe('the terms gate', () => {
  it('mounts no app while required; agree stays off until all 8 are ticked, the counter follows', async () => {
    render(<TermsGate>{app}</TermsGate>)
    await screen.findByTestId('terms-gate')
    expect(screen.queryByTestId('app')).toBeNull()
    const agree = screen.getByTestId('terms-agree')
    expect(agree).toBeDisabled()
    expect(agree.textContent).toBe('8 more to tick')
    expect(screen.getByTestId('terms-count').textContent).toBe('0/8')
    for (const item of [1, 2, 3, 4, 5, 6, 7]) fireEvent.click(screen.getByTestId(`terms-item-${item}`).querySelector('input')!)
    expect(screen.getByTestId('terms-count').textContent).toBe('7/8')
    expect(agree).toBeDisabled()
    expect(agree.textContent).toBe('1 more to tick')
    // Unticking one takes it back.
    fireEvent.click(screen.getByTestId('terms-item-7').querySelector('input')!)
    expect(screen.getByTestId('terms-count').textContent).toBe('6/8')
    fireEvent.click(screen.getByTestId('terms-item-7').querySelector('input')!)
    fireEvent.click(screen.getByTestId('terms-item-8').querySelector('input')!)
    expect(screen.getByTestId('terms-count').textContent).toBe('8/8')
    expect(agree).toBeEnabled()
    expect(agree.textContent).toBe('Agree and continue')
    fireEvent.click(agree)
    await screen.findByTestId('app')
    expect(invoke).toHaveBeenCalledWith('terms_accept')
    expect(screen.queryByTestId('terms-gate')).toBeNull()
  })

  it('has no close: Esc and a click outside change nothing; 不同意 quits Penguin', async () => {
    render(<TermsGate>{app}</TermsGate>)
    const gate = await screen.findByTestId('terms-gate')
    expect(screen.queryByRole('button', { name: /close/i })).toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.keyDown(gate, { key: 'Escape' })
    fireEvent.click(gate)
    expect(screen.getByTestId('terms-gate')).toBeInTheDocument()
    expect(screen.queryByTestId('app')).toBeNull()
    fireEvent.click(screen.getByTestId('terms-quit'))
    expect(exit).toHaveBeenCalledWith(0)
    expect(invoke).not.toHaveBeenCalledWith('terms_accept')
  })

  it('an accepted person sees the app; the language pill switches the language', async () => {
    invoke.mockImplementation(async (command: string) => (command.startsWith('db_') ? storage(command) : ACCEPTED))
    const view = render(<TermsGate>{app}</TermsGate>)
    await screen.findByTestId('app')
    view.unmount()
    invoke.mockImplementation(async (command: string) => (command === 'terms_status' ? VIEW : storage(command)))
    render(<TermsGate>{app}</TermsGate>)
    await screen.findByTestId('terms-gate')
    fireEvent.click(screen.getByRole('button', { name: '中文' }))
    expect(getLanguage()).toBe('zh')
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('用 Penguin 前，先看完这 8 条'))
    expect(screen.getByTestId('terms-agree').textContent).toBe('还差 8 条')
  })

  it('a failed save says why and keeps the gate', async () => {
    invoke.mockImplementation(async (command: string) => { if (command === 'terms_accept') throw new Error('disk full'); return command.startsWith('db_') ? storage(command) : VIEW })
    render(<TermsGate>{app}</TermsGate>)
    await screen.findByTestId('terms-gate')
    for (const item of [1, 2, 3, 4, 5, 6, 7, 8]) fireEvent.click(screen.getByTestId(`terms-item-${item}`).querySelector('input')!)
    await act(async () => { fireEvent.click(screen.getByTestId('terms-agree')) })
    expect((await screen.findByRole('alert')).textContent).toContain('disk full')
    expect(screen.queryByTestId('app')).toBeNull()
  })
})
