import { act, fireEvent, render, screen, within } from '@testing-library/react'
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
import type { ArgoApp, ArgoAppDetail } from './opsApi'
import { resetOpsCache } from './opsCache'
import { en as EN } from '../lib/i18n/en'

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
afterEach(() => { vi.useRealTimers() })

// Owner 2026-11-30 (mock approved): the opened app's header row stays at the top while the page scrolls, with 刷新
// (read this app and the list again) and 同步 (the existing confirmation; nothing syncs before it is confirmed).
describe('the Argo app header stays on top', () => {
  it('is a sticky bar holding the name, its states, 刷新 and 同步', async () => {
    health = 'Progressing'
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const bar = await screen.findByTestId('argo-app-bar')
    expect(bar.className).toContain('pg-argo-bar')
    expect(within(bar).getByText('auth')).toBeTruthy()
    expect(within(bar).getByTestId('argo-bar-health').textContent).toBe(EN['ops.argo.state_Progressing'])
    expect(within(bar).getByTestId('argo-bar-sync').textContent).toBe(EN['ops.argo.state_Synced'])
    expect(within(bar).getByTestId('argo-refresh')).toBeTruthy()
    expect(within(bar).getByTestId('argo-sync')).toBeTruthy()
  })

  it('刷新 reads the app and the list again, turning while it reads', async () => {
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await screen.findByTestId('argo-app-bar')
    await flush()
    const apps = appReads()
    const lists = tauri.calls.filter((c) => c === 'argocd_list_apps').length
    let release: () => void = () => {}
    const ok = tauri.answer
    tauri.answer = (cmd) => (cmd === 'argocd_app' ? new Promise((done) => { release = () => done(detail(health)) }) : ok(cmd))
    await act(async () => { fireEvent.click(screen.getByTestId('argo-refresh')) })
    await flush()
    expect(appReads()).toBe(apps + 1)
    expect(tauri.calls.filter((c) => c === 'argocd_list_apps').length).toBe(lists + 1)
    expect(screen.getByTestId('argo-refresh').getAttribute('data-state')).toBe('working')
    await act(async () => { release() })
    await flush()
    expect(screen.getByTestId('argo-refresh').getAttribute('data-state')).not.toBe('working')
  })

  it('同步 only opens the confirmation: nothing is written before it is confirmed', async () => {
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const bar = await screen.findByTestId('argo-app-bar')
    await act(async () => { fireEvent.click(within(bar).getByTestId('argo-sync')) })
    await flush()
    expect(screen.getByTestId('argo-sync-confirm')).toBeTruthy()
    expect(tauri.calls).not.toContain('argocd_sync')
  })
})
