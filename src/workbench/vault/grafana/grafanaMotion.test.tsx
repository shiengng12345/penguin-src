// Grafana in motion: what arrives is seen arriving, and the 30-second beat replays none of it.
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
import { expectPinnedIn, pinLook } from '@/test/pinned'
import type { CertInfo, GrafanaAlert, GrafanaHit, OpsError } from '../opsApi'
import { keep, resetOpsCache } from '../opsCache'
import { OPS_LOCAL_KEY } from '../opsLocal'
import { PaneShown } from '../paneState'
import { GrafanaCa } from './GrafanaCa'
import { Rolling } from './grafanaMotion'
import { GrafanaPane } from './GrafanaPane'

const URL = 'https://grafana.example.invalid'
const DAY = 86_400_000
const opsError = (code: string): OpsError => ({ code, message_zh: code, message_en: code, retryable: false })
const callsOf = (cmd: string): Array<Record<string, unknown>> => tauri.calls.filter((call) => call.cmd === cmd).map((call) => call.args)
const marked = (el: Element): boolean => /pg-rise-item|pg-item-new/.test(el.getAttribute('class') ?? '')
const order = (el: HTMLElement): string => el.style.getPropertyValue('--pg-i')
/** The very same elements, one by one (not equal-looking copies): nothing was taken down and put back. */
const same = (now: readonly Element[], before: readonly Element[]): void => { expect(now).toHaveLength(before.length); now.forEach((el, i) => expect(el).toBe(before[i])) }
/** Every entrance this area plays (a number's roll is the shared Tick's, so of the rolls only the chips' own are named). */
const ENTRANCES = '.pg-swap-in, .pg-swap-fade, .pg-route-a, .pg-route-b, .pg-rise-item, .pg-item-new, .pg-dot-flash, .pg-ly-open, .pg-message-in, .pg-sheet-in, .pg-scrim-in, [data-testid$="-value"].pg-tick'

/** A browser that wants motion (or not): the closing fades read it. jsdom has none, so closing is at once by default. */
function wantMotion(reduce: boolean): void {
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: (query: string) => ({ matches: reduce && query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} }) })
}

// --- Grafana as the charts read it ---------------------------------------------------------------------

const alert = (fingerprint: string, startsAt: number, patch: Partial<GrafanaAlert> = {}): GrafanaAlert => ({
  fingerprint, name: `Rule ${fingerprint}`, alertname: fingerprint, folder: 'DB', severity: 'critical', summary: `summary ${fingerprint}`, description: null, error: null,
  startsAt: new Date(startsAt).toISOString(), updatedAt: new Date().toISOString(), silenced: false, dashboardUid: null, panelId: null, ruleUid: `rule-${fingerprint}`, ...patch,
})
const panel = (id: number): Record<string, unknown> => ({ id, type: 'timeseries', title: `Panel ${id}`, datasource: { uid: 'p1' }, targets: [{ refId: 'A', expr: `m${id}` }], gridPos: { x: (id % 2) * 12, y: Math.floor(id / 2) * 8 } })
const board = (uid: string, panels: number): Record<string, unknown> => ({ uid, title: `Board ${uid}`, templating: { list: [] }, panels: Array.from({ length: panels }, (_, i) => panel(i + 1)) })
const HITS: GrafanaHit[] = [{ uid: 'big', title: 'Board big', folderTitle: 'DB', tags: [], url: '/d/big' }, { uid: 'small', title: 'Board small', folderTitle: 'Edge', tags: [], url: '/d/small' }]
const FRAME = { schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'v', type: 'number', labels: {} }] }, data: { values: [Array.from({ length: 30 }, (_, i) => 1_700_000_000_000 + i * 60_000), Array.from({ length: 30 }, (_, i) => 20 + (i % 2))] } }
const ANSWER = { results: { A: { status: 200, frames: [FRAME] } } }

interface Grafana { alerts(): GrafanaAlert[]; hits: GrafanaHit[]; dashboard(uid: string): unknown; query(): unknown }
function grafana(patch: Partial<Grafana> = {}): Grafana {
  const world: Grafana = { alerts: () => [], hits: HITS, dashboard: (uid) => ({ dashboard: board(uid, uid === 'big' ? 15 : 3), folderTitle: 'DB', folderUid: 'f1' }), query: () => ANSWER, ...patch }
  tauri.answer = (cmd, args) => {
    const a = (args.args ?? {}) as Record<string, unknown>
    switch (cmd) {
      case 'grafana_alerts': return world.alerts()
      case 'grafana_search': return world.hits
      case 'grafana_datasources': return [{ uid: 'p1', name: 'prom', type: 'prometheus', isDefault: true }]
      case 'grafana_dashboard': return world.dashboard(String(a.uid))
      case 'grafana_query': return world.query()
      default: return undefined
    }
  }
  return world
}
const remember = (dashboard: string): void => setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ grafana: { [URL]: { dashboard } } }))
const cards = (): HTMLElement[] => screen.getAllByTestId(/^grafana-panel-\d+$/)
/** One 30-second beat (fake timers): everything that was read is read again. */
const beat = async (): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(30_000) }) }

beforeEach(() => {
  resetOpsCache()
  tauri.calls = []
  tauri.answer = () => undefined
  deletePersistedValue(OPS_LOCAL_KEY)
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})
afterEach(() => {
  vi.useRealTimers()
  // jsdom has none: the tests that set one take it away again.
  delete (window as { matchMedia?: unknown }).matchMedia
})

describe('a sentence whose numbers roll', () => {
  it('rolls only the number that changed, and leaves a clock\'s words alone', () => {
    const { rerender, container } = render(<p><Rolling text="3 charts: 1 steady, 2 to watch" /></p>)
    expect(container.textContent).toBe('3 charts: 1 steady, 2 to watch')
    expect(container.querySelector('.pg-tick')).toBeNull()
    rerender(<p><Rolling text="4 charts: 1 steady, 3 to watch" /></p>)
    expect([...container.querySelectorAll('.pg-tick')].map((el) => el.textContent)).toEqual(['4', '3'])
    // "the oldest for 72 days": how long is a clock's, so it is never rolled.
    rerender(<p><Rolling text="2 old problems, the oldest for 72 days; fine" still="72 days" /></p>)
    rerender(<p><Rolling text="1 old problems, the oldest for 73 days; fine" still="73 days" /></p>)
    expect([...container.querySelectorAll('.pg-tick')].map((el) => el.textContent)).toEqual(['1'])
    expect(container.textContent).toBe('1 old problems, the oldest for 73 days; fine')
  })
})

