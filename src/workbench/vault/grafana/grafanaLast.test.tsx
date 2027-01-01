// Last time's charts (F6, plan 2026-12-07 §3, mock A approved 12-07): back on a dashboard read under an hour ago in this
// Penguin session, the cards and the top line show that at once, marked 「x 分钟前」 from a minute old, and the new
// answers replace it; the same on a page shown again after a minute or more away. Nothing here is timed: fake clocks.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))

import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { en as EN } from '../../lib/i18n/en'
import { setCredential } from '../opsApi'
import { resetOpsCache } from '../opsCache'
import { OPS_LOCAL_KEY } from '../opsLocal'
import { PaneShown, PaneStale } from '../paneState'
import { GrafanaPane } from './GrafanaPane'
import { sizeOf } from './GrafanaPanel'

const URL = 'https://grafana.example.invalid'
const MIN = 60_000
const callsOf = (cmd: string): number => tauri.calls.filter((c) => c.cmd === cmd).length
const exprOf = (args: Record<string, unknown>): string => String((((args.args ?? {}) as Record<string, unknown>).queries as Array<Record<string, unknown>>)[0]!.expr)

// --- a dashboard of three cards, and another one to go to ------------------------------------------------
const card = (id: number, title: string, expr: string, x: number): Record<string, unknown> => ({ id, type: 'timeseries', title, datasource: { uid: 'p1' }, targets: [{ refId: 'A', expr }], gridPos: { x, y: Math.floor((id - 1) / 2) * 8 } })
const PAY = (qps = 'qps'): Record<string, unknown> => ({ uid: 'pay', title: 'Payments', templating: { list: [] }, panels: [card(1, 'Error Count', 'errors', 0), card(2, 'QPS', qps, 12), card(3, 'Latency', 'latency', 0)] })
const OTHER = { uid: 'other', title: 'Other', templating: { list: [] }, panels: [card(1, 'Other panel', 'other', 0)] }
const HITS = [{ uid: 'pay', title: 'Payments', folderTitle: 'App', tags: [], url: '/d/pay' }, { uid: 'other', title: 'Other', folderTitle: 'App', tags: [], url: '/d/other' }]
const frame = (values: number[]) => ({ schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'v', type: 'number' }] }, data: { values: [values.map((_, i) => 1_700_000_000_000 + i * 60_000), values] } })
const flat = Array.from({ length: 30 }, (_, i) => 20 + (i % 2))
const spiky = flat.map((v, i) => (i === 20 ? 48 : v))
const STEADY = { results: { A: { status: 200, frames: [frame(flat)] } } }
const SPIKY = { results: { A: { status: 200, frames: [frame(spiky)] } } }
/** The whole read's verdict for each card, worded whole (「标题：…」) so the card shows Rust's sentence as it is. */
const judged = (id: number, title: string, verdict: string, words: string) => ({ id, title, state: 'ok', verdict, error: null, unsupported: null, sentence: `${title}：${words}` })
const READ_OLD = { panels: [judged(1, 'Error Count', 'steady', 'old whole read'), judged(2, 'QPS', 'steady', 'old whole read'), judged(3, 'Latency', 'steady', 'old whole read')] }
const READ_NEW = { panels: [judged(1, 'Error Count', 'spike', 'new whole read'), judged(2, 'QPS', 'steady', 'new whole read'), judged(3, 'Latency', 'steady', 'new whole read')] }

