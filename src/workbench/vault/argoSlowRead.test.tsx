// PLAN D16b(1), RECHECK N3: Argo CD is read at most 3 times a second, so a list or an app can take seconds to come. A
// read still going after 1.5 s says so where the page shows it is loading (and how long it has waited); a quick read
// says nothing, and the words go once the answer is in.
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { useEffect, type ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ answer: (_cmd: string): unknown => undefined }))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => (await tauri.answer(cmd)) ?? storageAtStart(cmd)) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))

import { ArgoNodeDrawer } from './ArgoNodeDrawer'
import { ArgoPane } from './ArgoPane'
import { ArgoPodLogs } from './ArgoPodLogs'
import type { ArgoApp, ArgoAppDetail, ArgoTreeNode } from './opsApi'
import { resetOpsCache } from './opsCache'
import { o } from './ops.strings'
import { SlowRead, useSlowRead } from './parts'

const PLACE = { site: 'site-a', env: 'env-a' }
const ROW: ArgoApp = { name: 'auth', project: 'default', namespace: 'apps', health: 'Healthy', sync: 'Synced', operation: null, revision: 'abc1234', autoSync: false, verdict: { level: 'ok', zh: '正常', en: 'Fine' } }
const DETAIL: ArgoAppDetail = { ...ROW, repo: '', path: '', targetRevision: 'main', operationMessage: null, operationFinishedAt: null, conditions: [], resources: [], pods: [], tree: [], history: [] }
const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }) }
const wait = async (ms: number): Promise<void> => { await act(async () => { vi.advanceTimersByTime(ms) }); await flush() }
const said = (): string[] => screen.queryAllByTestId('argo-slow-read').map((one) => one.textContent ?? '')

/** An answer that comes only when `give` is called. */
function later<T>(): { promise: Promise<T>; give(value: T): void } {
  let give: (value: T) => void = () => undefined
  const promise = new Promise<T>((resolve) => { give = resolve })
  return { promise, give }
}

beforeEach(() => {
  resetOpsCache(); localStorage.clear()
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] })
})
afterEach(() => { vi.useRealTimers() })

describe('a long Argo CD read says it is still going', () => {
  it('the list: nothing for 1.5 s, then why and how long under the find box, gone once the list is in', async () => {
    const list = later<ArgoApp[]>()
    tauri.answer = (cmd) => (cmd === 'argocd_list_apps' ? list.promise : cmd === 'argocd_app' ? DETAIL : undefined)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await flush()
    await wait(1_000)
    expect(said()).toEqual([])
    await wait(1_100)
    expect(said()).toEqual([o('argo.slow_read', { s: 2 })])
    expect(screen.getByTestId('argo-list').contains(screen.getByTestId('argo-slow-read'))).toBe(true)
    await wait(1_000)
    expect(said()).toEqual([o('argo.slow_read', { s: 3 })])
    await act(async () => { list.give([ROW]) }); await flush()
    expect(said()).toEqual([])
    expect(screen.getAllByTestId('argo-app-row')).toHaveLength(1)
  })

  it('a quick read says nothing', async () => {
    tauri.answer = (cmd) => (cmd === 'argocd_list_apps' ? [ROW] : cmd === 'argocd_app' ? DETAIL : undefined)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await flush(); await flush()
    await wait(5_000)
    expect(said()).toEqual([])
    expect(screen.getByTestId('argo-app-bar')).toBeTruthy()
  })

  it('the app page: above its skeleton while its first read is long, and under the find box where the app sits under the list (narrow)', async () => {
    const app = later<ArgoAppDetail>()
    tauri.answer = (cmd) => (cmd === 'argocd_list_apps' ? [ROW] : cmd === 'argocd_app' ? app.promise : undefined)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await flush(); await flush()
    await wait(2_000)
    expect(said()).toEqual([o('argo.slow_read', { s: 2 }), o('argo.slow_read', { s: 2 })])
    const [inList, aboveSkeleton] = screen.getAllByTestId('argo-slow-read') as [HTMLElement, HTMLElement]
    // RECHECK-2 n7: wide, the one above the skeleton shows; narrow (the app under the list, its skeleton at the window's
    // bottom edge), the one under the find box, in sight on opening.
    expect(screen.getByTestId('argo-list').contains(inList)).toBe(true)
    expect(inList.className.split(' ')).toContain('md:hidden')
    expect(screen.getByTestId('argo-list').contains(aboveSkeleton)).toBe(false)
    expect(aboveSkeleton.nextElementSibling?.getAttribute('data-testid')).toBe('ops-skeleton')
    expect(aboveSkeleton.className.split(' ')).toContain('max-md:hidden')
    await act(async () => { app.give(DETAIL) }); await flush()
    expect(said()).toEqual([])
    expect(screen.getByTestId('argo-app-bar')).toBeTruthy()
  })

  it('the app page: a later read of the app (刷新) keeps the page and says nothing (RECHECK-2 n2: only the first read is tracked)', async () => {
    const again = later<ArgoAppDetail>()
    let reads = 0
    tauri.answer = (cmd) => (cmd === 'argocd_list_apps' ? [ROW] : cmd === 'argocd_app' ? (++reads === 1 ? DETAIL : again.promise) : undefined)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await flush(); await flush()
    expect(screen.getByTestId('argo-app-bar')).toBeTruthy()
    fireEvent.click(screen.getByTestId('argo-refresh')); await flush()
    await wait(3_000)
    expect(reads).toBe(2)
    expect(said()).toEqual([])
    await act(async () => { again.give(DETAIL) }); await flush()
  })
})