describe('a dashboard\'s cards', () => {
  it('rise one after another behind the page\'s sentence (the delay capped), and again when another dashboard replaces them', async () => {
    remember('big')
    grafana()
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(cards()).toHaveLength(15))
    const verdict = screen.getByTestId('grafana-verdict')
    expect(verdict.className).toContain('pg-rise-item')
    expect(order(verdict)).toBe('0')
    expect(cards().every((card) => card.classList.contains('pg-rise-item'))).toBe(true)
    expect(cards().map(order)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '11', '11', '11', '11'])
    // Another dashboard: a new list, which rises again (none of its cards is "new on a refresh").
    fireEvent.click(screen.getByTestId('grafana-dashboard'))
    fireEvent.click(within(screen.getByTestId('grafana-dashboard-panel')).getAllByTestId('grafana-dashboard-option').find((option) => option.textContent === 'Board small')!)
    await waitFor(() => expect(cards()).toHaveLength(3))
    await waitFor(() => expect(cards()[0]!.getAttribute('aria-label')).toBe('Panel 1'))
    expect(cards().map((card) => [card.classList.contains('pg-rise-item'), order(card)])).toEqual([[true, '1'], [true, '2'], [true, '3']])
    expect(cards().some((card) => card.classList.contains('pg-item-new'))).toBe(false)
  })

  it('mark nothing on a page kept out of sight', async () => {
    remember('small')
    grafana({ alerts: () => [alert('a', Date.now() - 60_000)] })
    render(<PaneShown.Provider value={false}><GrafanaPane grafanaUrl={URL} /></PaneShown.Provider>)
    await waitFor(() => expect(cards()).toHaveLength(3))
    await screen.findByTestId('grafana-alert-card')
    expect([...cards(), screen.getByTestId('grafana-verdict'), screen.getByTestId('grafana-alert-card')].some(marked)).toBe(false)
  })

  it('carry a moving light until their answer lands, which comes in once; read again on the beat, nothing lights, moves or is put up anew', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    remember('small')
    let release: Array<(value: unknown) => void> = []
    let hold = true
    grafana({ query: () => (hold ? new Promise((resolve) => { release.push(resolve) }) : ANSWER) })
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(release).toHaveLength(3))
    // Asked, not answered yet: every card is being worked on.
    expect(cards().map((card) => [card.dataset.working, card.classList.contains('pg-working')])).toEqual([['true', true], ['true', true], ['true', true]])
    expect(screen.getByTestId('grafana-panel-0-body').className).not.toContain('pg-swap-in')
    await act(async () => { release.forEach((answer) => answer(ANSWER)) })
    await waitFor(() => expect(screen.getByTestId('grafana-panel-0').dataset.kind).toBe('steady'))
    expect(cards().some((card) => card.dataset.working !== undefined || card.classList.contains('pg-working'))).toBe(false)
    // What it holds came in (the sentence and the chart, as one piece), and the tag's word rolled to what was read.
    const body = screen.getByTestId('grafana-panel-0-body')
    expect(body.className).toContain('pg-swap-in')
    expect(body.dataset.holds).toBe('chart')
    expect(screen.getByTestId('grafana-panel-0-tag').querySelector('.pg-tick')!.textContent).toBe('Steady')
    const chart = screen.getByTestId('grafana-panel-0-chart')
    const tagWord = screen.getByTestId('grafana-panel-0-tag').firstElementChild

    // The beat: the same cards are asked again, and their answers are held back.
    release = []
    const asked = callsOf('grafana_query').length
    await beat()
    await waitFor(() => expect(release).toHaveLength(3))
    expect(callsOf('grafana_query').length).toBe(asked + 3)
    expect(cards().some((card) => card.dataset.working !== undefined || card.classList.contains('pg-working'))).toBe(false)
    expect([...cards(), screen.getByTestId('grafana-verdict')].some(marked)).toBe(false)
    await act(async () => { release.forEach((answer) => answer(ANSWER)) })
    // The very same pieces are still there: not one was taken down and put back, so nothing came in twice.
    expect(screen.getByTestId('grafana-panel-0-body')).toBe(body)
    expect(screen.getByTestId('grafana-panel-0-chart')).toBe(chart)
    expect(screen.getByTestId('grafana-panel-0-tag').firstElementChild).toBe(tagWord)
    // What came in has played, and is off: nothing is left on to play again when the page is shown again.
    expect(body.className).not.toMatch(/pg-swap-in|pg-route-[ab]/)

    // A range the owner picks is a new question: the cards light until its answers land.
    release = []
    fireEvent.click(screen.getByTestId('grafana-range'))
    fireEvent.click(within(screen.getByTestId('grafana-range-panel')).getByText('Last hour'))
    await waitFor(() => expect(release).toHaveLength(3))
    expect(cards().every((card) => card.dataset.working === 'true')).toBe(true)
    // The time chip's value rolled to the new one.
    expect(screen.getByTestId('grafana-range-value').className).toContain('pg-tick')
    hold = false
    await act(async () => { release.forEach((answer) => answer(ANSWER)) })
    await waitFor(() => expect(cards().some((card) => card.dataset.working !== undefined)).toBe(false))
    expect(screen.getByTestId('grafana-panel-0-chart')).toBe(chart)
    // Its answer faded in over the old one, on the same card: nothing was put up anew.
    expect(screen.getByTestId('grafana-panel-0-body')).toBe(body)
    expect(body.className).toContain('pg-route-a')
    // The beat after it asks the same question again: no fade, and the last one is off.
    const again = callsOf('grafana_query').length
    await beat()
    await waitFor(() => expect(callsOf('grafana_query').length).toBe(again + 3))
    await act(async () => { await Promise.resolve() })
    expect(screen.getByTestId('grafana-panel-0-body')).toBe(body)
    expect(body.className).not.toMatch(/pg-route-[ab]/)
  })

  it('opened on what it showed last, the same dashboard read again asks nothing again: nothing lights, fades or moves', async () => {
    remember('small')
    const saved = { dashboard: board('small', 3), folderTitle: 'DB', folderUid: 'f1' }
    keep(`grafana:board:${URL}:small`, saved)
    let land: (value: unknown) => void = () => undefined
    const world = grafana({ dashboard: () => new Promise((resolve) => { land = resolve }) })
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(cards().map((card) => card.dataset.kind)).toEqual(['steady', 'steady', 'steady']))
    expect(cards().some((card) => card.dataset.working !== undefined)).toBe(false)
    const body = screen.getByTestId('grafana-panel-0-body')
    const chart = screen.getByTestId('grafana-panel-0-chart')
    const asked = callsOf('grafana_query').length
    const reads = callsOf('grafana_dashboard_read').length
    // The fresh read lands, word for word what was remembered: the page keeps what it has, so nothing is asked again.
    const release: Array<(value: unknown) => void> = []
    world.query = () => new Promise((resolve) => { release.push(resolve) })
    await act(async () => { land(JSON.parse(JSON.stringify(saved))) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(release).toEqual([])
    expect(callsOf('grafana_query')).toHaveLength(asked)
    expect(callsOf('grafana_dashboard_read')).toHaveLength(reads)
    expect(cards().some((card) => card.dataset.working !== undefined || card.classList.contains('pg-working'))).toBe(false)
    expect(screen.getByTestId('grafana-panel-0-body')).toBe(body)
    expect(screen.getByTestId('grafana-panel-0-chart')).toBe(chart)
    expect(body.className).not.toMatch(/pg-route-[ab]/)
  })

  it('the dashboard really changed in Grafana: only the card whose panel changed asks again, and it alone lights', async () => {
    remember('small')
    const saved = { dashboard: board('small', 3), folderTitle: 'DB', folderUid: 'f1' }
    keep(`grafana:board:${URL}:small`, saved)
    let land: (value: unknown) => void = () => undefined
    const world = grafana({ dashboard: () => new Promise((resolve) => { land = resolve }) })
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(cards().map((card) => card.dataset.kind)).toEqual(['steady', 'steady', 'steady']))
    const asked = callsOf('grafana_query').length
    const release: Array<(value: unknown) => void> = []
    world.query = () => new Promise((resolve) => { release.push(resolve) })
    // Someone edited the second panel's query; the others are as they were.
    const edited = board('small', 3) as { panels: Array<Record<string, unknown>> }
    edited.panels[1] = { ...edited.panels[1], targets: [{ refId: 'A', expr: 'm2_edited' }] }
    await act(async () => { land({ ...saved, dashboard: edited }) })
    await waitFor(() => expect(release).toHaveLength(1))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(release).toHaveLength(1)
    expect(callsOf('grafana_query').slice(asked).map((call) => ((call.args as { queries: Array<{ expr: string }> }).queries[0]!.expr))).toEqual(['m2_edited'])
    expect(cards().map((card) => card.dataset.working)).toEqual([undefined, 'true', undefined])
    await act(async () => { release.forEach((answer) => answer(ANSWER)) })
    await waitFor(() => expect(cards()[1]!.dataset.working).toBeUndefined())
  })

  it('a panel that cannot be read brings its reason in, in place of the chart', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    remember('small')
    let fail = false
    grafana({ query: () => { if (fail) throw opsError('UNREACHABLE'); return ANSWER } })
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(screen.getByTestId('grafana-panel-0').dataset.kind).toBe('steady'))
    const body = screen.getByTestId('grafana-panel-0-body')
    fail = true
    await beat()
    await waitFor(() => expect(screen.getByTestId('grafana-panel-0').dataset.kind).toBe('error'))
    const reason = screen.getByTestId('grafana-panel-0-body')
    expect(reason).not.toBe(body)
    expect(reason.dataset.holds).toBe('blocked')
    expect(reason.className).toContain('pg-swap-in')
    // Still failing on the next beat: the reason stays as it is.
    await beat()
    expect(screen.getByTestId('grafana-panel-0-body')).toBe(reason)
  })

  it('a dashboard that cannot be read keeps its note while the beat tries again: nothing blinks every 30 seconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    remember('small')
    grafana({ dashboard: () => { throw opsError('UNREACHABLE') } })
    render(<GrafanaPane grafanaUrl={URL} />)
    const note = await screen.findByTestId('grafana-board-problem')
    const asked = callsOf('grafana_dashboard').length
    await beat()
    await waitFor(() => expect(callsOf('grafana_dashboard').length).toBeGreaterThan(asked))
    expect(screen.getByTestId('grafana-board-problem')).toBe(note)
  })

  it('back after the note that stood in their place (the fresh read of a remembered dashboard failed, a beat read it), the sentence and the cards rise in again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    remember('small')
    // Remembered, so its cards are up at once; its fresh read fails (VPN off when Penguin opens), the next beat's works.
    keep(`grafana:board:${URL}:small`, { dashboard: board('small', 3), folderTitle: 'DB', folderUid: 'f1' })
    let fail: (error: unknown) => void = () => undefined
    let asked = 0
    grafana({ dashboard: (uid) => { asked += 1; return asked === 1 ? new Promise((_, reject) => { fail = reject }) : { dashboard: board(uid, 3), folderTitle: 'DB', folderUid: 'f1' } } })
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(cards().map((card) => card.dataset.kind)).toEqual(['steady', 'steady', 'steady']))
    // The first sight's marks are off.
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect([screen.getByTestId('grafana-verdict'), ...cards()].some(marked)).toBe(false)
    await act(async () => { fail(opsError('UNREACHABLE')) })
    await screen.findByTestId('grafana-board-problem')
    expect(screen.queryAllByTestId(/^grafana-panel-\d+$/)).toEqual([])
    await beat()
    await waitFor(() => expect(cards()).toHaveLength(3))
    expect([screen.getByTestId('grafana-verdict'), ...cards()].map((el) => [el.classList.contains('pg-rise-item'), order(el)])).toEqual([[true, '0'], [true, '1'], [true, '2'], [true, '3']])
  })

  it('重试 works on the note itself: it stays, carrying a moving light while it reads, and shakes when that failed too', async () => {
    remember('small')
    let asked = 0
    let answer: (fail: boolean) => void = () => undefined
    grafana({ dashboard: (uid) => {
      asked += 1
      if (asked === 1) throw opsError('UNREACHABLE')
      return new Promise((resolve, reject) => { answer = (fail) => (fail ? reject(opsError('UNREACHABLE')) : resolve({ dashboard: board(uid, 3), folderTitle: 'DB', folderUid: 'f1' })) })
    } })
    render(<GrafanaPane grafanaUrl={URL} />)
    await screen.findByTestId('grafana-board-problem')
    const note = screen.getByTestId('grafana-board-note')
    fireEvent.click(within(note).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(asked).toBe(2))
    expect(screen.getByTestId('grafana-board-note')).toBe(note)
    expect(note.dataset.state).toBe('working')
    expect(note.className).toContain('pg-working')
    // A second press while it reads asks nothing more.
    fireEvent.click(within(note).getByRole('button', { name: 'Retry' }))
    expect(asked).toBe(2)
    await act(async () => { answer(true) })
    await waitFor(() => expect(note.dataset.state).toBe('failed'))
    expect(note.className).toContain('pg-fail')
    expect(screen.getByTestId('grafana-board-note')).toBe(note)
    // Once more, and it is read: the cards come.
    fireEvent.click(within(note).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(asked).toBe(3))
    await act(async () => { answer(false) })
    await waitFor(() => expect(cards()).toHaveLength(3))
  })

  it('a variable changed lights only the cards whose queries use it; the others keep their answer quietly', async () => {
    remember('vars')
    const varBoard = { uid: 'vars', title: 'Board vars', templating: { list: [{ name: 'pod', type: 'custom', label: 'Pod', query: 'a,b', current: { value: 'a' } }] },
      panels: [{ ...panel(1), targets: [{ refId: 'A', expr: 'cpu{pod="$pod"}' }] }, panel(2)] }
    const release: Array<(value: unknown) => void> = []
    let hold = false
    grafana({ dashboard: () => ({ dashboard: varBoard, folderTitle: 'DB', folderUid: 'f1' }), query: () => (hold ? new Promise((resolve) => { release.push(resolve) }) : ANSWER) })
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(cards().map((card) => card.dataset.kind)).toEqual(['steady', 'steady']))
    hold = true
    fireEvent.click(screen.getByTestId('grafana-var-pod'))
    fireEvent.click(within(screen.getByTestId('grafana-var-pod-panel')).getByText('b'))
    // Only the one whose query names the pod was asked something new; the other's question, asked under 5 seconds ago,
    // shares the answer it has (F6), so it is not sent again.
    await waitFor(() => expect(release).toHaveLength(1))
    expect(cards().map((card) => card.dataset.working)).toEqual(['true', undefined])
    await act(async () => { release.forEach((answer) => answer(ANSWER)) })
    await waitFor(() => expect(cards()[0]!.dataset.working).toBeUndefined())
  })

  it('only a card whose query runs carries the light: those waiting their turn behind six others do not', async () => {
    remember('big')
    const release: Array<(value: unknown) => void> = []
    grafana({ query: () => new Promise((resolve) => { release.push(resolve) }) })
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(release).toHaveLength(6))
    expect(cards().map((card) => card.dataset.working === 'true')).toEqual([...Array(6).fill(true), ...Array(9).fill(false)])
    // One answered: the next in line starts, and lights.
    await act(async () => { release[0]!(ANSWER) })
    await waitFor(() => expect(release).toHaveLength(7))
    expect(cards().map((card) => card.dataset.working === 'true')).toEqual([false, ...Array(6).fill(true), ...Array(8).fill(false)])
  })

  it('every entrance comes off once it has played, so the page shown again (App takes display:none off) replays nothing', async () => {
    remember('small')
    grafana({ alerts: () => [alert('a', Date.now() - 60_000)], dashboard: (uid) => ({ dashboard: { ...board(uid, 3), templating: { list: [{ name: 'pod', type: 'custom', label: 'Pod', query: 'a,b', current: { value: 'a' } }] } }, folderTitle: 'DB', folderUid: 'f1' }) })
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(cards().map((card) => card.dataset.kind)).toEqual(['steady', 'steady', 'steady']))
    await screen.findByTestId('grafana-alert-card')
    // A range and a value picked, the alerts listed: the chips' values roll, the answers fade in, the list opens.
    fireEvent.click(screen.getByTestId('grafana-range'))
    fireEvent.click(within(screen.getByTestId('grafana-range-panel')).getByText('Last hour'))
    fireEvent.click(screen.getByTestId('grafana-var-pod'))
    fireEvent.click(within(screen.getByTestId('grafana-var-pod-panel')).getByText('b'))
    fireEvent.click(screen.getByTestId('grafana-alerts-see'))
    await waitFor(() => expect(cards().some((card) => card.dataset.working !== undefined)).toBe(false))
    const pane = screen.getByTestId('grafana-pane')
    expect(pane.querySelector(ENTRANCES)).not.toBeNull()
    await waitFor(() => expect([...pane.querySelectorAll(ENTRANCES)].map((el) => el.getAttribute('data-testid') ?? el.className)).toEqual([]), { timeout: 3000 })
  })
})

