// CP UAT 2026-11-29 (read-only test): what the Argo CD page offers first, and a diff that cannot explain OutOfSync.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ answer: (_cmd: string, _args?: Record<string, unknown>): unknown => undefined }))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string, args?: { args?: Record<string, unknown> }) => (await tauri.answer(cmd, args?.args)) ?? storageAtStart(cmd)) }))

import { ArgoPane } from './ArgoPane'
import { ArgoPodLogs } from './ArgoPodLogs'
import type { ArgoApp, ArgoAppDetail, ArgoDiff } from './opsApi'
import { resetOpsCache } from './opsCache'

const PLACE = { site: 'CP', env: 'UAT' }
const row: ArgoApp = { name: 'route', project: 'default', namespace: 'fpms', health: 'Missing', sync: 'OutOfSync', operation: null, revision: 'abc1234', autoSync: false,
  verdict: { level: 'problem', zh: '有 69 个资源还没创建（Missing）', en: '69 resources do not exist yet (Missing)' } }
const missing: ArgoAppDetail = { ...row, repo: '', path: '', targetRevision: 'main', operationMessage: null, operationFinishedAt: null, conditions: [],
  resources: Array.from({ length: 69 }, (_, i) => ({ group: '', kind: 'Deployment', namespace: 'fpms', name: `d${i}`, health: 'Missing', message: '', sync: 'OutOfSync' })),
  pods: [], tree: [], history: [], nextStep: { kind: 'missing_resources', count: 69, zh: '查看 69 个缺失资源', en: 'See the 69 missing resources' } }
const same = '{\n  "data": {\n    "A": "********"\n  }\n}'
const unexplained: ArgoDiff = { group: '', kind: 'Secret', namespace: 'fpms-nt-admin', name: 'config-admin-ss', live: same, target: same,
  unexplained: { zh: '当前返回的内容无法解释不同步', en: 'What Argo CD returned does not explain why this is out of sync' },
  compare: { ignoreDifferences: [{ kind: 'Secret', jsonPointers: ['/data'] }], compareOptions: 'ServerSideDiff=true', serverSideDiff: true, syncOptions: [], message: 'synced by vault', modified: true },
  rawLive: '{\n  "metadata": {\n    "labels": {\n      "x": "y"\n    }\n  }\n}', rawTarget: same }

beforeEach(() => {
  resetOpsCache()
  localStorage.clear()
  tauri.answer = (cmd) => (cmd === 'argocd_list_apps' ? [row] : cmd === 'argocd_app' ? missing : cmd === 'argocd_diff' ? [unexplained] : cmd === 'argocd_logs' ? [] : undefined)
})

describe('Argo CD after the CP UAT read-only test', () => {
  it('an app whose resources were never created says so on its map and opens the resources; no sentence, no logs offer', async () => {
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const empty = await screen.findByTestId('argo-map-empty')
    expect(empty.textContent).toContain('69')
    expect(screen.queryByTestId('argo-verdict')).toBeNull()
    expect(screen.queryByTestId('argo-next-step')).toBeNull()
    expect(screen.queryByText('See the logs')).toBeNull()
    // The Diff tab counts what Git wants and does not run.
    expect(screen.getByTestId('argo-diff-count').textContent).toBe('69')
    fireEvent.click(within(empty).getByTestId('argo-map-see-missing'))
    expect(within(await screen.findByTestId('argo-resources')).getAllByTestId('argo-resource-missing')).toHaveLength(69)
  })

  it('a diff whose two sides are the same says it cannot explain the OutOfSync, with the compare settings and the raw states', async () => {
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Diff' }))
    const note = await screen.findByTestId('argo-diff-unexplained')
    expect(note.textContent).toContain('What Argo CD returned does not explain why this is out of sync')
    expect(note.textContent).toContain('ServerSideDiff=true')
    expect(note.textContent).toContain('/data')
    expect(note.textContent).toContain('synced by vault')
    fireEvent.click(within(note).getByTestId('argo-diff-raw'))
    expect((await screen.findAllByText(/"x"/)).length).toBeGreaterThan(0)
  })

  it('a log past the size cap shows its newest lines, says how many older ones were left out, and reads them on request', async () => {
    const asked: Array<Record<string, unknown> | undefined> = []
    tauri.answer = (cmd, args) => {
      if (cmd !== 'argocd_logs') return undefined
      asked.push(args)
      return args?.before === '16:09#1'
        ? { lines: [{ content: 'older line', time: '16:08' }], olderCursor: null, olderOmitted: 0 }
        : { lines: [{ content: 'newest line', time: '16:36' }], olderCursor: '16:09#1', olderOmitted: 1500 }
    }
    render(<ArgoPodLogs place={PLACE} app="cms-fpms" pod={{ name: 'auth-1', namespace: 'cms', health: 'Degraded' }} />)
    expect((await screen.findAllByTestId('argo-log-line')).map((l) => l.textContent)).toEqual([expect.stringContaining('newest line')])
    const older = screen.getByTestId('argo-logs-older')
    expect(older.textContent).toContain('1500')
    fireEvent.click(within(older).getByRole('button'))
    await waitFor(() => expect(screen.getAllByTestId('argo-log-line').map((l) => l.textContent)).toEqual([expect.stringContaining('older line'), expect.stringContaining('newest line')]))
    expect(asked.at(-1)?.before).toBe('16:09#1')
    expect(screen.queryByTestId('argo-logs-older')).toBeNull()
  })
})