// RECHECK-2 S1: the other Argo CD reads on the page wait behind the same shared pace (every page, MCP tool and AI
// session), so a tab's read can take seconds too: each says it where it shows it is loading.
describe('a tab\'s long read says it is still going', () => {
  it('the map\'s 刷新: under the map\'s sentence, once', async () => {
    const again = later<ArgoAppDetail>()
    let reads = 0
    const mapped: ArgoAppDetail = { ...DETAIL, tree: [{ uid: 'd1', group: 'apps', kind: 'Deployment', namespace: 'apps', name: 'auth', health: 'Healthy', message: '', reason: null, parents: [], createdAt: null, revision: null, version: 'v1', images: [], nodeName: null, containers: null }] }
    tauri.answer = (cmd) => (cmd === 'argocd_list_apps' ? [ROW] : cmd === 'argocd_app' ? (++reads === 1 ? mapped : again.promise) : undefined)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await flush(); await flush()
    fireEvent.click(screen.getByTestId('argo-map-refresh')); await flush()
    await wait(2_000)
    expect(said()).toEqual([o('argo.slow_read', { s: 2 })])
    expect(screen.getByTestId('argo-map').contains(screen.getByTestId('argo-slow-read'))).toBe(true)
    await act(async () => { again.give(mapped) }); await flush()
    expect(said()).toEqual([])
  })

  it('the diff: above its skeleton', async () => {
    const diff = later<unknown[]>()
    tauri.answer = (cmd) => (cmd === 'argocd_list_apps' ? [ROW] : cmd === 'argocd_app' ? DETAIL : cmd === 'argocd_diff' ? diff.promise : undefined)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await flush(); await flush()
    fireEvent.click(screen.getByRole('tab', { name: o('argo.tab_diff') })); await flush()
    await wait(1_000)
    expect(said()).toEqual([])
    await wait(1_000)
    expect(said()).toEqual([o('argo.slow_read', { s: 2 })])
    const line = screen.getByTestId('argo-slow-read')
    expect(screen.getByTestId('argo-tab-body').contains(line)).toBe(true)
    expect(line.nextElementSibling?.getAttribute('data-testid')).toBe('ops-skeleton')
    await act(async () => { diff.give([]) }); await flush()
    expect(said()).toEqual([])
    expect(screen.getByTestId('argo-no-diff')).toBeTruthy()
  })

  it('a pod\'s log: above the log box while no line is in', async () => {
    const lines = later<unknown[]>()
    tauri.answer = (cmd) => (cmd === 'argocd_logs' ? lines.promise : undefined)
    render(<ArgoPodLogs place={PLACE} app="auth" pod={{ name: 'auth-1', namespace: 'apps', health: 'Healthy' }} />)
    await flush()
    await wait(2_000)
    expect(said()).toEqual([o('argo.slow_read', { s: 2 })])
    expect(screen.getByTestId('argo-slow-read').nextElementSibling?.getAttribute('data-testid')).toBe('argo-logs-lines')
    await act(async () => { lines.give([{ content: 'started', time: '' }]) }); await flush()
    expect(said()).toEqual([])
  })

  it('the details popup: at the top of the tab whose read is long, nothing on a tab whose reads are in', async () => {
    const events = later<unknown[]>()
    const workload = later<unknown>()
    tauri.answer = (cmd) => (cmd === 'argocd_events' ? events.promise : cmd === 'argocd_workload' ? workload.promise : cmd === 'argocd_manifest' ? { kind: 'Deployment' } : undefined)
    const deployment: ArgoTreeNode = { uid: 'd1', group: 'apps', kind: 'Deployment', namespace: 'apps', name: 'auth', health: 'Healthy', message: '', reason: null, parents: [], createdAt: null, revision: null, version: 'v1', images: [], nodeName: null, containers: null }
    render(<ArgoNodeDrawer place={PLACE} app="auth" node={deployment} owner={null} workload={null} pods={[]} trouble={false} onAct={() => undefined} onClose={() => undefined} />)
    await flush()
    await wait(2_000)
    // 概要: its manifest is in, but the workload's state is not; the line once (the workload line does not say it again).
    const body = (): HTMLElement => screen.getByTestId('argo-node-tab-body')
    expect(said()).toEqual([o('argo.slow_read', { s: 2 })])
    expect(body().contains(screen.getByTestId('argo-slow-read'))).toBe(true)
    await act(async () => { workload.give({ state: 'running', ready: 1, desired: 1, zh: '在跑', en: 'running' }) }); await flush()
    expect(said()).toEqual([])
    // 事件: its read is still going.
    fireEvent.click(screen.getByTestId('argo-node-tab-events')); await flush()
    await wait(1_000)
    expect(said()).toEqual([o('argo.slow_read', { s: 3 })])
    expect(within(body()).getByTestId('argo-slow-read')).toBeTruthy()
    await act(async () => { events.give([]) }); await flush()
    expect(said()).toEqual([])
  })
})