/** Grafana as the page reads it. `query` / `read` answer each call (a promise holds it); `qps` renames QPS's query. */
interface World { query(expr: string): unknown; read(): unknown; qps: string }
function world(patch: Partial<World> = {}): World {
  const w: World = { query: () => STEADY, read: () => READ_OLD, qps: 'qps', ...patch }
  tauri.answer = (cmd, args) => {
    const a = (args.args ?? {}) as Record<string, unknown>
    switch (cmd) {
      case 'grafana_alerts': return []
      case 'grafana_search': return HITS
      case 'grafana_datasources': return [{ uid: 'p1', name: 'prom', type: 'prometheus', isDefault: true }]
      case 'grafana_dashboard': return { dashboard: a.uid === 'other' ? OTHER : PAY(w.qps), folderTitle: 'App', folderUid: 'f1' }
      case 'grafana_query': return w.query(exprOf(args))
      case 'grafana_dashboard_read': return w.read()
      default: return undefined
    }
  }
  return w
}
/** Answers held until released: `release(expr, answer)` lets every held query for `expr` go (or fail). */
function holding(): { query(expr: string): Promise<unknown>; release(expr: string, answer: unknown, fail?: boolean): Promise<void>; held(expr: string): number } {
  const out = new Map<string, Array<{ ok(v: unknown): void; no(e: unknown): void }>>()
  return {
    query: (expr) => new Promise((ok, no) => out.set(expr, [...(out.get(expr) ?? []), { ok, no }])),
    held: (expr) => out.get(expr)?.length ?? 0,
    release: async (expr, answer, fail = false) => { await act(async () => { for (const one of out.get(expr) ?? []) (fail ? one.no : one.ok)(answer); out.delete(expr) }) },
  }
}

const cards = (): HTMLElement[] => screen.getAllByTestId(/^grafana-panel-\d+$/)
const titles = (): string[] => cards().map((c) => c.getAttribute('aria-label') ?? '')
const kinds = (): Array<string | undefined> => cards().map((c) => c.dataset.kind)
const ages = (): Array<string | null> => cards().map((_, i) => screen.queryByTestId(`grafana-panel-${i}-age`)?.textContent ?? null)
const lineAge = (): string | null => screen.queryByTestId('grafana-verdict-age')?.textContent ?? null
const unread = (): string | null => screen.queryByTestId('grafana-verdict-unread')?.textContent ?? null
const sentence = (i: number): string => screen.getByTestId(`grafana-panel-${i}-sentence`).textContent ?? ''
const ago = (n: number): string => EN['ops.time.minutes'].replace('{n}', String(n))
const pick = async (title: string): Promise<void> => {
  fireEvent.click(screen.getByTestId('grafana-dashboard'))
  fireEvent.click(within(screen.getByTestId('grafana-dashboard-panel')).getAllByTestId('grafana-dashboard-option').find((o) => o.textContent === title)!)
  await waitFor(() => expect(titles()[0]).toBe(title === 'Other' ? 'Other panel' : 'Error Count'))
}
const wait = async (ms: number): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }

/** Payments opened, read whole, left for Other `away` ms; then `prepare` sets what the next reads answer, and back. */
async function backAfter(away: number, prepare: () => void, stale: (s: boolean) => void = () => undefined): Promise<void> {
  render(<PaneStale.Provider value={stale}><GrafanaPane grafanaUrl={URL} /></PaneStale.Provider>)
  await waitFor(() => expect(sentence(0)).toBe('old whole read'))
  await pick('Other')
  await wait(away)
  prepare()
  await pick('Payments')
}

beforeEach(() => {
  resetOpsCache()
  tauri.calls = []
  deletePersistedValue(OPS_LOCAL_KEY)
  setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ grafana: { [URL]: { dashboard: 'pay' } } }))
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => { vi.useRealTimers() })

