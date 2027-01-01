// A stale "cannot be reached" clears by itself (owner, 2026-12-06): the app asks Rust to check again every address
// whose last check was not ok when it opens, when the window comes back, when the network check sees an address
// answer and every 35 s while one is stale; Rust always answers the list as stored now.
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>, answer: (_cmd: string, _args: Record<string, unknown>): unknown => null }))
type Round = { up: number; checks: Array<{ module: string; target: string; ok: boolean | null }> }
const net = vi.hoisted(() => ({ handler: null as null | ((event: { payload: Round }) => void) }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return tauri.answer(cmd, args) }),
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: Round }) => void) => { if (name === 'network-check') net.handler = handler; return () => { net.handler = null } }),
}))

import { currentSites, resetSitesForTests, setSitesForTests, useStaleRecheck, type Site } from './sitesApi'

const rechecks = () => tauri.calls.filter((call) => call.cmd === 'sites_recheck').length
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
type Word = 'ok' | 'unreachable' | 'credentials_rejected'
const ap = (vault: Word | null, argo: Word | null = null): Site[] => [{ key: 'AP', environments: [{ env: 'QAT', vaultUrl: 'https://vault.example', argoUrl: 'https://argo.example', pulsars: [],
  vaultStatus: vault && { status: vault, checkedAt: 1 }, argoStatus: argo && { status: argo, checkedAt: 1 } }] }]
const shown = () => currentSites()[0]?.environments[0]?.vaultStatus?.status
const sight = (state: 'visible' | 'hidden'): void => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state }) }

beforeEach(() => {
  tauri.calls = []
  tauri.answer = () => null
  net.handler = null
  resetSitesForTests()
  sight('visible')
  vi.useFakeTimers()
})
afterEach(() => { vi.useRealTimers() })

describe('stale address statuses', () => {
  it('are checked again when the app opens, and the list Rust answers is what everyone reads', async () => {
    tauri.answer = (cmd) => (cmd === 'sites_recheck' ? ap('ok') : null)
    renderHook(() => useStaleRecheck())
    await flush()
    expect(tauri.calls).toEqual([{ cmd: 'sites_recheck', args: {} }])
    expect(shown()).toBe('ok')
  })

  it('show what is stored now when Rust had nothing to check: the status turned ok by another path (an AI call)', async () => {
    // The window read the list while the address was down; the database says ok since.
    setSitesForTests(ap('unreachable'))
    tauri.answer = (cmd) => (cmd === 'sites_recheck' ? ap('ok') : null)
    renderHook(() => useStaleRecheck())
    await flush()
    expect(shown()).toBe('ok')
    expect(rechecks()).toBe(1)
  })

  it('stay as they are when the re-check fails', async () => {
    setSitesForTests(ap('unreachable'))
    tauri.answer = () => { throw new Error('no database') }
    renderHook(() => useStaleRecheck())
    await flush()
    expect(shown()).toBe('unreachable')
  })

  it('are checked again when the window comes back, and when the network check sees a Vault or Argo CD address answer', async () => {
    const { unmount } = renderHook(() => useStaleRecheck())
    await flush()
    act(() => { window.dispatchEvent(new Event('focus')) })
    await flush()
    expect(rechecks()).toBe(2)
    const round = (vault: boolean | null, other = true): void => net.handler!({ payload: { up: 1, checks: [
      { module: 'vault', target: 'vault.example:443', ok: vault },
      { module: 'jenkins', target: 'jenkins.example:443', ok: other },
    ] } })
    // Down, or not checked yet, or another module's address: nothing to ask for.
    act(() => { round(false); round(null); round(false, false); round(false) })
    await flush()
    expect(rechecks()).toBe(2)
    // It answers: asked once, not again for every round it keeps answering.
    act(() => { round(true); round(true) })
    await flush()
    expect(rechecks()).toBe(3)
    act(() => { round(false); round(true) })
    await flush()
    expect(rechecks()).toBe(4)
    unmount()
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(rechecks()).toBe(4)
    expect(net.handler).toBeNull()
  })

  it('answering on the first round heard counts as coming back (the window opened after the network did)', async () => {
    renderHook(() => useStaleRecheck())
    await flush()
    act(() => { net.handler!({ payload: { up: 1, checks: [{ module: 'argocd', target: 'argo.example:443', ok: true }] } }) })
    await flush()
    expect(rechecks()).toBe(2)
  })

  it('are checked again every 35 s while one is stale, and not while the window is out of sight', async () => {
    tauri.answer = (cmd) => (cmd === 'sites_recheck' ? ap('unreachable') : null)
    const { unmount } = renderHook(() => useStaleRecheck())
    await flush()
    expect(rechecks()).toBe(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(34_999) })
    expect(rechecks()).toBe(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(rechecks()).toBe(2)
    sight('hidden')
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000) })
    expect(rechecks()).toBe(2)
    sight('visible')
    await act(async () => { await vi.advanceTimersByTimeAsync(35_000) })
    expect(rechecks()).toBe(3)
    // Everything answers again: nothing more is asked.
    tauri.answer = (cmd) => (cmd === 'sites_recheck' ? ap('ok', 'ok') : null)
    await act(async () => { await vi.advanceTimersByTimeAsync(35_000) })
    expect(rechecks()).toBe(4)
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000) })
    expect(rechecks()).toBe(4)
    unmount()
  })

  it('never ask by themselves for a login Argo CD refused (sent again it locks the account); a Vault token is looked up again', async () => {
    tauri.answer = (cmd) => (cmd === 'sites_recheck' ? ap('ok', 'credentials_rejected') : null)
    const { unmount } = renderHook(() => useStaleRecheck())
    await flush()
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000) })
    expect(rechecks()).toBe(1)
    unmount()
    tauri.answer = (cmd) => (cmd === 'sites_recheck' ? ap('credentials_rejected', 'ok') : null)
    renderHook(() => useStaleRecheck())
    await flush()
    await act(async () => { await vi.advanceTimersByTimeAsync(70_000) })
    expect(rechecks()).toBe(4)
  })
})