describe('the alerts firing now', () => {
  it('the line arrives with the first read, its cards rise, and the same alerts read again mark nothing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const now = Date.now()
    grafana({ alerts: () => [alert('a', now - 3 * 60_000), alert('b', now - 5 * 60_000, { severity: 'warning' })] })
    render(<GrafanaPane grafanaUrl={URL} />)
    const line = await screen.findByTestId('grafana-alerts-new')
    expect(line.className).toContain('pg-swap-in')
    const shown = screen.getAllByTestId('grafana-alert-card')
    expect(shown.map((card) => [card.classList.contains('pg-rise-item'), order(card)])).toEqual([[true, '0'], [true, '1']])
    // The tile beside them rises after them.
    const hint = screen.getByTestId('grafana-alert-hint')
    expect([hint.classList.contains('pg-rise-item'), order(hint)]).toEqual([true, '2'])
    // Numbers rolled before the beat (the dashboards' count, 0 until they were read) are not rolled again by it.
    const rolled = [...document.querySelectorAll('.pg-tick')]
    const read = callsOf('grafana_alerts').length
    await beat()
    await waitFor(() => expect(callsOf('grafana_alerts').length).toBeGreaterThan(read))
    // The same line and the same cards, with no mark, no pulse and no rolled number.
    expect(screen.getByTestId('grafana-alerts-new')).toBe(line)
    same(screen.getAllByTestId('grafana-alert-card'), shown)
    expect(screen.getByTestId('grafana-alert-hint')).toBe(hint)
    expect(screen.getAllByTestId('grafana-alert-card').some(marked)).toBe(false)
    expect(document.querySelector('.pg-dot-flash')).toBeNull()
    expect(line.querySelector('.pg-tick')).toBeNull()
    // No roll the beat made: every one still on was there before it.
    expect([...document.querySelectorAll('.pg-tick')].filter((el) => !rolled.includes(el))).toEqual([])
    // And what came in with the first read has played and is off (the line, the cards, the tile beside them).
    expect([line, ...shown, hint].filter((el) => el.matches(ENTRANCES))).toEqual([])
  })

  it('an alert new on a beat pops in, a changed severity pops in as a word (not blown up like a mark), and the count rolls', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const now = Date.now()
    let list = [alert('a', now - 3 * 60_000), alert('b', now - 5 * 60_000, { severity: 'warning' })]
    grafana({ alerts: () => list })
    render(<GrafanaPane grafanaUrl={URL} />)
    const line = await screen.findByTestId('grafana-alerts-new')
    expect(line.textContent).toContain('2 new problems')
    list = [alert('a', now - 3 * 60_000, { severity: 'warning' }), alert('b', now - 5 * 60_000, { severity: 'warning' }), alert('c', now - 10_000)]
    await beat()
    await waitFor(() => expect(screen.getAllByTestId('grafana-alert-card')).toHaveLength(3))
    const card = (name: string): HTMLElement => screen.getAllByTestId('grafana-alert-card').find((one) => one.textContent!.includes(`Rule ${name}`))!
    const severity = (name: string): HTMLElement => within(card(name)).getByTestId('grafana-alert-severity')
    expect(card('c').className).toContain('pg-item-new')
    expect(card('a').className).not.toContain('pg-item-new')
    expect(severity('a').className).toContain('pg-item-new')
    expect(severity('a').className).not.toContain('pg-dot-flash')
    expect(severity('a').textContent).toBe('Warning')
    expect(severity('b').className).not.toContain('pg-item-new')
    expect(line.textContent).toContain('3 new problems')
    // Both of the line's counts (its title, and "All 3") rolled from 2 to 3.
    expect(within(line).getAllByText('3').map((n) => n.className)).toEqual(['pg-tick', 'pg-tick'])
    // Still new problems: the line's own state did not change, so its mark did not pulse.
    expect(line.querySelector('.pg-dot-flash')).toBeNull()
    // Three cards leave no room for the tile; one gone, the tile pops in where it was.
    expect(screen.queryByTestId('grafana-alert-hint')).toBeNull()
    list = [alert('a', now - 3 * 60_000, { severity: 'warning' }), alert('b', now - 5 * 60_000, { severity: 'warning' })]
    await beat()
    await waitFor(() => expect(screen.getAllByTestId('grafana-alert-card')).toHaveLength(2))
    expect(screen.getByTestId('grafana-alert-hint').className).toContain('pg-item-new')
    // All of them gone: the same line now says calm, and its mark (the icon, inside its tile) pulses once.
    list = []
    await beat()
    const calm = await screen.findByTestId('grafana-alerts-calm')
    expect(calm).toBe(line)
    const tile = calm.querySelector('[aria-hidden="true"]')!
    expect(tile.getAttribute('class')).not.toContain('pg-dot-flash')
    expect(tile.querySelector('svg')!.getAttribute('class')).toContain('pg-dot-flash')
    expect(screen.queryByTestId('grafana-alert-cards')).toBeNull()
  })

  it('an alert that ended and fires again pops in again; back from "cannot be reached", the cards rise anew', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const now = Date.now()
    let list: GrafanaAlert[] | 'down' = [alert('a', now - 3 * 60_000), alert('b', now - 5 * 60_000)]
    grafana({ alerts: () => { if (list === 'down') throw opsError('UNREACHABLE'); return list } })
    render(<GrafanaPane grafanaUrl={URL} />)
    await screen.findByTestId('grafana-alerts-new')
    const shown = (): HTMLElement[] => screen.getAllByTestId('grafana-alert-card')
    const card = (name: string): HTMLElement => shown().find((one) => one.textContent!.includes(`Rule ${name}`))!
    // a ends while b still fires; then a fires again (a new start): it is new again.
    list = [alert('b', now - 5 * 60_000)]
    await beat()
    await waitFor(() => expect(shown()).toHaveLength(1))
    list = [alert('a', now + 20_000), alert('b', now - 5 * 60_000)]
    await beat()
    await waitFor(() => expect(shown()).toHaveLength(2))
    expect(card('a').className).toContain('pg-item-new')
    expect(card('b').className).not.toContain('pg-item-new')
    // Grafana cannot be reached: the cards go. Back, the same alerts are put up anew and rise.
    list = 'down'
    await beat()
    await screen.findByTestId('grafana-alerts-down')
    expect(screen.queryByTestId('grafana-alert-cards')).toBeNull()
    list = [alert('a', now + 20_000), alert('b', now - 5 * 60_000)]
    await beat()
    await waitFor(() => expect(shown()).toHaveLength(2))
    expect(shown().map((one) => [one.classList.contains('pg-rise-item'), order(one)])).toEqual([[true, '0'], [true, '1']])
  })

  it('alerts as remembered, before the first read: an old problem is not shown as new for a moment', async () => {
    const old = alert('old', Date.now() - 3 * DAY)
    keep(`grafana:alerts:${URL}`, [old])
    let land: (list: GrafanaAlert[]) => void = () => undefined
    grafana()
    const answer = tauri.answer
    tauri.answer = (cmd, args) => (cmd === 'grafana_alerts' ? new Promise<GrafanaAlert[]>((resolve) => { land = resolve }) : answer(cmd, args))
    render(<GrafanaPane grafanaUrl={URL} />)
    // Shown at once from what is remembered, calm, and with the page (no entrance of its own).
    const line = screen.getByTestId('grafana-alerts-calm')
    expect(line.className).not.toContain('pg-swap-in')
    expect(screen.queryByTestId('grafana-alert-cards')).toBeNull()
    await act(async () => { land([old]) })
    expect(screen.getByTestId('grafana-alerts-calm')).toBe(line)
    expect(line.querySelector('.pg-dot-flash')).toBeNull()
  })

  it('the list of them opens as one piece and fades out when it is hidden', async () => {
    grafana({ alerts: () => [alert('old', Date.now() - 3 * DAY), alert('hush', Date.now() - 60_000, { silenced: true })] })
    wantMotion(false)
    render(<GrafanaPane grafanaUrl={URL} />)
    const see = await screen.findByTestId('grafana-alerts-see')
    fireEvent.click(see)
    const list = screen.getByTestId('grafana-alert-list')
    expect(list.className).toContain('pg-ly-open')
    expect(within(list).getAllByTestId('grafana-alert-row').map((row) => row.parentElement!.className)).toEqual(['', ''])
    expect(see.querySelector('svg')!.getAttribute('class')).toContain('rotate-90')
    fireEvent.click(see)
    expect(see.getAttribute('aria-expanded')).toBe('false')
    expect(list.className).toContain('pg-leave')
    expect(list.hasAttribute('inert')).toBe(true)
    await waitFor(() => expect(screen.queryByTestId('grafana-alert-list')).toBeNull())
    // Hidden from inside: it fades the same way, and the focus goes back to the button that opened it.
    fireEvent.click(see)
    const hide = within(screen.getByTestId('grafana-alert-list')).getByRole('button', { name: 'Hide' })
    hide.focus()
    fireEvent.click(hide)
    expect(screen.getByTestId('grafana-alert-list').className).toContain('pg-leave')
    expect(document.activeElement).toBe(see)
    await waitFor(() => expect(screen.queryByTestId('grafana-alert-list')).toBeNull())
  })
})