describe('back on a dashboard read under an hour ago', () => {
  it('its charts and the top line are there at once, marked 3 minutes old, with no moving light; 更新中… until the whole read lands', async () => {
    const w = world()
    const hold = holding()
    const stale = vi.fn()
    await backAfter(3 * MIN, () => { w.query = hold.query; w.read = () => new Promise(() => undefined) }, stale)
    // Last time's charts and verdicts, all of them, before any new answer.
    await waitFor(() => expect(lineAge()).toBe(ago(3)))
    expect(cards().map((c) => [c.querySelector('[data-holds]')?.getAttribute('data-holds'), c.dataset.kept, c.dataset.working])).toEqual(Array(3).fill(['chart', 'true', undefined]))
    expect(kinds()).toEqual(['steady', 'steady', 'steady'])
    expect(sentence(0)).toBe('old whole read')
    expect(ages()).toEqual([ago(3), ago(3), ago(3)])
    expect(lineAge()).toBe(ago(3))
    expect(stale).toHaveBeenLastCalledWith(true)
    await waitFor(() => expect(hold.held('errors')).toBe(1))
  })

  it('Error Count\'s new chart changes its corner, its tag and the top line together; the line\'s mark goes with the new whole read', async () => {
    const w = world()
    const hold = holding()
    let finish: (read: unknown) => void = () => undefined
    const stale = vi.fn()
    await backAfter(3 * MIN, () => { w.query = hold.query; w.read = () => new Promise((ok) => { finish = ok }) }, stale)
    await waitFor(() => expect(hold.held('errors')).toBe(1))
    await wait(1_100)
    await hold.release('errors', SPIKY)
    // In one step: the card's own new answer wins over last time's verdict, its mark goes, the line counts it.
    expect(kinds()).toEqual(['spike', 'steady', 'steady'])
    expect(ages()).toEqual([null, ago(3), ago(3)])
    expect(lineAge()).toBe(EN['ops.grafana.old.rest_other'].replace('{count}', '2').replace('{ago}', ago(3)))
    // The line's tag took another shape (「其余 2 张是…」 for 「3 分钟前」): its words swap in, as the mock's.
    expect(screen.getByTestId('grafana-verdict-age').querySelector('.pg-swap-in')).not.toBeNull()
    expect(screen.getByTestId('grafana-verdict').dataset.tone).toBe('warn')
    // The new chart fades in over the old one; no light lit on the way.
    expect(screen.getByTestId('grafana-panel-0-body').className).toMatch(/pg-route-a/)
    expect(cards()[0]!.dataset.kept).toBeUndefined()
    // Every card new: nothing on the page is old any more, so the line's mark goes; 更新中… waits for the whole read.
    await hold.release('qps', STEADY)
    await hold.release('latency', STEADY)
    expect(lineAge()).toBeNull()
    expect(stale).toHaveBeenLastCalledWith(true)
    await act(async () => { finish(READ_NEW) })
    expect(lineAge()).toBeNull()
    expect(ages()).toEqual([null, null, null])
    expect(sentence(0)).toBe('new whole read')
    expect(stale).toHaveBeenLastCalledWith(false)
  })

  it('under a minute old nothing is marked, the charts still there at once', async () => {
    const w = world()
    const hold = holding()
    await backAfter(30_000, () => { w.query = hold.query; w.read = () => new Promise(() => undefined) })
    expect(cards().map((c) => [c.dataset.kept, c.dataset.working])).toEqual(Array(3).fill(['true', undefined]))
    expect(ages()).toEqual([null, null, null])
    expect(lineAge()).toBeNull()
  })

  it('the same question within 5 seconds is asked once: back at once, nothing is read again', async () => {
    world()
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(sentence(0)).toBe('old whole read'))
    await pick('Other')
    const from = tauri.calls.length
    await pick('Payments')
    await wait(100)
    expect(cards().every((c) => c.querySelector('[data-holds="chart"]'))).toBe(true)
    const after = tauri.calls.slice(from)
    expect(after.filter((c) => c.cmd === 'grafana_query' && ['errors', 'qps', 'latency'].includes(exprOf(c.args))).length).toBe(0)
    expect(after.filter((c) => c.cmd === 'grafana_dashboard_read' && ((c.args.args ?? {}) as Record<string, unknown>).uid === 'pay').length).toBe(0)
  })
})