// RECHECK-2 n2 and n3: how often the line changes, and what a screen reader hears.
describe('the line itself', () => {
  function Host(props: { read: Promise<unknown>; renders: { n: number } }): ReactElement {
    const [seconds, track] = useSlowRead()
    props.renders.n += 1
    useEffect(() => { void track(props.read) }, [props.read, track])
    return <SlowRead seconds={seconds} />
  }

  it('re-renders its page once a second at most while a read is going (not 4 times)', async () => {
    const renders = { n: 0 }
    render(<Host read={new Promise(() => undefined)} renders={renders} />)
    await flush()
    const before = renders.n
    // In 250 ms steps: one big step would batch every tick into one render.
    for (let i = 0; i < 16; i++) await wait(250)
    expect(renders.n - before).toBeLessThanOrEqual(4 * 2)
    expect(said()).toEqual([o('argo.slow_read', { s: 4 })])
  })

  it('is a live region as it shows, then quiet while only its seconds change', async () => {
    render(<Host read={new Promise(() => undefined)} renders={{ n: 0 }} />)
    await flush()
    await wait(2_000)
    const line = screen.getByTestId('argo-slow-read')
    expect(line.getAttribute('role')).toBe('status')
    expect(line.getAttribute('aria-live')).toBe('polite')
    await wait(1_000)
    expect(line.textContent).toBe(o('argo.slow_read', { s: 3 }))
    expect(screen.getByTestId('argo-slow-read').getAttribute('aria-live')).toBe('off')
  })
})
