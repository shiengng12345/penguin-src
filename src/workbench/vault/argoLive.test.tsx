// Owner 2026-11-29: an AI's argocd_restart left the Argo page on the old tree until 刷新 was pressed. The page reads the
// app again when Rust says an Argo write finished, and keeps reading every few seconds while something is rolling out.
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  answer: (_cmd: string): unknown => undefined,
  calls: [] as string[],
  heard: new Map<string, (event: { payload: unknown }) => void>(),
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => { tauri.calls.push(cmd); return (await tauri.answer(cmd)) ?? storageAtStart(cmd) }) }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => { tauri.heard.set(name, handler); return () => { tauri.heard.delete(name) } }),
}))

import { ArgoPane } from './ArgoPane'
import { PaneShown } from './paneState'
import type { ArgoApp, ArgoAppDetail } from './opsApi'
import { resetOpsCache } from './opsCache'

const PLACE = { site: 'CP', env: 'QAT' }
const row = (health: string): ArgoApp => ({ name: 'auth', project: 'default', namespace: 'fpms', health, sync: 'Synced', operation: null, revision: 'abc1234', autoSync: false,
  verdict: health === 'Healthy' ? { level: 'ok', zh: '正常', en: 'Fine' } : { level: 'busy', zh: '正在发布', en: 'Rolling out' } })
const detail = (health: string): ArgoAppDetail => ({ ...row(health), repo: '', path: '', targetRevision: 'main', operationMessage: null, operationFinishedAt: null, conditions: [],
  resources: [{ group: 'apps', kind: 'Deployment', namespace: 'fpms', name: 'auth', health, message: '', sync: 'Synced' }], pods: [], tree: [], history: [] })
const appReads = (): number => tauri.calls.filter((c) => c === 'argocd_app').length
const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }) }
let health = 'Healthy'

beforeEach(() => {
  resetOpsCache(); localStorage.clear(); tauri.calls = []; tauri.heard.clear(); health = 'Healthy'
  tauri.answer = (cmd) => (cmd === 'argocd_list_apps' ? [row(health)] : cmd === 'argocd_app' ? detail(health) : undefined)
})
afterEach(() => { vi.useRealTimers(); Object.defineProperty(document, 'hidden', { configurable: true, value: false }) })

describe('the Argo page follows changes made elsewhere', () => {
  it('reads the open app again when an Argo write for it finished (an AI restart), and ignores other apps and places', async () => {
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await screen.findByTestId('argo-app-bar')
    await flush()
    const before = appReads()
    const tell = tauri.heard.get('argo-app-changed')
    expect(tell).toBeDefined()
    await act(async () => { tell!({ payload: { site: 'CP', env: 'QAT', app: 'other' } }); tell!({ payload: { site: 'CP', env: 'UAT', app: 'auth' } }) })
    await flush()
    expect(appReads()).toBe(before)
    const lists = tauri.calls.filter((c) => c === 'argocd_list_apps').length
    await act(async () => { tell!({ payload: { site: 'CP', env: 'QAT', app: 'auth' } }) })
    await flush()
    expect(appReads()).toBe(before + 1)
    // The list's row learns the new state too.
    expect(tauri.calls.filter((c) => c === 'argocd_list_apps').length).toBe(lists + 1)
  })

  it('while the app rolls out it reads again every 5 s, not while the window is hidden, and stops once healthy', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] })
    health = 'Progressing'
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await flush(); await flush()
    expect(screen.getByTestId('argo-app-bar')).toBeTruthy()
    const start = appReads()
    await act(async () => { vi.advanceTimersByTime(5000) }); await flush()
    expect(appReads()).toBe(start + 1)
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    await act(async () => { vi.advanceTimersByTime(15000) }); await flush()
    expect(appReads()).toBe(start + 1)
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    health = 'Healthy'
    await act(async () => { vi.advanceTimersByTime(5000) }); await flush()
    expect(appReads()).toBe(start + 2)
    await act(async () => { vi.advanceTimersByTime(30000) }); await flush()
    expect(appReads()).toBe(start + 2)
  })

  it('a failed read mid-rollout does not stop the reads', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] })
    health = 'Progressing'
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await flush(); await flush()
    const start = appReads()
    const ok = tauri.answer
    tauri.answer = (cmd) => (cmd === 'argocd_app' ? Promise.reject({ code: 'upstream', message_zh: '断了', message_en: 'blip', retryable: true }) : ok(cmd))
    await act(async () => { vi.advanceTimersByTime(5000) }); await flush()
    tauri.answer = ok
    await act(async () => { vi.advanceTimersByTime(5000) }); await flush()
    expect(appReads()).toBe(start + 2)
  })

  // PLAN D16b: Argo CD is read at most 3 times a second, so a read can take longer than a tick; ticks must not pile up
  // behind it (a Tauri command is never cancelled: they would all still go out, even after the page closed).
  it('while it rolls out a tick reads nothing while the last read is still on its way', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] })
    health = 'Progressing'
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await flush(); await flush()
    const start = appReads()
    const ok = tauri.answer
    let answer: (value: unknown) => void = () => undefined
    tauri.answer = (cmd) => (cmd === 'argocd_app' ? new Promise((resolve) => { answer = resolve }) : ok(cmd))
    await act(async () => { vi.advanceTimersByTime(5000) }); await flush()
    expect(appReads()).toBe(start + 1)
    await act(async () => { vi.advanceTimersByTime(20000) }); await flush()
    expect(appReads()).toBe(start + 1)
    tauri.answer = ok
    await act(async () => { answer(detail('Progressing')) }); await flush()
    await act(async () => { vi.advanceTimersByTime(5000) }); await flush()
    expect(appReads()).toBe(start + 2)
  })

  it('a page Ops keeps hidden reads nothing on its timer while the app rolls out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] })
    health = 'Progressing'
    render(<PaneShown.Provider value={false}><ArgoPane place={PLACE} argoUrl={null} /></PaneShown.Provider>)
    await flush(); await flush()
    const start = appReads()
    expect(start).toBeGreaterThan(0)
    await act(async () => { vi.advanceTimersByTime(20000) }); await flush()
    expect(appReads()).toBe(start)
  })

  it('reads nothing on a timer while the app stands still', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] })
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await flush(); await flush()
    const start = appReads()
    await act(async () => { vi.advanceTimersByTime(30000) }); await flush()
    expect(appReads()).toBe(start)
  })
})