describe('when a read fails', () => {
  it('a card whose new read fails says it cannot read and why; last time\'s chart is not kept', async () => {
    const w = world()
    const hold = holding()
    await backAfter(3 * MIN, () => { w.query = hold.query; w.read = () => new Promise(() => undefined) })
    await waitFor(() => expect(hold.held('errors')).toBe(1))
    await hold.release('errors', { code: 'GRAFANA_DOWN', message_zh: 'down', message_en: 'down', retryable: true }, true)
    expect(kinds()[0]).toBe('error')
    expect(screen.getByTestId('grafana-panel-0-body').dataset.holds).toBe('blocked')
    expect(ages()[0]).toBeNull()
  })

  it('the whole read failing: what is not new yet stays marked, 更新中… ends, and it is read again on the 2-minute beat', async () => {
    const w = world()
    const hold = holding()
    let fail: (e: unknown) => void = () => undefined
    const stale = vi.fn()
    await backAfter(3 * MIN, () => { w.query = hold.query; w.read = () => new Promise((_, no) => { fail = no }) }, stale)
    await waitFor(() => expect(hold.held('errors')).toBe(1))
    await hold.release('errors', STEADY)
    await hold.release('qps', STEADY)
    const reads = callsOf('grafana_dashboard_read')
    await act(async () => { fail(new Error('read failed')) })
    expect(lineAge()).toBe(EN['ops.grafana.old.rest_one'].replace('{count}', '1').replace('{ago}', ago(3)))
    expect(ages()).toEqual([null, null, ago(3)])
    expect(stale).toHaveBeenLastCalledWith(false)
    w.read = () => READ_NEW
    await wait(120_000)
    await waitFor(() => expect(callsOf('grafana_dashboard_read')).toBeGreaterThan(reads))
    await waitFor(() => expect(lineAge()).toBeNull())
  })

  it('a whole read that stops short (21.6 s): the line is the new one, says how many are not read, and carries no mark', async () => {
    const w = world({ query: (expr) => (expr === 'latency' ? Promise.reject(new Error('slow')) : STEADY) })
    const hold = holding()
    await backAfter(3 * MIN, () => { w.query = (expr) => (expr === 'latency' ? hold.query(expr) : STEADY); w.read = () => ({ panels: READ_NEW.panels.slice(0, 2) }) })
    await waitFor(() => expect(sentence(0)).toBe('new whole read'))
    await waitFor(() => expect(unread()).toBe(EN['ops.grafana.read.more_one'].replace('{count}', '1')))
    expect(lineAge()).toBeNull()
  })

  it('cards not read and cards from before: the count in words, then the blue tag for the ones from before', async () => {
    // Last time: the whole read stopped short of Latency, and Latency's own read failed: nothing of it is kept.
    const w = world({ query: (expr) => (expr === 'latency' ? Promise.reject(new Error('slow')) : STEADY), read: () => ({ panels: READ_OLD.panels.slice(0, 2) }) })
    const hold = holding()
    await backAfter(3 * MIN, () => { w.query = hold.query; w.read = () => new Promise(() => undefined) })
    await waitFor(() => expect(unread()).toBe(EN['ops.grafana.read.more_one'].replace('{count}', '1')))
    expect(lineAge()).toBe(EN['ops.grafana.old.some_other'].replace('{count}', '2').replace('{ago}', ago(3)))
    expect([...screen.getByTestId('grafana-verdict').querySelectorAll('[data-testid^="grafana-verdict-"]')].map((e) => e.getAttribute('data-testid'))).toEqual(['grafana-verdict-unread', 'grafana-verdict-age'])
  })

  it('a dashboard changed in Grafana: the changed card reads anew, empty with its light; the others show last time\'s', async () => {
    const w = world()
    const hold = holding()
    await backAfter(3 * MIN, () => { w.query = hold.query; w.read = () => new Promise(() => undefined); w.qps = 'qps_v2' })
    await waitFor(() => expect(hold.held('qps_v2')).toBe(1))
    expect(cards()[1]!.dataset.kept).toBeUndefined()
    expect(cards()[1]!.dataset.working).toBe('true')
    expect(kinds()[1]).toBe('loading')
    expect(ages()).toEqual([ago(3), null, ago(3)])
    await waitFor(() => expect(unread()).toBe(EN['ops.grafana.read.more_one'].replace('{count}', '1')))
    expect(lineAge()).toBe(EN['ops.grafana.old.some_other'].replace('{count}', '2').replace('{ago}', ago(3)))
  })
})

