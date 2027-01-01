// P1 (Pod 「来源」), P2 (workload state line + graph tag) and P3 (Grafana coverage) on the page. Made-up data only
// (example-org, example.invalid); Tauri answered by the test.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ answer: (_cmd: string, _args?: unknown): unknown => undefined, calls: [] as Array<{ cmd: string; args: unknown }> }))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string, args?: unknown) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }) }))
const left = vi.hoisted(() => ({ hrefs: [] as string[] }))
vi.mock('../components/page', async (original) => ({ ...(await original<typeof import('../components/page')>()), askToLeave: (href: string) => { left.hrefs.push(href); return 'outside' } }))

import { setLanguage } from '../lib/i18n'
import { ArgoNodeDrawer } from './ArgoNodeDrawer'
import { CoverageLine, lineOf, panelSources, uidsOf, worstOf, type CoverageView } from './grafana/GrafanaCoverage'
import type { PanelPlan } from './grafana/grafanaPlan'
import type { ImageOrigin } from './originApi'
import type { ArgoTreeNode } from './opsApi'
import { resetOpsCache } from './opsCache'

const PLACE = { site: 'CP', env: 'QAT' }
const IMAGE = 'registry.example.invalid/qat/payment-gateway:release-refund__20261125-1855-58'
const node = (uid: string, kind: string, patch: Partial<ArgoTreeNode> = {}): ArgoTreeNode =>
  ({ uid, group: '', kind, namespace: 'apps', name: uid, health: 'Healthy', message: '', reason: null, parents: [], createdAt: null, revision: null, version: 'v1', images: [], nodeName: null, containers: null, ...patch })
const POD = node('p1', 'Pod', { name: 'payment-gateway-86659d564-jsrx5', images: [IMAGE] })
const drawer = (n: ArgoTreeNode) => render(<ArgoNodeDrawer place={PLACE} app="payment" node={n} owner={null} workload={null} pods={[]} trouble={false} onAct={() => undefined} onClose={() => undefined} />)

const base = { image: IMAGE, name: 'payment-gateway:release-refund__20261125-1855-58', branch: 'release-refund', builtAt: Date.UTC(2026, 10, 25, 10, 55, 58), zh: '', en: '' }
const MATCHED: ImageOrigin = {
  ...base, state: 'matched',
  build: { job: 'demo/QAT/demo-qat-update', number: 406, url: 'https://jenkins.example.invalid/job/demo/job/QAT/job/demo-qat-update/406/', result: 'SUCCESS', startedAt: Date.UTC(2026, 10, 25, 10, 55, 31), durationMs: 372_000 },
  code: { repo: 'example-org/payment-gateway', repoUrl: 'https://github.com/example-org/payment-gateway', commit: 'be2b4495b6cfde0daab7eece14ba0e03c1ec88df' },
  previous: { job: 'demo/QAT/demo-qat-update', number: 398, url: 'https://jenkins.example.invalid/job/demo/job/QAT/job/demo-qat-update/398/', commit: '7c1d2e0aaaabbbbccccddddeeeeffff000011112', startedAt: Date.UTC(2026, 10, 24, 8, 2) },
  links: { commit: 'https://github.com/example-org/payment-gateway/commit/be2b449', compare: 'https://github.com/example-org/payment-gateway/compare/7c1d2e0...be2b449', tree: 'https://github.com/example-org/payment-gateway/tree/be2b449' },
}

let origins: ImageOrigin[] = [MATCHED]
beforeEach(() => {
  setLanguage('zh', { remember: false })
  resetOpsCache()
  left.hrefs = []
  tauri.calls = []
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  origins = [MATCHED]
  tauri.answer = (cmd) => (cmd === 'argocd_manifest' ? {} : cmd === 'argocd_events' ? [] : cmd === 'argocd_pod' ? { name: 'p', namespace: 'apps', phase: 'Running', nodeName: null, startedAt: null, state: 'Running', stateMessage: null, readinessGatesFalse: [], readinessGatesMissing: [], containers: [] }
    : cmd === 'jenkins_image_origin' ? { origins, utcOffsetMinutes: 480 } : undefined)
})