describe('the picker row', () => {
  const many = (n: number): GrafanaHit[] => Array.from({ length: n }, (_, i) => ({ uid: `d${i}`, title: `Dash ${i}`, folderTitle: `Folder ${i % 40}`, tags: [], url: `/d/d${i}` }))

  it('thousands of dashboards carry no marks; only the one just made a favourite pops in under favourites, its stars pulsing', async () => {
    grafana({ hits: many(3000) })
    render(<GrafanaPane grafanaUrl={URL} />)
    // Plain selectors: asking by role and name over six thousand buttons takes jsdom longer than the test may.
    await waitFor(() => expect(screen.getByTestId('grafana-empty').textContent).toContain('3000'))
    // The list in the page shows a part of them, the rest counted.
    expect(screen.getByTestId('grafana-empty-panel').querySelectorAll('[data-testid="grafana-dashboard-option"]')).toHaveLength(60)
    expect(screen.getByTestId('grafana-dashboard-more').textContent).toContain('2940')
    fireEvent.click(screen.getByTestId('grafana-dashboard'))
    const panel = screen.getByTestId('grafana-dashboard-panel')
    expect(panel.querySelectorAll('[data-testid="grafana-dashboard-option"]')).toHaveLength(3000)
    expect(panel.className).toContain('pg-ly-open')
    expect(panel.querySelector('.pg-rise-item, .pg-item-new, .pg-dot-flash')).toBeNull()
    fireEvent.click(panel.querySelector('button[aria-label="Add to favourites Dash 7"]')!)
    const moving = [...panel.querySelectorAll('.pg-item-new')]
    expect(moving).toHaveLength(1)
    expect(moving[0]!.textContent).toBe('Dash 7')
    expect(moving[0]!.closest('[role="group"]')!.getAttribute('aria-label')).toBe('Favourites')
    // Its star in each place it is listed (favourites, its folder) pulses; no other row is touched.
    expect([...panel.querySelectorAll('.pg-dot-flash')].map((star) => star.closest('li')!.textContent)).toEqual(['Dash 7', 'Dash 7'])
    expect(panel.querySelector('.pg-rise-item')).toBeNull()
  })

  it('a panel fades out when it closes (taking no click on the way), and closes at once for a person who asked for less motion', async () => {
    remember('small')
    grafana()
    render(<GrafanaPane grafanaUrl={URL} />)
    const trigger = await screen.findByTestId('grafana-range')
    wantMotion(false)
    fireEvent.click(trigger)
    const panel = screen.getByTestId('grafana-range-panel')
    expect(trigger.querySelector('svg')!.getAttribute('class')).toContain('rotate-180')
    fireEvent.keyDown(panel, { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)
    expect(panel.className).toContain('pg-leave')
    expect(panel.hasAttribute('inert')).toBe(true)
    // Opened again while it fades: a new panel, its first choice focused again, not the one that is leaving.
    fireEvent.click(trigger)
    const again = screen.getByTestId('grafana-range-panel')
    expect(again).not.toBe(panel)
    expect(again.className).not.toContain('pg-leave')
    expect(document.activeElement).toBe(within(again).getAllByTestId('grafana-var-option')[0])
    fireEvent.mouseDown(document.body)
    expect(again.className).toContain('pg-leave')
    await waitFor(() => expect(screen.queryByTestId('grafana-range-panel')).toBeNull())
    wantMotion(true)
    fireEvent.click(trigger)
    fireEvent.keyDown(screen.getByTestId('grafana-range-panel'), { key: 'Escape' })
    expect(screen.queryByTestId('grafana-range-panel')).toBeNull()
  })

  it('a dashboard picked swaps its title in; the one the page opened on came with the page', async () => {
    remember('big')
    keep(`grafana:hits:${URL}`, HITS)
    grafana()
    render(<GrafanaPane grafanaUrl={URL} />)
    const title = (): HTMLElement => screen.getByTestId('grafana-dashboard-title')
    expect(title().textContent).toContain('Board big')
    expect(title().className).not.toContain('pg-swap-in')
    await waitFor(() => expect(cards()).toHaveLength(15))
    fireEvent.click(screen.getByTestId('grafana-dashboard'))
    fireEvent.click(within(screen.getByTestId('grafana-dashboard-panel')).getAllByTestId('grafana-dashboard-option').find((option) => option.textContent === 'Board small')!)
    await waitFor(() => expect(title().textContent).toContain('Board small'))
    expect(title().className).toContain('pg-swap-in')
  })

  it('back in sight after another page was in front, the charts are as they were left and are read again at once, quietly: the same cards and words, nothing rising again; out of sight, their beat stops', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    remember('small')
    grafana()
    const page = (shown: boolean): ReactElement => <PaneShown.Provider value={shown}><GrafanaPane grafanaUrl={URL} /></PaneShown.Provider>
    const { rerender } = render(page(true))
    await waitFor(() => expect(cards().map((card) => card.dataset.kind)).toEqual(['steady', 'steady', 'steady']))
    // The first sight's marks are off.
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    const shown = cards()
    const tags = shown.map((_, i) => screen.getByTestId(`grafana-panel-${i}-tag`).firstElementChild!)
    const bodies = shown.map((_, i) => screen.getByTestId(`grafana-panel-${i}-body`))
    const asked = { queries: callsOf('grafana_query').length, alerts: callsOf('grafana_alerts').length }
    rerender(page(false))
    await beat()
    // Out of sight, nothing is read.
    expect([callsOf('grafana_query').length, callsOf('grafana_alerts').length]).toEqual([asked.queries, asked.alerts])
    rerender(page(true))
    same(cards(), shown)
    // Back, the alerts and every card are read again at once (a beat is 30 seconds away: what fired meanwhile shows now).
    await waitFor(() => expect([callsOf('grafana_query').length, callsOf('grafana_alerts').length]).toEqual([asked.queries + 3, asked.alerts + 1]))
    await act(async () => { await Promise.resolve() })
    // The same answers move nothing: the very same cards, bodies and tag words, none marked, lit or coming in.
    same(cards(), shown)
    same(shown.map((_, i) => screen.getByTestId(`grafana-panel-${i}-body`)), bodies)
    same(shown.map((_, i) => screen.getByTestId(`grafana-panel-${i}-tag`).firstElementChild!), tags)
    expect(cards().some((card) => marked(card) || card.dataset.working !== undefined || card.matches(ENTRANCES))).toBe(false)
    expect(bodies.some((body) => body.matches(ENTRANCES))).toBe(false)
  })

  it('back in sight after another page was in front, the alerts are read again at once: one that fired meanwhile comes in then, not up to 30 seconds later', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    remember('small')
    let list: GrafanaAlert[] = []
    grafana({ alerts: () => list })
    const page = (shown: boolean): ReactElement => <PaneShown.Provider value={shown}><GrafanaPane grafanaUrl={URL} /></PaneShown.Provider>
    const { rerender } = render(page(true))
    await screen.findByTestId('grafana-alerts-calm')
    await waitFor(() => expect(cards()).toHaveLength(3))
    rerender(page(false))
    list = [alert('a', Date.now())]
    const read = callsOf('grafana_alerts').length
    // Out of sight, the beat stops: nothing is read.
    await beat()
    expect(callsOf('grafana_alerts')).toHaveLength(read)
    rerender(page(true))
    // Well inside a beat (findBy gives up after a second), the new problem is on the page, and it came in.
    const card = await screen.findByTestId('grafana-alert-card')
    expect(callsOf('grafana_alerts')).toHaveLength(read + 1)
    expect(marked(card)).toBe(true)
    expect(screen.getByTestId('grafana-alerts-new')).toBeTruthy()
  })

  it('the window shown again (Penguin was hidden), the alerts are read again at once; while it was hidden the beat read nothing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let state: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    const turn = (to: DocumentVisibilityState): void => { state = to; act(() => { document.dispatchEvent(new Event('visibilitychange')) }) }
    try {
      grafana()
      render(<GrafanaPane grafanaUrl={URL} />)
      await screen.findByTestId('grafana-alerts-calm')
      turn('hidden')
      const read = callsOf('grafana_alerts').length
      await beat()
      expect(callsOf('grafana_alerts')).toHaveLength(read)
      turn('visible')
      // The next beat is 30 seconds away: this read is the window coming back.
      await waitFor(() => expect(callsOf('grafana_alerts')).toHaveLength(read + 1))
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState
    }
  })

  it('the page shown again finishes what had already played in it (display:none would start it over)', async () => {
    remember('small')
    grafana()
    const page = (shown: boolean): ReactElement => <PaneShown.Provider value={shown}><GrafanaPane grafanaUrl={URL} /></PaneShown.Provider>
    const { rerender } = render(page(true))
    await waitFor(() => expect(cards().map((card) => card.dataset.kind)).toEqual(['steady', 'steady', 'steady']))
    // jsdom runs no animations. As a browser does when display:none comes off, every animation named under an element
    // starts over: here the tag word that rolled from "loading" to what was read.
    const word = screen.getByTestId('grafana-panel-0-tag').firstElementChild!
    const where = (el: Element): string => el.closest('[data-testid]')?.getAttribute('data-testid') ?? ''
    const finished: string[] = []
    const animation = (target: Element, name: string) => ({ animationName: name, effect: { target, pseudoElement: null, getComputedTiming: () => ({ endTime: 260 }) }, finish: () => { finished.push(`${name} ${where(target)}`) } })
    Object.defineProperty(HTMLElement.prototype, 'getAnimations', { configurable: true, value(this: HTMLElement) {
      const under = [this, ...this.querySelectorAll('*')]
      return under.includes(word) ? [animation(word, 'pg-tick')] : []
    } })
    // What the browser says as it starts.
    const started = (el: Element, name: string): void => { el.dispatchEvent(Object.assign(new Event('animationstart', { bubbles: true }), { animationName: name, pseudoElement: '' })) }
    try {
      started(word, 'pg-tick')
      rerender(page(false))
      rerender(page(true))
      // Back in sight: the roll that had played is finished at once; each time the page is shown again.
      expect(finished).toEqual(['pg-tick grafana-panel-0-tag'])
      rerender(page(false))
      rerender(page(true))
      expect(finished).toEqual(['pg-tick grafana-panel-0-tag', 'pg-tick grafana-panel-0-tag'])
    } finally {
      delete (HTMLElement.prototype as { getAnimations?: unknown }).getAnimations
    }
  })

  it('the picker row goes while Grafana cannot be reached with nothing on the page, and swaps back in when it can', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let down = true
    grafana({ alerts: () => { if (down) throw opsError('UNREACHABLE'); return [] } })
    pinLook()
    render(<GrafanaPane grafanaUrl={URL} />)
    await screen.findByTestId('grafana-down-panels')
    expect(screen.queryByTestId('grafana-picker')).toBeNull()
    down = false
    await beat()
    const picker = await screen.findByTestId('grafana-picker')
    expect(picker.className).toContain('pg-swap-in')
    // The row stays at the page's top while the panels scroll under it (owner 2026-12-06).
    expectPinnedIn(picker, picker.closest('main'))
  })

  it('a panel fades out as it was (its search is cleared as it opens again), and a choice made gives the focus back to its button', async () => {
    grafana()
    wantMotion(false)
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(screen.getByTestId('grafana-empty').textContent).toContain('2'))
    const trigger = screen.getByTestId('grafana-dashboard')
    const options = (): string[] => within(screen.getByTestId('grafana-dashboard-panel')).getAllByTestId('grafana-dashboard-option').map((one) => one.textContent ?? '')
    fireEvent.click(trigger)
    fireEvent.change(screen.getByTestId('grafana-dashboard-find'), { target: { value: 'small' } })
    expect(options()).toEqual(['Board small'])
    fireEvent.keyDown(screen.getByTestId('grafana-dashboard-panel'), { key: 'Escape' })
    expect(screen.getByTestId('grafana-dashboard-panel').className).toContain('pg-leave')
    expect(options()).toEqual(['Board small'])
    await waitFor(() => expect(screen.queryByTestId('grafana-dashboard-panel')).toBeNull())
    fireEvent.click(trigger)
    expect((screen.getByTestId('grafana-dashboard-find') as HTMLInputElement).value).toBe('')
    expect(options()).toEqual(['Board big', 'Board small'])
    // Chosen with Enter in its search: the panel goes, and the focus is on its button (not on the top of the page).
    const find = screen.getByTestId('grafana-dashboard-find')
    find.focus()
    fireEvent.change(find, { target: { value: 'big' } })
    fireEvent.keyDown(find, { key: 'Enter' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)
    // Closed by a click outside, the focus stays where that click put it.
    fireEvent.click(trigger)
    const elsewhere = screen.getByTestId('grafana-star-current')
    elsewhere.focus()
    fireEvent.mouseDown(elsewhere)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(elsewhere)
  })
})