describe('a page shown again', () => {
  const page = (shown: boolean): ReactElement => <PaneShown.Provider value={shown}><GrafanaPane grafanaUrl={URL} /></PaneShown.Provider>

  it('after a minute or more away: marked, and the whole dashboard read again at once, not on the 2-minute beat', async () => {
    const w = world()
    const { rerender } = render(page(true))
    await waitFor(() => expect(sentence(0)).toBe('old whole read'))
    rerender(page(false))
    await wait(61_000)
    const hold = holding()
    w.query = hold.query
    w.read = () => new Promise(() => undefined)
    const reads = callsOf('grafana_dashboard_read')
    rerender(page(true))
    await waitFor(() => expect(callsOf('grafana_dashboard_read')).toBe(reads + 1))
    await waitFor(() => expect(lineAge()).toBe(ago(1)))
    expect(ages()).toEqual([ago(1), ago(1), ago(1)])
    expect(lineAge()).toBe(ago(1))
    await waitFor(() => expect(hold.held('errors')).toBe(1))
    await hold.release('errors', STEADY)
    expect(ages()).toEqual([null, ago(1), ago(1)])
  })

  it('after under a minute: nothing marked, and the whole dashboard is not read again early', async () => {
    world()
    const { rerender } = render(page(true))
    await waitFor(() => expect(sentence(0)).toBe('old whole read'))
    rerender(page(false))
    await wait(30_000)
    const reads = callsOf('grafana_dashboard_read')
    rerender(page(true))
    await wait(100)
    expect(callsOf('grafana_dashboard_read')).toBe(reads)
    expect([...ages(), lineAge()]).toEqual([null, null, null, null])
  })
})

describe('whose answers are kept', () => {
  it('a whole read that lands after a switch keeps its own board\'s questions: back later, its verdicts stand at once', async () => {
    const w = world()
    // Payments' whole read held (only the first: Other's must not take its place), released once Other is on screen.
    let release: ((read: unknown) => void) | null = null
    w.read = () => new Promise((ok) => { release ??= ok })
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(release).not.toBeNull())
    await waitFor(() => expect(cards().every((c) => c.querySelector('[data-holds="chart"]'))).toBe(true))
    await pick('Other')
    await act(async () => { release!(READ_OLD) })
    await wait(3 * MIN)
    const hold = holding()
    w.query = hold.query
    w.read = () => new Promise(() => undefined)
    await pick('Payments')
    await waitFor(() => expect(lineAge()).toBe(ago(3)))
    expect(sentence(0)).toBe('old whole read')
  })

  it('a Grafana credential saved again forgets what the last one read: nothing kept, every card asks anew', async () => {
    const w = world()
    const first = render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(sentence(0)).toBe('old whole read'))
    first.unmount()
    await wait(3 * MIN)
    await setCredential('grafana', null, null, 'another token', 'token', URL)
    const hold = holding()
    w.query = hold.query
    w.read = () => new Promise(() => undefined)
    const from = callsOf('grafana_query')
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(callsOf('grafana_query') - from).toBe(3))
    expect(cards().map((c) => c.dataset.kept)).toEqual([undefined, undefined, undefined])
    expect([...ages(), lineAge()]).toEqual([null, null, null, null])
    expect(sentence(0)).not.toBe('old whole read')
  })

  it('counts a table by the length of its words against the size cap', () => {
    const text = 'x'.repeat(1_000)
    const table = { columns: ['a'], rows: Array.from({ length: 1_000 }, () => [text]) }
    expect(sizeOf({ series: [], tables: [table], error: null })).toBeGreaterThanOrEqual(2_000_000)
  })
})

describe('a link and a pick ask the same question', () => {
  it('a link with no time opens on the range by name, and picking the dashboard after it asks nothing again', async () => {
    world()
    const link = render(<GrafanaPane grafanaUrl={URL} intent={{ dashboardUid: 'pay', vars: {}, since: Date.now() - 3 * 3_600_000, range: '3h' }} />)
    await waitFor(() => expect(sentence(0)).toBe('old whole read'))
    expect(screen.getByTestId('grafana-range-value').textContent).toBe(EN['ops.grafana.range.3h'])
    const [queries, reads] = [callsOf('grafana_query'), callsOf('grafana_dashboard_read')]
    link.unmount()
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(cards()).toHaveLength(3))
    expect(cards().every((c) => c.querySelector('[data-holds="chart"]'))).toBe(true)
    await wait(100)
    expect([callsOf('grafana_query'), callsOf('grafana_dashboard_read')]).toEqual([queries, reads])
  })
})
