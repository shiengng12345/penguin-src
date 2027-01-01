// The page says what the AI says: each card's tag and sentence, and the page's line, come from the same Rust
// `grafana_dashboard_read` the AI reads (CP UAT 2026-11-29: the page's Ready was the window's end only).
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetOpsCache } from '../opsCache'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))

import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { OPS_LOCAL_KEY } from '../opsLocal'
import { GrafanaPane } from './GrafanaPane'

const URL = 'https://grafana.example.invalid'
const argsOf = (cmd: string) => tauri.calls.filter((c) => c.cmd === cmd).map((c) => c.args.args as Record<string, unknown>)

const READY = { id: 43, type: 'stat', title: 'Status', datasource: { uid: 'p1' }, gridPos: { x: 0, y: 0 }, targets: [{ refId: 'A', expr: 'ready' }],
  fieldConfig: { defaults: { mappings: [{ type: 'value', options: { 0: { text: 'Not Ready', color: 'red' }, 1: { text: 'Ready', color: 'green' } } }] } } }
const MEM = { id: 9, type: 'timeseries', title: 'Memory', datasource: { uid: 'p1' }, gridPos: { x: 12, y: 0 }, targets: [{ refId: 'A', expr: 'mem' }], fieldConfig: { defaults: { unit: 'bytes' } } }
const CPU = { id: 7, type: 'timeseries', title: 'CPU', datasource: { uid: 'p1' }, gridPos: { x: 0, y: 8 }, targets: [{ refId: 'A', expr: 'cpu' }], fieldConfig: { defaults: { unit: 'percent' } } }
const DASHBOARD = { uid: 'db1', title: 'Pod', templating: { list: [] }, panels: [READY, MEM, CPU] }
const frame = (values: number[]) => ({ schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'v', type: 'number' }] }, data: { values: [values.map((_, i) => 1_700_000_000_000 + i * 60_000), values] } })

const RUST_READY = { id: 43, title: 'Status', state: 'ok', kind: 'state', verdict: 'state_recovered', error: null, unsupported: null,
  sentence: 'Status：窗口末就绪（Ready，值 1，11-29 19:30:00 MYT）；窗口内 30 个点，状态变化 2 次，最低值 0，其中 3 个点异常，最后恢复 11-29 19:10:00 MYT。' }
const RUST_MEM = { id: 9, title: 'Memory', state: 'ok', verdict: 'steady', unit: 'bytes', limit: null, typical: 158_000_000, peak: 160_000_000, peakAt: '2026-11-29T10:00:00Z', latest: null, current: '无数据', stale: true, error: null, unsupported: null,
  sentence: 'Memory: steady around 151 MB (peak 153 MB at 18:00, now 151 MB). 最后采样 11-29 18:25:00 MYT，窗口末 11-29 19:30:00 MYT 前已无数据：当前值和当前变化为「无数据」（上面的典型值和峰值是窗口内的历史）。',
  notes: ['最后采样 11-29 18:25:00 MYT，窗口末 11-29 19:30:00 MYT 前已无数据：当前值和当前变化为「无数据」（上面的典型值和峰值是窗口内的历史）。'] }
// Not read by Rust (its query budget ran out): the card reads it as before.
const RUST_CPU = { id: 7, title: 'CPU', state: 'not_read', verdict: null, unsupported: 'query budget spent', error: null, sentence: 'CPU: not read' }
const READ = {
  dashboard: { uid: 'db1', title: 'Pod' }, panels: [RUST_READY, RUST_MEM, RUST_CPU],
  summary: { total: 3, steady: 1, watch: 1, nodata: 0, errors: 0, unsupported: 1, zh: null, en: null },
  memory: { zh: '内存：占硬上限 47.0%（P#82）；距容器硬上限仍有余量（申请量 request 不是上限，容量风险按硬上限 limit 判断）' },
  completeness: { complete: false, read: 2, total: 3, zh: '部分完成，已读 2/3，没读的面板：#7（查询预算用完，用 panel_ids 分批读）' },
}

function answer(read: () => unknown) {
  return (cmd: string): unknown => {
    switch (cmd) {
      case 'grafana_alerts': return []
      case 'grafana_search': return [{ uid: 'db1', title: 'Pod', folderTitle: 'K8s', tags: [], url: '/d/db1/pod' }]
      case 'grafana_datasources': return [{ uid: 'p1', name: 'prom', type: 'prometheus', isDefault: true }]
      case 'grafana_dashboard': return { dashboard: DASHBOARD, folderTitle: 'K8s', folderUid: 'f1' }
      // The end of the window alone says Ready (1): the page used to stop there.
      case 'grafana_query': return { results: { A: { status: 200, frames: [frame([1, 0, 0, 1, 1, 1])] } } }
      case 'grafana_dashboard_read': return read()
      default: return undefined
    }
  }
}

beforeEach(() => {
  resetOpsCache()
  tauri.calls = []
  deletePersistedValue(OPS_LOCAL_KEY)
  setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ grafana: { [URL]: { dashboard: 'db1' } } }))
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})
afterEach(cleanup)