describe('the company certificate', () => {
  const cert = (name: string, selfSigned: boolean): CertInfo => ({ subject: `CN=${name}`, issuer: 'CN=Example Root CA', sha256: `${name}-sha`.padEnd(64, '0'), selfSigned, pem: `-----BEGIN CERTIFICATE-----\n${name}\n-----END CERTIFICATE-----` })

  it('a read that fails shakes its button; the chain to confirm opens; trusting carries a moving light and then the card\'s mark settles', async () => {
    const chain = [cert('grafana.example.invalid', false), cert('Example Root CA', true)]
    let fail = true
    let trust: (value: unknown) => void = () => undefined
    tauri.answer = (cmd) => {
      if (cmd === 'grafana_ca_get') return null
      if (cmd === 'grafana_ca_read') { if (fail) throw opsError('UNREACHABLE'); return chain }
      if (cmd === 'grafana_ca_set') return new Promise((resolve) => { trust = resolve })
      return undefined
    }
    render(<GrafanaCa url={URL} />)
    const read = await screen.findByTestId('grafana-ca-read')
    fireEvent.click(read)
    await waitFor(() => expect(read.className).toContain('pg-fail'))
    expect(screen.getByTestId('grafana-ca-error').className).toContain('pg-message-in')
    fail = false
    fireEvent.click(read)
    const prompt = await screen.findByTestId('grafana-ca-chain')
    expect(prompt.className).toContain('pg-ly-open')
    const button = screen.getByTestId('grafana-ca-trust')
    fireEvent.click(button)
    expect(button.className).toContain('pg-working')
    await act(async () => { trust([chain[1]]) })
    const trusted = await screen.findByTestId('grafana-ca-trusted')
    // What is trusted swaps in where the chain was, and the card's mark settles.
    expect(trusted.parentElement!.className).toContain('pg-swap-in')
    expect(screen.getByTestId('grafana-ca').querySelector('.pg-done')).not.toBeNull()
    expect(screen.getByTestId('grafana-ca-read')).not.toBe(read)
  })

  it('the question before removing fades out as it closes, then the removal settles the mark', async () => {
    const root = cert('Example Root CA', true)
    tauri.answer = (cmd) => (cmd === 'grafana_ca_get' ? [root] : cmd === 'grafana_ca_set' ? null : undefined)
    wantMotion(false)
    render(<GrafanaCa url={URL} />)
    fireEvent.click(await screen.findByTestId('grafana-ca-remove'))
    const frame = screen.getByTestId('grafana-ca-remove-confirm').closest('[role="dialog"]')!.parentElement!.parentElement!
    fireEvent.click(within(frame as HTMLElement).getByRole('button', { name: 'Cancel' }))
    expect(frame.className).toContain('pg-leave')
    expect(frame.hasAttribute('inert')).toBe(true)
    await waitFor(() => expect(screen.queryByTestId('grafana-ca-remove-confirm')).toBeNull())
    expect(callsOf('grafana_ca_set')).toHaveLength(0)
    fireEvent.click(screen.getByTestId('grafana-ca-remove'))
    fireEvent.click(screen.getByTestId('grafana-ca-remove-confirm'))
    await waitFor(() => expect(screen.queryByTestId('grafana-ca-trusted')).toBeNull())
    expect(callsOf('grafana_ca_set')).toEqual([{ pem: null }])
    expect(screen.getByTestId('grafana-ca').querySelector('.pg-done')).not.toBeNull()
  })

  it('the question gives the focus back to 移除 while the removal runs (it only asks, so it is never disabled), which then shakes when it failed', async () => {
    const root = cert('Example Root CA', true)
    let removed: (fail: boolean) => void = () => undefined
    tauri.answer = (cmd) => (cmd === 'grafana_ca_get' ? [root] : cmd === 'grafana_ca_set' ? new Promise((resolve, reject) => { removed = (fail) => (fail ? reject(opsError('KEYCHAIN')) : resolve(null)) }) : undefined)
    render(<GrafanaCa url={URL} />)
    const remove = await screen.findByTestId('grafana-ca-remove')
    remove.focus()
    fireEvent.click(remove)
    fireEvent.click(screen.getByTestId('grafana-ca-remove-confirm'))
    expect(screen.queryByTestId('grafana-ca-remove-confirm')).toBeNull()
    expect(remove.className).toContain('pg-working')
    expect(document.activeElement).toBe(remove)
    await act(async () => { removed(true) })
    await waitFor(() => expect(remove.className).toContain('pg-fail'))
    expect(document.activeElement).toBe(remove)
  })
})
