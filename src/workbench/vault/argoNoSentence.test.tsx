// Owner 2026-12-07 (「不需要这种字」, picked A 「整块去掉」, mock approved): the Argo CD app page draws no verdict box.
// Each job it did lives in one place: the bar's two pills, 上次同步 (with a failed sync's reason), the Diff tab's count,
// the map's first line and the resource rows. The AI keeps the whole verdict (argocd_app); the page never draws it.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ answer: (_cmd: string): unknown => undefined }))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => (await tauri.answer(cmd)) ?? storageAtStart(cmd)) }))

import { setLanguage } from '../lib/i18n'
import { en as EN } from '../lib/i18n/en'
import { ArgoPane } from './ArgoPane'
import type { ArgoApp, ArgoAppDetail, ArgoResource, ArgoTreeNode } from './opsApi'
import { resetOpsCache } from './opsCache'

const PLACE = { site: 'CP', env: 'QAT' }
// Rust's sentence, in both languages: the AI reads it (argocd_app), the page must never draw it.
const MARK = { zh: '这句只给 AI 看', en: 'A sentence only for the AI' }
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const before = (ms: number): string => new Date(Date.now() - ms).toISOString()
const TABS = ['Overview', 'Map', 'Resources', 'Diff', 'History', 'Logs']

const node = (uid: string, kind: string, patch: Partial<ArgoTreeNode> = {}): ArgoTreeNode =>
  ({ uid, group: '', kind, namespace: 'fpms', name: uid, health: 'Healthy', message: '', reason: null, parents: [], createdAt: null, revision: null, version: 'v1', images: [], nodeName: null, containers: null, ...patch })
const resource = (kind: string, name: string, patch: Partial<ArgoResource> = {}): ArgoResource =>
  ({ group: kind === 'Deployment' ? 'apps' : '', kind, namespace: 'fpms', name, health: 'Healthy', message: '', sync: 'Synced', ...patch })
/** A Deployment and its versions (ReplicaSets, newest first), each holding pods that stand as given. */
const workload = (name: string, versions: Array<Array<'Healthy' | 'Progressing' | 'Degraded'>>, health = 'Healthy'): ArgoTreeNode[] => [
  node(name, 'Deployment', { group: 'apps', health }),
  ...versions.flatMap((pods, i) => {
    const rs = `${name}-rs${versions.length - i}`
    return [node(rs, 'ReplicaSet', { group: 'apps', parents: [name], revision: String(versions.length - i) }), ...pods.map((pod, j) => node(`${rs}-${j}`, 'Pod', { parents: [rs], health: pod }))]
  }),
]
const appOf = (patch: Partial<ArgoAppDetail> = {}): ArgoAppDetail => ({
  name: 'fpms-nt', project: 'default', namespace: 'fpms', health: 'Healthy', sync: 'Synced', operation: null, revision: 'abc1234', autoSync: false, verdict: { level: 'ok', ...MARK },
  repo: 'git@example.invalid:fpms/deploy.git', path: 'qat/fpms-nt', targetRevision: 'main', operationMessage: null, operationFinishedAt: null, conditions: [],
  resources: [resource('Deployment', 'ccms')], pods: [{ name: 'ccms-rs1-0', namespace: 'fpms', health: 'Healthy' }], tree: workload('ccms', [['Healthy']]),
  history: [{ id: 5, revision: 'abc1234', deployedAt: before(3 * HOUR + MINUTE), repo: '', path: 'qat' }],
  ...patch,
})
const rowOf = (app: ArgoAppDetail): ArgoApp =>
  ({ name: app.name, project: app.project, namespace: app.namespace, health: app.health, sync: app.sync, operation: app.operation, revision: app.revision, autoSync: app.autoSync, verdict: app.verdict })
const busy = { level: 'busy' as const, ...MARK }
const problem = { level: 'problem' as const, ...MARK }
/** What Rust names as blocking a rollout: the workload's newest warning event. */
const stuck = (name: string): NonNullable<ArgoAppDetail['blocking']>[number] =>
  ({ kind: 'Deployment', name, namespace: 'fpms', reason: 'FailedCreate', message: `pods "${name}-rs2-1" is forbidden: exceeded quota`, count: 5, last: before(MINUTE) })