describe('the page reads the panels the way the AI does', () => {
  it('asks Rust for the dashboard over the same window the cards show', async () => {
    tauri.answer = answer(() => READ)
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(argsOf('grafana_dashboard_read')).not.toHaveLength(0))
    const a = argsOf('grafana_dashboard_read')[0]!
    expect(a.uid).toBe('db1')
    expect(String(a.from)).toMatch(/^\d+$/)
    expect(String(a.to)).toMatch(/^\d+$/)
    const q = argsOf('grafana_query')[0]
    if (q) expect([q.from, q.to]).toEqual([a.from, a.to])
  })

  it('a Ready panel is judged over the whole window: recovered inside it, not just ready at its end', async () => {
    tauri.answer = answer(() => READ)
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(screen.getByTestId('grafana-panel-0').dataset.kind).toBe('state_recovered'))
    expect(screen.getByTestId('grafana-panel-0-tag').textContent).toBe('Recovered')
    expect(screen.getByTestId('grafana-panel-0-sentence').textContent).toBe(RUST_READY.sentence.slice('Status：'.length))
  })

  it('a stale panel says its words from Rust numbers and the AI\'s note: last sample, now 无数据', async () => {
    tauri.answer = answer(() => READ)
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(screen.getByTestId('grafana-panel-1-sentence').textContent).toContain('最后采样 11-29 18:25:00 MYT'))
    const text = screen.getByTestId('grafana-panel-1-sentence').textContent!
    expect(text).toMatch(/^Around 151MB the whole time, steady\./)
    expect(text).not.toContain('Memory:')
    expect(screen.getByTestId('grafana-panel-1').dataset.kind).toBe('steady')
  })

  it('a panel Rust did not read is read by the card as before', async () => {
    tauri.answer = answer(() => READ)
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(screen.getByTestId('grafana-panel-2').dataset.kind).not.toBe('loading'))
    expect(screen.getByTestId('grafana-panel-2-sentence').textContent).not.toContain('not read')
  })

  it('Rust\'s page lines (summary, memory, partial read) stay the AI\'s: the page shows none of them', async () => {
    tauri.answer = answer(() => READ)
    render(<GrafanaPane grafanaUrl={URL} />)
    // Rust's read has landed (the Ready card takes its verdict), and the page's word still counts it.
    await waitFor(() => expect(screen.getByTestId('grafana-panel-0').dataset.kind).toBe('state_recovered'))
    await waitFor(() => expect(screen.getByTestId('grafana-verdict').dataset.tone).toBe('warn'))
    expect(screen.queryByTestId('grafana-verdict-notes')).toBeNull()
    expect(document.body.textContent).not.toContain('部分完成，已读 2/3')
    expect(document.body.textContent).not.toContain('占硬上限 47.0%')
  })

  it('without the Rust read (it failed), the cards still read their panels', async () => {
    tauri.answer = answer(() => { throw { code: 'grafana_down', message_zh: 'x', message_en: 'x', retryable: true } })
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(screen.getByTestId('grafana-panel-0').dataset.kind).toBe('state_ok'))
    expect(screen.queryByTestId('grafana-verdict-notes')).toBeNull()
  })
})

describe('review: what stays the card\'s own', () => {
  it('a table Rust read (ok, nodata) stays a table, and a panel with no id takes no one\'s verdict', async () => {
    const table = { id: 11, type: 'table', title: 'Top pods', datasource: { uid: 'p1' }, gridPos: { x: 0, y: 16 }, targets: [{ refId: 'A', expr: 'top' }] }
    const noId = { type: 'timeseries', title: 'No id', datasource: { uid: 'p1' }, gridPos: { x: 12, y: 16 }, targets: [{ refId: 'A', expr: 'noid' }] }
    const board = { ...DASHBOARD, panels: [table, noId] }
    const base = answer(() => ({ ...READ, panels: [{ id: 11, title: 'Top pods', state: 'ok', verdict: 'nodata', sentence: 'Top pods: a table of 2 rows (first 2 shown).' }, { id: null, title: 'x', state: 'ok', verdict: 'over', sentence: 'x：坏了' }] }))
    tauri.answer = (cmd) => {
      if (cmd === 'grafana_dashboard') return { dashboard: board, folderTitle: 'K8s', folderUid: 'f1' }
      if (cmd === 'grafana_query') return { results: { A: { status: 200, frames: [{ schema: { fields: [{ name: 'pod', type: 'string' }, { name: 'n', type: 'number' }] }, data: { values: [['a', 'b'], [1, 2]] } }] } } }
      return base(cmd)
    }
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(argsOf('grafana_dashboard_read')).not.toHaveLength(0))
    await waitFor(() => expect(screen.getByTestId('grafana-panel-0').dataset.kind).toBe('table'))
    await waitFor(() => expect(screen.getByTestId('grafana-panel-1').dataset.kind).not.toBe('loading'))
    expect(screen.getByTestId('grafana-panel-1').dataset.kind).not.toBe('over')
  })
})