describe('P1 · a Pod popup shows where its image came from', () => {
  it('matched: the build, branch, build time in MYT, commit, previous deploy, under the summary and above the manifest', async () => {
    drawer(POD)
    await waitFor(() => expect(screen.getByTestId('argo-node-origin').dataset.state).toBe('matched'))
    const block = screen.getByTestId('argo-node-origin')
    expect(tauri.calls.find((c) => c.cmd === 'jenkins_image_origin')?.args).toEqual({ args: { site: 'CP', env: 'QAT', images: [IMAGE] } })
    const text = block.textContent ?? ''
    for (const part of ['demo/QAT/demo-qat-update', '#406', 'release-refund', '2026-11-25 18:55:58 MYT', 'example-org/payment-gateway', 'be2b449', '#398', '7c1d2e0', '18:55:31', '6 分 12 秒']) expect(text).toContain(part)
    // Placed under 概要's rows, above 清单.
    const summary = screen.getByTestId('argo-node-summary')
    expect(summary.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const manifest = screen.getByRole('region', { name: '清单' })
    expect(block.compareDocumentPosition(manifest) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // The three GitHub pages go through the ask-before-leaving dialog, exactly as given.
    fireEvent.click(within(block).getByTestId('origin-commit'))
    fireEvent.click(within(block).getByTestId('origin-compare'))
    fireEvent.click(within(block).getByTestId('origin-tree'))
    fireEvent.click(within(block).getByTestId('origin-build-link'))
    expect(left.hrefs).toEqual([MATCHED.links!.commit, MATCHED.links!.compare, MATCHED.links!.tree, MATCHED.build!.url])
  })

  it('no build: a yellow note with the window, branch and time only, and no button at all (owner #2)', async () => {
    origins = [{ ...base, state: 'none', searched: { from: Date.UTC(2026, 10, 25, 10, 45, 58), to: Date.UTC(2026, 10, 25, 10, 56, 58) } }]
    drawer(POD)
    const note = await screen.findByTestId('origin-none')
    expect(note.textContent).toContain('找不到对应的构建')
    expect(note.textContent).toContain('18:45 – 18:56 MYT')
    const block = screen.getByTestId('argo-node-origin')
    expect(block.textContent).toContain('release-refund')
    expect(within(block).queryAllByRole('button')).toHaveLength(0)
  })

  it('not visible: says it is a Jenkins permission on that folder, not a Penguin error', async () => {
    origins = [{ ...base, state: 'denied', deniedFolder: 'demo/PROD' }]
    drawer(POD)
    const note = await screen.findByTestId('origin-denied')
    expect(note.textContent).toContain('「demo/PROD」')
    expect(note.textContent).toContain('不是 Penguin 出错')
  })

  it('one block per image of a Pod with two containers (owner #4)', async () => {
    const other = 'registry.example.invalid/qat/sidecar:main__20261125-1855-58'
    origins = [MATCHED, { image: other, name: 'sidecar:main__20261125-1855-58', state: 'none', branch: 'main', builtAt: base.builtAt, searched: { from: 0, to: 0 }, zh: '', en: '' }]
    drawer({ ...POD, images: [IMAGE, other] })
    await waitFor(() => expect(screen.getAllByTestId('argo-node-origin')).toHaveLength(2))
  })

  it('is not asked for anything but a Pod', async () => {
    drawer(node('svc', 'Service'))
    await screen.findByTestId('argo-node-summary')
    expect(screen.queryByTestId('argo-node-origin')).toBeNull()
    expect(tauri.calls.some((c) => c.cmd === 'jenkins_image_origin')).toBe(false)
  })
})

describe('P2 · a Rollout / Deployment says how it stands now', () => {
  it('a coloured line at the top of 概要, with the count and the AI sentence', async () => {
    tauri.answer = (cmd) => (cmd === 'argocd_workload' ? { kind: 'Rollout', state: 'paused', ready: 1, desired: 2, zh: '已暂停 1/2：发布停在第 3 步（新版本先接 25% 的请求），从 11-25 18:42 MYT 停到现在。', en: 'Paused' } : cmd === 'argocd_events' ? [] : cmd === 'argocd_manifest' ? {} : undefined)
    drawer(node('ro', 'Rollout', { name: 'payment-gateway', health: 'Suspended' }))
    const line = await screen.findByTestId('argo-workload-state')
    expect(line.dataset.state).toBe('paused')
    expect(line.textContent).toContain('已暂停')
    expect(line.textContent).toContain('1/2 个 Pod 正常')
    expect(line.textContent).toContain('18:42 MYT')
    const body = screen.getByTestId('argo-node-tab-body')
    expect(body.firstElementChild).toBe(line)
    expect(tauri.calls.find((c) => c.cmd === 'argocd_workload')?.args).toEqual({ args: { site: 'CP', env: 'QAT', app: 'payment', kind: 'Rollout', resource: 'payment-gateway', namespace: 'apps' } })
  })

  it('a degraded or progressing workload shows its state and count; the sentence only where nothing else on the sheet says it', async () => {
    let workload: unknown = null
    tauri.answer = (cmd) => (cmd === 'argocd_workload' ? workload : cmd === 'argocd_events' ? [] : cmd === 'argocd_manifest' ? {} : undefined)
    // Rust's lines (workload.rs state_of), shortened.
    // The line's text and its count, read before the sheet closes.
    const shown = async (state: object): Promise<[string, string | undefined]> => {
      workload = { kind: 'Deployment', ...state }
      const view = drawer(node('dep', 'Deployment', { name: 'ccms', health: 'Degraded' }))
      const line = await screen.findByTestId('argo-workload-state')
      const read: [string, string | undefined] = [line.textContent ?? '', within(line).queryByTestId('argo-workload-count')?.textContent ?? undefined]
      view.unmount()
      return read
    }
    const event = { reason: 'FailedCreate', message: 'pods "ccms-1" is forbidden', count: 5, last: '2026-11-25T10:42:00Z' }
    // The pill and the count stand; the 健康详情 row and the 事件 tab say the rest.
    for (const state of [
      { state: 'degraded', ready: 1, desired: 3, blocking: event, zh: '1/3 个 Pod 就绪：有 Pod 起不来或发布失败，看 Pod 的状态和事件。卡在 FailedCreate（共 5 次，最近一次 11-25 18:42 MYT）：pods "ccms-1" is forbidden。', en: '' },
      { state: 'progressing', ready: 1, desired: 3, blocking: event, zh: '1/3 个 Pod 就绪：正在发布，新的 Pod 还没全部就绪。卡在 FailedCreate（共 5 次，最近一次 11-25 18:42 MYT）：pods "ccms-1" is forbidden。', en: '' },
    ]) {
      const [text, count] = await shown(state)
      expect(count).toBe('1/3 个 Pod 正常')
      expect(text).not.toContain('卡在')
    }
    // Every Pod ready but the rollout not done: only this line says the Pods may be the old version.
    expect((await shown({ state: 'progressing', ready: 3, desired: 3, blocking: null, zh: '3/3 个 Pod 就绪：Pod 都在跑，但发布还没完成，跑的可能还是旧版本。', en: '' }))[0]).toContain('跑的可能还是旧版本')
    // A blocker read from a condition (no count): the 事件 tab does not list it.
    const quota = { reason: 'FailedCreate', message: 'exceeded quota', count: null, last: null }
    expect((await shown({ state: 'degraded', ready: 0, desired: 3, blocking: quota, zh: '0/3 个 Pod 就绪：有 Pod 起不来或发布失败，看 Pod 的状态和事件。卡在 FailedCreate：exceeded quota。', en: '' }))[0]).toContain('卡在 FailedCreate')
  })

  it('no line for kinds that are not workloads', async () => {
    drawer(node('svc', 'Service'))
    await screen.findByTestId('argo-node-summary')
    expect(tauri.calls.some((c) => c.cmd === 'argocd_workload')).toBe(false)
  })
})

describe('P3 · which kind of "no data" a Grafana page has', () => {
  type S = 'covered' | 'not_covered' | 'down' | 'unknown' | 'by_logstore'
  const src = (uid: string, state: S) => ({ uid, name: uid, type: 'prometheus', state, reason: state === 'down' ? 'connection refused' : null, zh: `${uid} zh ${state}`, en: `${uid} en` })
  const view = (states: Record<string, S>, sls: Record<string, S> = {}): CoverageView => ({ place: 'CP · PROD', byUid: Object.fromEntries(Object.entries(states).map(([u, st]) => [u, src(u, st)])),
    sls: Object.fromEntries(Object.entries(sls).map(([k, st]) => [k, src(k, st)])) })
  const plan = (...uids: string[]): PanelPlan => ({ kind: 'query', queries: uids.map((uid) => ({ datasource: { uid } })) })

  it('judges only the empty panels: down, then not covered, then unknown; covered splits into truly empty and has data', () => {
    const plans = [plan('a'), plan('b')]
    expect(lineOf(view({ a: 'covered', b: 'down' }), plans, { 0: 'nodata', 1: 'nodata' })?.state).toBe('down')
    expect(lineOf(view({ a: 'covered', b: 'not_covered' }), plans, { 0: 'nodata', 1: 'error' })?.state).toBe('not_covered')
    expect(lineOf(view({ a: 'unknown', b: 'covered' }), plans, { 0: 'nodata', 1: 'nodata' })?.state).toBe('unknown')
    expect(lineOf(view({ a: 'covered', b: 'covered' }), plans, { 0: 'nodata', 1: 'nodata' })?.state).toBe('empty')
    // A shared source without the place's labels whose panel HAS data does not make the page yellow (the AI's rule too).
    expect(lineOf(view({ a: 'not_covered', b: 'covered' }), plans, { 0: 'steady', 1: 'steady' })?.state).toBe('data')
    expect(lineOf(view({ a: 'not_covered', b: 'covered' }), plans, { 0: 'steady', 1: 'nodata' })?.state).toBe('data')
    // An empty panel whose source the check did not answer for: unknown, never "data".
    expect(lineOf(view({}), [plan('zzz')], { 0: 'nodata' })?.state).toBe('unknown')
    expect(lineOf(view({ a: 'covered' }), [plan('a')], {}), 'nothing read yet: no line').toBeNull()
    expect(lineOf(view({ a: 'covered', b: 'covered' }), plans, { 0: 'nodata', 1: 'unsupported' })?.state, 'a panel Penguin cannot draw is not data').toBe('empty')
    expect(lineOf(view({ a: 'covered' }), [plan('a')], { 0: 'unsupported' }), 'nothing with numbers: no line').toBeNull()
    expect(worstOf([undefined])).toBeNull()
    expect(uidsOf({ kind: 'query', queries: [{ datasource: { uid: 'a' } }, { datasource: { uid: 'a' } }, { datasource: { uid: 'b' } }] })).toEqual(['a', 'b'])
  })

  it('an SLS panel is judged by the logstore its query reads', () => {
    const v = view({ sls: 'by_logstore' }, { 'sls||orders-prod': 'covered', 'sls|other-logs|orders-qat': 'not_covered' })
    const q = (logstore: string, project = ''): PanelPlan => ({ kind: 'query', queries: [{ datasource: { uid: 'sls' }, logstore, ...(project ? { project } : {}) }] })
    expect(panelSources(v, q('orders-prod')).map((one) => one.state)).toEqual(['covered'])
    expect(lineOf(v, [q('orders-prod'), q('orders-qat', 'other-logs')], { 0: 'nodata', 1: 'nodata' })?.state).toBe('not_covered')
  })

  it('the line names the place, the case and, when not covered, the way to the settings card', () => {
    const v = view({ a: 'not_covered' })
    render(<CoverageLine view={v} line={lineOf(v, [plan('a')], { 0: 'nodata' })!} rangeWord="3 小时" onRetry={() => undefined} />)
    const line = screen.getByTestId('grafana-coverage')
    expect(line.textContent).toContain('CP · PROD')
    expect(line.textContent).toContain('这个数据源不管 CP · PROD')
    expect(screen.getByTestId('grafana-coverage-labels').getAttribute('href')).toContain('CP')
  })

  it('down has 重试', () => {
    const v = view({ a: 'down' })
    const retry = vi.fn()
    render(<CoverageLine view={v} line={lineOf(v, [plan('a')], { 0: 'error' })!} rangeWord="3 小时" onRetry={retry} />)
    fireEvent.click(screen.getByTestId('grafana-coverage-retry'))
    expect(retry).toHaveBeenCalled()
  })
})