/** Shows the page afresh on `app` (the list holds `list`, the first one opened), and waits for its bar. */
async function show(app: ArgoAppDetail, list: ArgoApp[] = [rowOf(app)]): Promise<HTMLElement> {
  cleanup()
  resetOpsCache()
  tauri.answer = (cmd) => (cmd === 'argocd_list_apps' ? list : cmd === 'argocd_app' ? app : cmd === 'argocd_diff' || cmd === 'argocd_logs' ? []
    : cmd === 'argocd_events' ? [{ kind: 'Warning', reason: 'FailedCreate', message: 'exceeded quota', count: 5, first: null, last: null }] : cmd === 'argocd_manifest' ? {} : undefined)
  render(<ArgoPane place={PLACE} argoUrl={null} />)
  return screen.findByTestId('argo-app-bar', {}, { timeout: 5000 })
}
const tab = (name: string): HTMLElement => within(screen.getByTestId('argo-tabs')).getByRole('tab', { name })

beforeEach(() => { resetOpsCache(); localStorage.clear() })
afterEach(() => setLanguage('en', { remember: false }))

describe('Argo CD app page without the verdict box (owner 2026-12-07)', () => {
  it('no box, no next step and no sentence on any tab, in any state', async () => {
    const states: Record<string, ArgoAppDetail> = {
      ok: appOf(),
      rolling: appOf({ health: 'Progressing', verdict: busy, resources: [resource('Deployment', 'ccms', { health: 'Progressing', message: 'Waiting for rollout to finish: 1 of 2 updated replicas are available...' })],
        tree: workload('ccms', [['Progressing'], ['Healthy']], 'Progressing') }),
      out_of_sync: appOf({ sync: 'OutOfSync', verdict: busy, resources: [resource('Deployment', 'ccms', { sync: 'OutOfSync' }), resource('ConfigMap', 'settings', { sync: 'OutOfSync' })] }),
      degraded: appOf({ health: 'Degraded', verdict: problem, resources: [resource('Deployment', 'ccms', { health: 'Degraded', message: 'Back-off pulling image "registry.example.invalid/ccms:2"' })],
        pods: [{ name: 'ccms-rs1-0', namespace: 'fpms', health: 'Healthy' }, { name: 'ccms-rs1-1', namespace: 'fpms', health: 'Degraded' }], tree: workload('ccms', [['Healthy', 'Degraded']], 'Degraded'),
        nextStep: { kind: 'logs', count: 1, zh: '查看日志', en: 'See the logs' } }),
      all_missing: appOf({ health: 'Missing', sync: 'OutOfSync', verdict: problem, pods: [], tree: [], history: [],
        resources: ['ccms', 'gateway', 'notify'].map((name) => resource('Deployment', name, { health: 'Missing', sync: 'OutOfSync' })),
        nextStep: { kind: 'missing_resources', count: 3, zh: '查看 3 个缺失资源', en: 'See the 3 missing resources' } }),
      running: appOf({ operation: 'Running', verdict: busy }),
      failed: appOf({ sync: 'OutOfSync', operation: 'Failed', operationMessage: 'one or more objects failed to apply', operationFinishedAt: before(2 * MINUTE), verdict: problem,
        resources: [resource('Deployment', 'ccms', { sync: 'OutOfSync' })] }),
      succeeded: appOf({ operation: 'Succeeded', operationFinishedAt: before(MINUTE) }),
    }
    for (const [state, app] of Object.entries(states)) {
      await show(app)
      for (const name of TABS) {
        fireEvent.click(tab(name))
        const page = screen.getByTestId('argo-app')
        expect(screen.queryByTestId('argo-verdict'), `${state} · ${name}`).toBeNull()
        expect(screen.queryByTestId('argo-next-step'), `${state} · ${name}`).toBeNull()
        expect(page.textContent, `${state} · ${name}`).not.toContain(MARK.en)
        expect(page.textContent, `${state} · ${name}`).not.toContain(MARK.zh)
        expect(page.textContent, `${state} · ${name}`).not.toMatch(/See the logs|missing resources/)
      }
    }
  }, 60_000)

  it('上次同步 says the last operation in words first, then when', async () => {
    const cell = async (app: ArgoAppDetail): Promise<HTMLElement> => { await show(app); return screen.getByTestId('argo-last-sync') }
    const threeHours = EN['ops.time.hours'].replace('{n}', '3')
    let at = await cell(appOf({ operation: 'Succeeded', operationFinishedAt: before(3 * HOUR + MINUTE) }))
    // The word (it rolls when it changes), then the time in grey (it never rolls).
    expect(at.firstElementChild!.textContent).toBe('Succeeded')
    expect(at.lastElementChild!.textContent).toBe(threeHours)
    expect(at.lastElementChild!.className).toContain('text-muted-foreground')
    expect(at.className).not.toContain('text-destructive')
    expect(screen.queryByTestId('argo-last-sync-why')).toBeNull()
    // Running or being stopped: no time (Argo CD has none yet; the last deploy's would pass for it).
    expect((await cell(appOf({ operation: 'Running' }))).textContent).toBe('Syncing')
    expect((await cell(appOf({ operation: 'Terminating' }))).textContent).toBe(EN['ops.argo.op_stopping'])
    // No operation known: the last deploy's time alone, or — with none.
    expect((await cell(appOf())).textContent).toBe(threeHours)
    expect((await cell(appOf({ history: [] }))).textContent).toBe('—')
    // Failed: red, and Argo CD's reason under it, 3 lines at most, all of it on hover.
    const why = `ComparisonError: ${'kustomize build failed: accumulating resources: '.repeat(12)}`
    at = await cell(appOf({ sync: 'OutOfSync', operation: 'Failed', operationMessage: why, operationFinishedAt: before(2 * MINUTE), verdict: problem }))
    expect(at.className).toContain('text-destructive')
    expect(at.textContent).toBe(`Failed ${EN['ops.time.minutes'].replace('{n}', '2')}`)
    const reason = screen.getByTestId('argo-last-sync-why')
    expect(reason.textContent).toBe(why)
    expect(reason.title).toBe(why)
    expect(reason.className).toContain('line-clamp-3')
    // The same in Chinese.
    setLanguage('zh', { remember: false })
    expect((await cell(appOf({ operation: 'Failed', operationMessage: why, verdict: problem }))).firstElementChild!.textContent).toBe('失败')
    expect((await cell(appOf({ operation: 'Succeeded' }))).firstElementChild!.textContent).toBe('成功')
    expect((await cell(appOf({ operation: 'Running', verdict: busy }))).textContent).toBe('正在同步')
  }, 30_000)

  it('Error is said as Failed, red, with its reason; its row says the last sync failed', async () => {
    const fine = appOf()
    const errored = appOf({ name: 'wallet', sync: 'OutOfSync', operation: 'Error', operationMessage: 'ComparisonError: rpc error', operationFinishedAt: before(2 * MINUTE), verdict: problem })
    await show(errored, [rowOf(errored), rowOf(fine)])
    const at = screen.getByTestId('argo-last-sync')
    expect(at.firstElementChild!.textContent).toBe('Failed')
    expect(at.className).toContain('text-destructive')
    expect(screen.getByTestId('argo-last-sync-why').textContent).toBe('ComparisonError: rpc error')
    expect(screen.getAllByTestId('argo-app-row').find((one) => within(one).queryByText('wallet') !== null)!.title).toBe('Last sync failed')
  })

  it('the Diff tab counts what differs from Git (Missing included), says what on hover, and keeps its name', async () => {
    await show(appOf({ sync: 'OutOfSync', verdict: busy, resources: [resource('Deployment', 'ccms', { sync: 'OutOfSync' }), resource('ConfigMap', 'settings', { sync: 'OutOfSync' }),
      resource('Deployment', 'gateway', { health: 'Missing', sync: 'OutOfSync' }), resource('Service', 'ccms-svc')] }))
    // Found by its name: the number is hidden from the accessible name, and said by the hover.
    const diff = tab('Diff')
    expect(within(diff).getByTestId('argo-diff-count').textContent).toBe('3')
    expect(within(diff).getByTestId('argo-diff-count').getAttribute('aria-hidden')).toBe('true')
    expect(diff.title).toBe('Out of sync with Git: 3')
    await show(appOf())
    expect(tab('Diff').hasAttribute('title')).toBe(false)
    expect(screen.queryByTestId('argo-diff-count')).toBeNull()
  })

  it('the map\'s first line: one rolling workload by name, several by count; one stuck rollout links to its own 事件, several are counted', async () => {
    const lead = (): HTMLElement => screen.getByTestId('argo-map-lead')
    const rolling = { health: 'Progressing', verdict: busy }
    await show(appOf({ ...rolling, tree: ['ccms', 'gateway', 'notify'].flatMap((name) => workload(name, [['Progressing'], ['Healthy']], 'Progressing')) }))
    expect(lead().textContent).toBe('3 workloads are rolling out a new version.')
    await show(appOf({ ...rolling, tree: workload('ccms', [['Progressing'], ['Healthy']], 'Progressing') }))
    expect(lead().textContent).toBe('ccms is rolling out a new version.')
    // One stuck: by name with a busy dot, then 「看原因」, which opens its own sheet on 事件 (where Rust's warning is).
    await show(appOf({ ...rolling, tree: workload('ccms', [['Progressing'], ['Healthy']], 'Progressing'), blocking: [stuck('ccms')] }))
    expect(within(lead()).getByText('ccms is stuck rolling out.')).toBeTruthy()
    expect(lead().querySelector('span[aria-hidden="true"]')!.className).toContain('bg-sky-500')
    const why = within(lead()).getByTestId('argo-map-stuck-why')
    expect(why.textContent).toBe('See why')
    fireEvent.click(why)
    const sheet = await screen.findByTestId('argo-node-drawer')
    expect(sheet.querySelector('h2')!.textContent).toBe('ccms')
    expect(within(sheet).getByTestId('argo-node-tab-events').getAttribute('aria-selected')).toBe('true')
    // Two stuck: counted, and no one card to open.
    await show(appOf({ ...rolling, tree: [...workload('ccms', [['Progressing'], ['Healthy']], 'Progressing'), ...workload('gateway', [['Progressing'], ['Healthy']], 'Progressing')],
      blocking: [stuck('ccms'), stuck('gateway')] }))
    expect(lead().textContent).toBe('2 workloads are stuck rolling out: open each card; its Events tab says why.')
    expect(screen.queryByTestId('argo-map-stuck-why')).toBeNull()
    // Stuck before any pod was made: stuck, not empty.
    await show(appOf({ ...rolling, pods: [], tree: workload('ccms', [[]], 'Progressing'), blocking: [stuck('ccms')] }))
    expect(within(lead()).getByText('ccms is stuck rolling out.')).toBeTruthy()
    expect(lead().textContent).not.toContain(EN['ops.argo.no_pods'])
    expect(within(lead()).getByTestId('argo-map-stuck-why')).toBeTruthy()
    expect(lead().querySelector('span[aria-hidden="true"]')!.className).toContain('bg-sky-500')
    // Pods that will not start come first: the line speaks of pods, with no link.
    await show(appOf({ ...rolling, tree: workload('ccms', [['Degraded'], ['Healthy']], 'Progressing'), blocking: [stuck('ccms')] }))
    expect(lead().textContent).toBe("1 of 2 pods won't start.")
    expect(screen.queryByTestId('argo-map-stuck-why')).toBeNull()
  }, 30_000)

  it('an empty map whose resources exist says Argo CD gave no tree, with no link; a stuck rollout is still named there, with its reason', async () => {
    await show(appOf({ tree: [], pods: [] }))
    expect(screen.getByTestId('argo-map-empty').textContent).toBe(EN['ops.argo.map.no_tree'])
    expect(screen.queryByTestId('argo-map-see-missing')).toBeNull()
    // The tree's read failed mid-rollout: there is no card to open, so the line names it and Rust's reason sits under it.
    const blocker = stuck('ccms')
    await show(appOf({ health: 'Progressing', verdict: busy, tree: [], pods: [], blocking: [blocker] }))
    const empty = screen.getByTestId('argo-map-empty')
    expect(empty.textContent).toBe(`${EN['ops.argo.map.no_tree']}ccms is stuck rolling out.${blocker.message}`)
    expect(within(empty).getByText(blocker.message).title).toBe(blocker.message)
    expect(screen.queryByTestId('argo-map-see-missing')).toBeNull()
    expect(screen.queryByTestId('argo-map-stuck-why')).toBeNull()
  })

  it('the list says only when it was read; a row\'s hover says how it stands in the page\'s words', async () => {
    const fine = appOf()
    const failed: ArgoApp = { ...rowOf(fine), name: 'wallet', sync: 'OutOfSync', operation: 'Failed', verdict: problem }
    const degraded: ArgoApp = { ...rowOf(fine), name: 'ccms', health: 'Degraded', verdict: problem }
    await show(fine, [failed, degraded, rowOf(fine)])
    const detail = within(screen.getByTestId('argo-list')).getByText('Refreshed just now')
    expect(detail.textContent).toBe('Refreshed just now')
    expect(detail.textContent).not.toMatch(/need attention|QAT/)
    const row = (name: string): HTMLElement => screen.getAllByTestId('argo-app-row').find((one) => within(one).queryByText(name) !== null)!
    expect(row('wallet').title).toBe('Last sync failed')
    expect(row('ccms').title).toBe('Has a problem')
    expect(row('fpms-nt').hasAttribute('title')).toBe(false)
  })

  it('a resource row shows its state in words and Kubernetes\' message under its name', async () => {
    const pulling = 'Back-off pulling image "registry.example.invalid/ccms:2.0.1"'
    await show(appOf({ health: 'Degraded', verdict: problem, resources: [resource('Deployment', 'ccms', { health: 'Degraded', message: pulling }),
      resource('Service', 'gateway', { message: 'Service is ready' }), resource('ConfigMap', 'settings', { health: '', sync: 'OutOfSync' })] }))
    fireEvent.click(tab('Resources'))
    const line = (name: string): HTMLElement => [...screen.getByTestId('argo-resources').querySelectorAll<HTMLElement>(':scope > li')].find((li) => li.textContent!.includes(name))!
    const pill = (li: HTMLElement): string => li.querySelector(':scope > [data-tone]')!.textContent!
    expect(pill(line('ccms'))).toBe('Has a problem')
    const why = within(line('ccms')).getByTestId('argo-resource-why')
    expect(why.textContent).toBe(pulling)
    expect(why.title).toBe(pulling)
    expect(line('ccms').children[2]!.textContent).toBe('Synced')
    expect(pill(line('gateway'))).toBe('Healthy')
    expect(within(line('gateway')).queryByTestId('argo-resource-why')).toBeNull()
    expect(pill(line('settings'))).toBe('—')
    expect(line('settings').children[2]!.textContent).toBe('Out of sync')
  })

  it('the overview lists a resource Argo CD cannot judge', async () => {
    await show(appOf({ resources: [resource('Deployment', 'ccms'), resource('CronJob', 'cleanup', { health: 'Unknown' })] }))
    fireEvent.click(tab('Overview'))
    const rows = screen.getByTestId('argo-resources').querySelectorAll<HTMLElement>(':scope > li')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.textContent).toContain('cleanup')
    expect(rows[0]!.querySelector(':scope > [data-tone]')!.textContent).toBe('Unknown')
  })
})
