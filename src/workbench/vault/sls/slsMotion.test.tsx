// The log viewer's motion: what moves when something happened, and (as much) what must not move when nothing did:
// the timer reading the same logs again, a kept tab shown again, a tab reading out of sight.
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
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
import { OpsModule } from '../OpsModule'
import { STAGGER_CAP } from '../motion'
import type { OpsError, SlsLog } from '../opsApi'
import { keep, resetOpsCache } from '../opsCache'
import { en as EN } from '../../lib/i18n/en'
import { OPS_LOCAL_KEY, slsLocal, type SlsTab } from '../opsLocal'
import { SlsConnection } from './SlsConnection'
import { WATCH_MS } from './SlsPane'
import { useLeavingTabs } from './SlsTabs'
import { useArrive } from './slsParts'
import { logKeys } from './slsState'

const NOW_S = Math.floor(new Date(2026, 10, 26, 10, 37, 25).getTime() / 1000)
const argsOf = (cmd: string) => tauri.calls.filter((c) => c.cmd === cmd).map((c) => c.args.args as Record<string, unknown>)
const opsError = (code: string, message = code): OpsError => ({ code, message_zh: message, message_en: message, retryable: false })
const SETTINGS = { endpoint: 'ap-southeast-1.log.aliyuncs.com', region: 'ap-southeast-1', defaultProject: 'demo-prod-logs' }
const HELD = { set: true, username: 'LTAI-fixture-id', kind: 'token', secret: 'fixture-secret', securityToken: null }

const log = (n: number, patch: Partial<SlsLog> = {}): SlsLog => ({
  time: NOW_S - n, source: `10.0.0.${n}`, topic: '', packId: `PACK-${n}`, packMeta: `0|meta|${n}|0`,
  tags: { __hostname__: `host-${n}` }, fields: { _namespace_: 'payment', content: `INFO handled request ${n}` }, ...patch,
})
/** A page of `count` logs from `offset` on, newest first. */
const page = (offset: number, count: number) => ({ logs: Array.from({ length: count }, (_, i) => log(offset + i)), count, complete: true, processedRows: 93, elapsedMs: 12 })

/** SLS as the page reads it; `patch` replaces single commands. */
function answerSls(patch: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  return (cmd: string, args: Record<string, unknown>): unknown => {
    const a = (args.args ?? {}) as Record<string, unknown>
    if (patch[cmd]) return patch[cmd]!(a)
    switch (cmd) {
      case 'sites_list': return []
      case 'sls_settings_get': return SETTINGS
      case 'grafana_url_get': return null
      case 'jenkins_url_get': return null
      case 'ops_credential_status': return HELD
      case 'sls_projects': return { total: 1, projects: [{ name: 'demo-prod-logs', description: '', region: 'ap-southeast-1', status: 'Normal' }] }
      case 'sls_logstores': return { total: 3, logstores: ['api-gateway-prod', 'payment-service-prod', 'risk-engine-prod'] }
      case 'sls_index': return { fullText: true, fields: [], hints: [] }
      case 'sls_histogram': {
        const from = a.from as number
        const step = Math.ceil(((a.to as number) - from) / 3)
        return { buckets: [0, 1, 2].map((i) => ({ from: from + i * step, to: from + (i + 1) * step, count: 30 + i, complete: true })), total: 93, complete: true }
      }
      case 'sls_logs': return page(a.offset as number, 16)
      case 'sls_context': return { logs: [-1, 0, 1].map((index) => ({ ...log(50 + index), index })), backLines: a.back_lines, forwardLines: a.forward_lines, complete: true }
      case 'ops_check': return { status: 'ok', error: null }
      case 'sls_regions': return [{ region: 'ap-southeast-1', endpoint: 'ap-southeast-1.log.aliyuncs.com', projects: 1 }]
      default: return undefined
    }
  }
}

/** A read that waits until it is let go (or refused). */
function held<T>(): { promise: Promise<T>; give(value: T): void; refuse(error: unknown): void } {
  let give: (value: T) => void = () => undefined
  let refuse: (error: unknown) => void = () => undefined
  const promise = new Promise<T>((resolve, reject) => { give = resolve; refuse = reject })
  return { promise, give, refuse }
}

/** A browser that wants motion: the closing fades read it (jsdom has no matchMedia, which counts as "no motion"). */
function wantMotion(): void {
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) })
}
/** Time going by, timers and the reads they start included. */
const pass = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
/** Longer than a list keeps its marks on. */
const MARKS_GONE = 1100

const classOf = (el: Element | null | undefined): string => el?.getAttribute('class') ?? ''
const entered = (el: Element | null | undefined): boolean => /pg-rise-item|pg-item-new/.test(classOf(el))
const shownView = (): HTMLElement => screen.getAllByTestId('sls-view').find((one) => !one.hidden)!
/** The frames around the logs shown: they carry the marks, so the rows inside are not drawn again for them. */
const frames = (): HTMLElement[] => within(shownView()).getAllByTestId('sls-log').map((row) => row.parentElement!)
const numbers = (): string[] => within(shownView()).getAllByTestId('sls-log-n').map((n) => n.textContent ?? '')
const bars = (): Element[] => within(shownView()).getAllByTestId('sls-bar').map((bar) => bar.firstElementChild!)

const open = async (logstore = 'payment-service-prod'): Promise<HTMLElement> => {
  render(<OpsModule active />)
  fireEvent.click((await screen.findAllByTestId('sls-logstore')).find((one) => one.textContent === logstore)!)
  await waitFor(() => expect(within(shownView()).getAllByTestId('sls-log').length).toBeGreaterThan(0))
  return shownView()
}
const everyFive = (view: HTMLElement): void => { fireEvent.click(within(view).getByTestId('sls-auto')); fireEvent.click(screen.getByTestId('sls-auto-5')) }

beforeEach(() => {
  resetOpsCache()
  tauri.calls = []
  tauri.answer = answerSls()
  deletePersistedValue(OPS_LOCAL_KEY)
  setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls' }))
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => {
  vi.useRealTimers()
  // jsdom has none: the tests that set one take it away again.
  delete (window as { matchMedia?: unknown }).matchMedia
})

describe('the logs of a search', () => {
  it('rise one after another when a new list arrives, the delay capped at the 12th; the marks then come off', async () => {
    await open()
    expect(frames()).toHaveLength(16)
    expect(frames().every((frame) => classOf(frame) === 'pg-rise-item')).toBe(true)
    expect(frames().map((frame) => frame.style.getPropertyValue('--pg-i'))).toEqual([...Array.from({ length: STAGGER_CAP }, (_, i) => String(i)), '11', '11', '11', '11'])
    await pass(MARKS_GONE)
    expect(frames().some(entered)).toBe(false)
  })

  it('the timer reading the same logs again moves nothing: the rows stay as they are drawn, the bars do not grow again', async () => {
    const view = await open()
    everyFive(view)
    await pass(MARKS_GONE)
    const before = within(view).getAllByTestId('sls-log')
    // A log closed by hand, and a value's menu open.
    fireEvent.click(within(before[0]!).getByTestId('sls-log-toggle'))
    fireEvent.click(within(before[1]!).getAllByTestId('sls-value')[0]!)
    expect(screen.getByTestId('sls-value-menu')).toBeTruthy()
    const reads = argsOf('sls_logs').length
    await pass(5000)
    await waitFor(() => expect(argsOf('sls_logs').length).toBeGreaterThan(reads))
    await pass(50)
    const after = within(view).getAllByTestId('sls-log')
    // Not emptied and drawn again: the very same rows, as they were left.
    expect(after).toHaveLength(16)
    expect(after.every((row, i) => row === before[i])).toBe(true)
    expect(within(after[0]!).queryByTestId('sls-log-preview')).not.toBeNull()
    expect(screen.getByTestId('sls-value-menu')).toBeTruthy()
    expect(frames().some(entered)).toBe(false)
    expect(bars().some((bar) => classOf(bar).includes('pg-sls-bar-in'))).toBe(false)
    // Neither the search button nor the list says a read was on: the timer's reads are quiet.
    expect(classOf(within(view).getByTestId('sls-run'))).not.toMatch(/pg-working|pg-done|pg-fail/)
  })

  it('the timer giving a bar fewer, then a bar more again, grows none of them: the range moved on, nothing arrived', async () => {
    let count = 4
    tauri.answer = answerSls({ sls_histogram: (a) => ({ buckets: Array.from({ length: count }, (_, i) => ({ from: (a.from as number) + i * 60, to: (a.from as number) + (i + 1) * 60, count: 30 + i, complete: true })), total: 93, complete: true }) })
    const view = await open()
    everyFive(view)
    await pass(MARKS_GONE)
    for (const n of [3, 4]) {
      count = n
      const reads = argsOf('sls_histogram').length
      await pass(5000)
      await waitFor(() => expect(argsOf('sls_histogram').length).toBeGreaterThan(reads))
      await waitFor(() => expect(bars()).toHaveLength(n))
      expect(bars().some((bar) => classOf(bar).includes('pg-sls-bar-in'))).toBe(false)
    }
  })

  it('the timer reading the same logs again leaves ⌘F where it was: the same match, not found anew', async () => {
    const view = await open()
    fireEvent.keyDown(document, { key: 'f', metaKey: true })
    fireEvent.change(within(await screen.findByTestId('sls-find')).getByTestId('sls-find-input'), { target: { value: 'request 3' } })
    await waitFor(() => expect(screen.getByTestId('sls-find-count').textContent).toBe('1/1'))
    const match = window.getSelection()!.getRangeAt(0)
    everyFive(view)
    const reads = argsOf('sls_logs').length
    await pass(5200)
    expect(argsOf('sls_logs').length).toBeGreaterThan(reads)
    await pass(300)
    expect(window.getSelection()!.getRangeAt(0)).toBe(match)
  })

  it('a log new on a refresh pops in, alone', async () => {
    let extra = 0
    tauri.answer = answerSls({ sls_logs: (a) => ({ ...page(a.offset as number, 16), logs: [...Array.from({ length: extra }, (_, i) => log(900 + i)), ...page(a.offset as number, 16).logs] }) })
    const view = await open()
    everyFive(view)
    await pass(MARKS_GONE)
    extra = 1
    await pass(5000)
    await waitFor(() => expect(within(view).getAllByTestId('sls-log')).toHaveLength(17))
    expect(frames().map(classOf)).toEqual(['pg-item-new', ...Array.from({ length: 16 }, () => '')])
  })

  it('a refresh that brings new logs leaves the others as the owner left them; a menu whose log left the page goes', async () => {
    let extra = 0
    // A page holds 16: a new log on top pushes the last one off.
    tauri.answer = answerSls({ sls_logs: (a) => ({ ...page(a.offset as number, 16), logs: [...Array.from({ length: extra }, (_, i) => log(900 + i)), ...page(a.offset as number, 16).logs].slice(0, 16) }) })
    const view = await open()
    everyFive(view)
    await pass(MARKS_GONE)
    const rows = within(view).getAllByTestId('sls-log')
    // The 4th log closed by hand, and a value's menu open on the 6th.
    fireEvent.click(within(rows[3]!).getByTestId('sls-log-toggle'))
    fireEvent.click(within(rows[5]!).getAllByTestId('sls-value')[0]!)
    expect(screen.getByTestId('sls-value-menu')).toBeTruthy()
    extra = 1
    await pass(5000)
    await waitFor(() => expect(within(view).getAllByTestId('sls-log')[0]!.textContent).toContain('handled request 900'))
    expect(frames().map(classOf)).toEqual(['pg-item-new', ...Array.from({ length: 15 }, () => '')])
    // The same row, still closed; nothing else swapped (only the one closed by hand did); the menu still open.
    expect(rows[3]!.isConnected).toBe(true)
    expect(within(rows[3]!).queryByTestId('sls-log-fields')).toBeNull()
    expect(within(rows[3]!).getByTestId('sls-log-preview')).toBeTruthy()
    expect(view.querySelectorAll('.pg-swap-in')).toHaveLength(1)
    expect(screen.getByTestId('sls-value-menu')).toBeTruthy()
    // A menu on the last log: the next new log pushes that one off the page, and its menu goes with it.
    const rowsNow = within(view).getAllByTestId('sls-log')
    fireEvent.click(within(rowsNow[15]!).getAllByTestId('sls-value')[0]!)
    expect(within(screen.getByTestId('sls-value-menu')).getByTestId('sls-value-menu-value').textContent).toBe('payment')
    extra = 2
    await pass(5000)
    await waitFor(() => expect(within(view).getAllByTestId('sls-log')[1]!.textContent).toContain('handled request 901'))
    expect(screen.queryByTestId('sls-value-menu')).toBeNull()
    expect(within(rows[3]!).queryByTestId('sls-log-fields')).toBeNull()
  })

  it('the timer reads again what ran, not what is being typed: the box and the history are left as they are', async () => {
    const view = await open()
    everyFive(view)
    await pass(MARKS_GONE)
    fireEvent.change(within(view).getByTestId('sls-query'), { target: { value: 'level: ERROR ' } })
    const reads = argsOf('sls_logs').length
    await pass(4000)
    await waitFor(() => expect(argsOf('sls_logs').length).toBeGreaterThan(reads))
    expect(argsOf('sls_logs').at(-1)!.query).toBe('')
    expect(argsOf('sls_histogram').at(-1)!.query).toBe('')
    expect((within(view).getByTestId('sls-query') as HTMLTextAreaElement).value).toBe('level: ERROR ')
    expect(slsLocal().history ?? []).toEqual([])
  })

  it('a stream of new logs (more than rise one by one) is drawn without marks; a log new after it pops in, alone', async () => {
    let from = 0
    tauri.answer = answerSls({ sls_logs: () => page(from, 16) })
    const view = await open()
    everyFive(view)
    await pass(MARKS_GONE)
    from = 100
    await pass(5000)
    await waitFor(() => expect(numbers()).toHaveLength(16))
    await waitFor(() => expect(within(view).getAllByTestId('sls-log')[0]!.textContent).toContain('handled request 100'))
    expect(frames().some(entered)).toBe(false)
    from = 99
    await pass(5000)
    await waitFor(() => expect(within(view).getAllByTestId('sls-log')[0]!.textContent).toContain('handled request 99'))
    expect(frames().map(classOf)).toEqual(['pg-item-new', ...Array.from({ length: 15 }, () => '')])
  })

  it('new logs on every read for a long time: each read\'s new ones pop in, past ten pages of them too', async () => {
    let from = 1000
    tauri.answer = answerSls({ sls_logs: () => page(from, 16) })
    const view = await open()
    everyFive(view)
    await pass(MARKS_GONE)
    // As many new on top each time as rise one by one, 18 times: past ten pages of 20 logs.
    for (let read = 0; read < 18; read += 1) {
      from -= STAGGER_CAP
      await pass(5000)
      await waitFor(() => expect(within(view).getAllByTestId('sls-log')[0]!.textContent).toContain(`handled request ${from}`))
      expect(frames().map(classOf)).toEqual([...Array.from({ length: STAGGER_CAP }, () => 'pg-item-new'), ...Array.from({ length: 16 - STAGGER_CAP }, () => '')])
    }
  })

  it('logs new above the one being read push nothing: it stays where it is on screen; at the top, they simply come in above', async () => {
    let extra = 0
    tauri.answer = answerSls({ sls_logs: (a) => ({ ...page(a.offset as number, 16), logs: [...Array.from({ length: extra }, (_, i) => log(900 + i)), ...page(a.offset as number, 16).logs] }) })
    const view = await open()
    everyFive(view)
    await pass(MARKS_GONE)
    const scroller = within(view).getByTestId('sls-log-scroller')
    let top = 0
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = value } })
    // Each log 40 px high, drawn at its place among the others, moved up by what is scrolled.
    const layout = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const y = this.parentElement?.parentElement === scroller ? [...this.parentElement.children].indexOf(this) * 40 - top : 0
      return { top: y, bottom: y + 40, left: 0, right: 0, width: 0, height: 40, x: 0, y, toJSON: () => ({}) } as DOMRect
    })
    try {
      top = 600
      extra = 3
      await pass(5000)
      await waitFor(() => expect(within(view).getAllByTestId('sls-log')).toHaveLength(19))
      // Three logs of 40 px came above the one being read.
      expect(top).toBe(720)
      top = 0
      extra = 4
      await pass(5000)
      await waitFor(() => expect(within(view).getAllByTestId('sls-log')).toHaveLength(20))
      expect(top).toBe(0)
    } finally {
      layout.mockRestore()
    }
  })

  it('a value\'s menu stays on its value while new logs come in above, at the top of the list too', async () => {
    wantMotion()
    let extra = 0
    tauri.answer = answerSls({ sls_logs: (a) => ({ ...page(a.offset as number, 16), logs: [...Array.from({ length: extra }, (_, i) => log(900 + i)), ...page(a.offset as number, 16).logs] }) })
    const view = await open()
    everyFive(view)
    await pass(MARKS_GONE)
    const scroller = within(view).getByTestId('sls-log-scroller')
    // At the top; `scrolls` false: a list too short to scroll.
    let top = 0
    let scrolls = true
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { if (scrolls) top = value } })
    // Each log 40 px high, drawn at its place among the others, moved up by what is scrolled; what is in a log is where it is.
    const frameOf = (el: HTMLElement): HTMLElement | null => { for (let one: HTMLElement | null = el; one; one = one.parentElement) if (one.parentElement?.parentElement === scroller) return one; return null }
    const layout = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const frame = frameOf(this)
      const y = frame ? [...frame.parentElement!.children].indexOf(frame) * 40 - top : 0
      return { top: y, bottom: y + 40, left: 0, right: 0, width: 0, height: 40, x: 0, y, toJSON: () => ({}) } as DOMRect
    })
    try {
      const value = within(within(view).getAllByTestId('sls-log')[5]!).getAllByTestId('sls-value')[0]!
      fireEvent.click(value)
      const menuTop = (): string => screen.getByTestId('sls-value-menu').style.top
      // Under its value: the 6th log, 200–240 px.
      expect(menuTop()).toBe('244px')
      extra = 1
      await pass(5000)
      await waitFor(() => expect(within(view).getAllByTestId('sls-log')).toHaveLength(17))
      // The new log came in above, out of the way: the value is where it was, and its menu on it.
      expect(top).toBe(40)
      expect(value.getBoundingClientRect().top).toBe(200)
      expect(menuTop()).toBe('244px')
      // A list that cannot scroll: the value is pushed down, and the menu follows it.
      scrolls = false
      extra = 2
      await pass(5000)
      await waitFor(() => expect(within(view).getAllByTestId('sls-log')).toHaveLength(18))
      expect(value.getBoundingClientRect().top).toBe(240)
      await waitFor(() => expect(menuTop()).toBe('284px'))
      // Its log pushed off the page: the menu fades out where it was, not where a value no longer on the page would be.
      const off = held<unknown>()
      tauri.answer = answerSls({ sls_logs: () => off.promise })
      await pass(5000)
      await act(async () => { off.give(page(200, 16)) })
      await waitFor(() => expect(classOf(screen.getByTestId('sls-value-menu'))).toContain('pg-leave'))
      expect(menuTop()).toBe('284px')
    } finally {
      layout.mockRestore()
    }
  })

  it('the timer reads again the page shown: the owner stays on it, and a read that failed leaves it drawn under its own number', async () => {
    const view = await open()
    await pass(MARKS_GONE)
    fireEvent.click(within(view).getByTestId('sls-page-2'))
    await waitFor(() => expect(numbers()[0]).toBe('21'))
    everyFive(view)
    await pass(MARKS_GONE)
    const rows = within(view).getAllByTestId('sls-log')
    const reads = argsOf('sls_logs').length
    await pass(5000 - MARKS_GONE + 100)
    await waitFor(() => expect(argsOf('sls_logs').length).toBeGreaterThan(reads))
    expect(argsOf('sls_logs').at(-1)).toMatchObject({ offset: 20, line: 20 })
    await pass(50)
    // The same page read again: the same rows, nothing rising, still page 2.
    expect(numbers()[0]).toBe('21')
    expect(within(view).getAllByTestId('sls-log').every((row, i) => row === rows[i])).toBe(true)
    expect(frames().some(entered)).toBe(false)
    expect(within(view).getByTestId('sls-page-2').getAttribute('aria-current')).toBe('page')
    tauri.answer = answerSls({ sls_logs: () => { throw opsError('TOO_FREQUENT', 'Too many queries') } })
    await pass(5000)
    await within(view).findByTestId('sls-problem')
    expect(numbers()[0]).toBe('21')
    expect(within(view).getByTestId('sls-page-2').getAttribute('aria-current')).toBe('page')
    expect(within(view).getByTestId('sls-page-1').getAttribute('aria-current')).toBeNull()
  })

  it('another page is a new list: what is shown stays, paler, until it is here; then it rises from its own first number', async () => {
    const view = await open()
    await pass(MARKS_GONE)
    const next = held<unknown>()
    tauri.answer = answerSls({ sls_logs: () => next.promise })
    fireEvent.click(within(view).getByTestId('sls-page-2'))
    // The page's number carries the read; the list does not empty.
    expect(classOf(within(view).getByTestId('sls-page-2'))).toContain('pg-working')
    expect(numbers()[0]).toBe('1')
    expect(classOf(screen.getAllByTestId('sls-log-scroller').find((one) => view.contains(one))!.firstElementChild)).toContain('opacity-60')
    expect(frames().some(entered)).toBe(false)
    await act(async () => { next.give(page(20, 16)) })
    await waitFor(() => expect(numbers()[0]).toBe('21'))
    expect(frames().every((frame) => classOf(frame) === 'pg-rise-item')).toBe(true)
    expect(classOf(within(view).getByTestId('sls-page-2'))).toContain('pg-done')
    expect(classOf(within(view).getByTestId('sls-run'))).not.toContain('pg-working')
  })

  it('the first look reads quietly: its rows rise, its button shows nothing', async () => {
    const first = held<unknown>()
    tauri.answer = answerSls({ sls_logs: () => first.promise })
    render(<OpsModule active />)
    fireEvent.click((await screen.findAllByTestId('sls-logstore')).find((one) => one.textContent === 'payment-service-prod')!)
    await waitFor(() => expect(argsOf('sls_logs')).toHaveLength(1))
    const view = shownView()
    expect(classOf(within(view).getByTestId('sls-run'))).not.toContain('pg-working')
    await act(async () => { first.give(page(0, 16)) })
    await waitFor(() => expect(frames()).toHaveLength(16))
    expect(frames().every((frame) => classOf(frame) === 'pg-rise-item')).toBe(true)
    expect(classOf(within(view).getByTestId('sls-run'))).not.toMatch(/pg-working|pg-done|pg-fail/)
  })

  it('a log opened or closed by hand swaps what it shows; a long value unfolded fades its rest in after the same first lines', async () => {
    const long = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n')
    tauri.answer = answerSls({ sls_logs: (a) => { const one = page(a.offset as number, 16); one.logs[1] = log(1, { fields: { content: long } }); return one } })
    const view = await open()
    await pass(MARKS_GONE)
    // A log first drawn does not swap: its list rose.
    expect(view.querySelectorAll('.pg-swap-in')).toHaveLength(0)
    const row = within(view).getAllByTestId('sls-log')[0]!
    fireEvent.click(within(row).getByTestId('sls-log-toggle'))
    expect(classOf(within(row).getByTestId('sls-log-preview'))).toContain('pg-swap-in')
    expect(view.querySelectorAll('.pg-swap-in')).toHaveLength(1)
    fireEvent.click(within(row).getByTestId('sls-log-toggle'))
    expect(classOf(within(row).getByTestId('sls-log-fields'))).toContain('pg-swap-in')
    // The long value keeps the text node of its first lines (⌘F marks it in place); the rest fades in after it.
    const value = within(within(view).getAllByTestId('sls-log')[1]!).getByTestId('sls-value')
    const head = value.firstChild
    expect(value.querySelector('.pg-message-in')).toBeNull()
    fireEvent.click(within(within(view).getAllByTestId('sls-log')[1]!).getByTestId('sls-unfold'))
    expect(value.firstChild).toBe(head)
    expect(classOf(value.lastElementChild)).toContain('pg-message-in')
    expect(value.textContent).toBe(long)
  })

  it('no log at all: the words saying so arrive as the list would', async () => {
    tauri.answer = answerSls({ sls_logs: () => page(0, 0) })
    render(<OpsModule active />)
    fireEvent.click((await screen.findAllByTestId('sls-logstore'))[0]!)
    const none = await screen.findByTestId('sls-logs-empty')
    expect(classOf(none.parentElement)).toBe('pg-rise-item')
    await pass(MARKS_GONE)
    expect(entered(screen.getByTestId('sls-logs-empty').parentElement)).toBe(false)
  })
})

describe('running a search', () => {
  it('the button carries a light while it is read, then settles; the bars of the new search grow from the left', async () => {
    const view = await open()
    await pass(MARKS_GONE)
    const logs = held<unknown>()
    tauri.answer = answerSls({ sls_logs: () => logs.promise })
    fireEvent.click(within(view).getByTestId('sls-run'))
    expect(classOf(within(view).getByTestId('sls-run'))).toContain('pg-working')
    await act(async () => { logs.give(page(0, 16)) })
    await waitFor(() => expect(classOf(within(view).getByTestId('sls-run'))).toContain('pg-done'))
    expect(frames().every((frame) => classOf(frame) === 'pg-rise-item')).toBe(true)
    expect(bars().every((bar) => classOf(bar).includes('pg-sls-bar-in'))).toBe(true)
    // Three bars over a row's twelve steps.
    expect(bars().map((bar) => (bar as HTMLElement).style.getPropertyValue('--pg-i'))).toEqual(['0', '4', '8'])
    await pass(MARKS_GONE)
    expect(classOf(within(view).getByTestId('sls-run'))).not.toMatch(/pg-working|pg-done|pg-fail/)
    expect(bars().some((bar) => classOf(bar).includes('pg-sls-bar-in'))).toBe(false)
  })

  it('a search that failed shakes the button, and what went wrong arrives', async () => {
    const view = await open()
    tauri.answer = answerSls({ sls_logs: () => { throw opsError('QUERY_ERROR', 'The query is not valid') } })
    fireEvent.click(within(view).getByTestId('sls-run'))
    await waitFor(() => expect(classOf(within(view).getByTestId('sls-run'))).toContain('pg-fail'))
    expect(classOf((await within(view).findByTestId('sls-problem')).parentElement)).toBe('pg-rise-item')
  })

  it('the timer meeting the same problem again moves nothing: the logs and bars shown stay, and what went wrong stays said', async () => {
    const view = await open()
    everyFive(view)
    await pass(MARKS_GONE)
    const rows = within(view).getAllByTestId('sls-log')
    const shownBars = bars()
    // Answers that take a moment, as they do over IPC and the network.
    const refused = async (): Promise<never> => { await new Promise((resolve) => setTimeout(resolve, 300)); throw opsError('TOO_FREQUENT', 'Too many queries') }
    tauri.answer = answerSls({ sls_logs: refused, sls_histogram: refused })
    // The first tick (at 5 s) and its answer.
    await pass(5000 - MARKS_GONE + 400)
    expect(classOf(within(view).getByTestId('sls-problem').parentElement)).toBe('pg-rise-item')
    // What was shown stays: the same rows, the same bars, the same count.
    expect(within(view).getAllByTestId('sls-log').every((row, i) => row === rows[i])).toBe(true)
    expect(bars().every((bar, i) => bar === shownBars[i])).toBe(true)
    expect(within(view).getByTestId('sls-total').textContent).toContain('93')
    await pass(MARKS_GONE)
    expect(classOf(within(view).getByTestId('sls-problem').parentElement)).toBe('')
    // The next tick's read is on its way: the problem is still said, nothing says it is loading.
    const reads = argsOf('sls_logs').length
    await pass(10_000 - 5400 - MARKS_GONE + 100)
    expect(argsOf('sls_logs').length).toBeGreaterThan(reads)
    expect(within(view).getByTestId('sls-problem').textContent).toContain('Too many queries')
    expect(within(view).getByTestId('sls-log-scroller').textContent).not.toContain('Loading')
    expect(within(view).getByTestId('sls-histogram').textContent).not.toContain('Loading')
    // Its answer, the same problem: nothing rises again, and the rows are still the ones drawn.
    await pass(400)
    expect(classOf(within(view).getByTestId('sls-problem').parentElement)).toBe('')
    expect(within(view).getAllByTestId('sls-log').every((row, i) => row === rows[i])).toBe(true)
    // Quiet on the button too: the timer's reads are not the owner's.
    expect(classOf(within(view).getByTestId('sls-run'))).not.toMatch(/pg-working|pg-done|pg-fail/)
    // A read that works again takes the problem away.
    tauri.answer = answerSls()
    await pass(5000)
    await waitFor(() => expect(within(view).queryByTestId('sls-problem')).toBeNull())
  })

  it('a search pressed again after a problem keeps the problem said while it is read; the same problem again does not rise again', async () => {
    const view = await open()
    const refused = held<unknown>()
    tauri.answer = answerSls({ sls_logs: () => { throw opsError('QUERY_ERROR', 'The query is not valid') } })
    fireEvent.click(within(view).getByTestId('sls-run'))
    await within(view).findByTestId('sls-problem')
    await pass(MARKS_GONE)
    tauri.answer = answerSls({ sls_logs: () => refused.promise })
    fireEvent.click(within(view).getByTestId('sls-run'))
    expect(within(view).getByTestId('sls-problem')).toBeTruthy()
    expect(within(view).getByTestId('sls-log-scroller').textContent).not.toContain('Loading')
    expect(classOf(within(view).getByTestId('sls-run'))).toContain('pg-working')
    await act(async () => { refused.refuse(opsError('QUERY_ERROR', 'The query is not valid')) })
    await waitFor(() => expect(classOf(within(view).getByTestId('sls-run'))).toContain('pg-fail'))
    expect(classOf(within(view).getByTestId('sls-problem').parentElement)).toBe('')
  })

  it('the timer waits for a read still on its way: the owner\'s search is not replaced, and settles when it is here', async () => {
    const view = await open()
    everyFive(view)
    await pass(MARKS_GONE)
    const slow = held<unknown>()
    tauri.answer = answerSls({ sls_logs: () => slow.promise })
    fireEvent.click(within(view).getByTestId('sls-run'))
    const reads = argsOf('sls_logs').length
    // A tick falls while the search is read.
    await pass(5000)
    expect(argsOf('sls_logs')).toHaveLength(reads)
    expect(classOf(within(view).getByTestId('sls-run'))).toContain('pg-working')
    await act(async () => { slow.give(page(0, 16)) })
    await waitFor(() => expect(classOf(within(view).getByTestId('sls-run'))).toContain('pg-done'))
  })

  it('the order and the page size carry their read on what was pressed, then settle or shake', async () => {
    const view = await open()
    await pass(MARKS_GONE)
    const sorted = held<unknown>()
    tauri.answer = answerSls({ sls_logs: () => sorted.promise })
    fireEvent.click(within(view).getByTestId('sls-sort'))
    expect(classOf(within(view).getByTestId('sls-sort'))).toContain('pg-working')
    expect(classOf(within(view).getByTestId('sls-page-1'))).not.toContain('pg-working')
    await act(async () => { sorted.give(page(0, 16)) })
    await waitFor(() => expect(classOf(within(view).getByTestId('sls-sort'))).toContain('pg-done'))
    const sized = held<unknown>()
    tauri.answer = answerSls({ sls_logs: () => sized.promise })
    fireEvent.change(within(view).getByTestId('sls-per-page'), { target: { value: '50' } })
    expect(classOf(within(view).getByTestId('sls-per-page-frame'))).toContain('pg-working')
    expect(classOf(within(view).getByTestId('sls-page-1'))).not.toContain('pg-working')
    await act(async () => { sized.refuse(opsError('NETWORK_ERROR', 'SLS could not be reached')) })
    await waitFor(() => expect(classOf(within(view).getByTestId('sls-per-page-frame'))).toContain('pg-fail'))
  })

  it('while a search is read its bars are paler, as its logs are; the count under the logs rolls in with the one above', async () => {
    const view = await open()
    expect(classOf(within(view).getByTestId('sls-count'))).toContain('pg-tick')
    await pass(MARKS_GONE)
    expect(classOf(within(view).getByTestId('sls-count'))).not.toContain('pg-tick')
    const counts = held<unknown>()
    tauri.answer = answerSls({ sls_histogram: () => counts.promise })
    fireEvent.click(within(view).getByTestId('sls-run'))
    const barsRow = (): Element => within(view).getAllByTestId('sls-bar')[0]!.parentElement!
    expect(classOf(barsRow())).toContain('opacity-60')
    await act(async () => { counts.give({ ...(answerSls()('sls_histogram', { args: argsOf('sls_histogram').at(-1)! }) as object), total: 120 }) })
    await waitFor(() => expect(within(view).getByTestId('sls-count').textContent).toContain('120'))
    expect(classOf(barsRow())).not.toContain('opacity-60')
    expect(classOf(within(view).getByTestId('sls-count'))).toContain('pg-tick')
  })

  it('the count rolls in when it changes; the timer\'s same count moves nothing', async () => {
    let total = 93
    tauri.answer = answerSls({ sls_histogram: (a) => ({ ...(answerSls()('sls_histogram', { args: a }) as object), total }) })
    const view = await open()
    expect(classOf(within(view).getByTestId('sls-total'))).toContain('pg-tick')
    everyFive(view)
    await pass(MARKS_GONE)
    expect(classOf(within(view).getByTestId('sls-total'))).not.toContain('pg-tick')
    const reads = argsOf('sls_histogram').length
    await pass(4200)
    expect(argsOf('sls_histogram').length).toBeGreaterThan(reads)
    expect(classOf(within(view).getByTestId('sls-total'))).not.toContain('pg-tick')
    total = 120
    await pass(5000)
    expect(within(view).getByTestId('sls-total').textContent).toContain('120')
    expect(classOf(within(view).getByTestId('sls-total'))).toContain('pg-tick')
  })
})

describe('kept with the tab', () => {
  it('a tab comes back scrolled where it was left, finding what it was finding (simply there); another page starts at its top', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls', sls: { cases: [{ id: 'c1', name: 'x', tabs: [{ id: 'ta', project: 'demo-prod-logs', logstore: 'payment-service-prod', scroll: 500, find: 'request 3' }], active: 'ta' }] } }))
    const first = held<unknown>()
    tauri.answer = answerSls({ sls_logs: () => first.promise })
    render(<OpsModule active />)
    const scroller = await screen.findByTestId('sls-log-scroller')
    let top = 0
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = value } })
    await act(async () => { first.give(page(0, 16)) })
    await waitFor(() => expect(frames()).toHaveLength(16))
    expect(top).toBe(500)
    expect((screen.getByTestId('sls-find-input') as HTMLInputElement).value).toBe('request 3')
    expect(classOf(screen.getByTestId('sls-find'))).not.toContain('pg-ly-open')
    // Read for the first time, the page fades in when its projects are here; the view drawn with it does not fade again.
    expect(classOf(screen.getByTestId('sls-pane'))).toContain('pg-message-in')
    expect(classOf(shownView())).not.toContain('pg-message-in')
    tauri.answer = answerSls()
    fireEvent.click(screen.getByTestId('sls-page-2'))
    await waitFor(() => expect(numbers()[0]).toBe('21'))
    expect(top).toBe(0)
  })
})

describe('the logstores', () => {
  it('rise when first shown; one just starred pops in up top; the find box hiding and showing them moves nothing', async () => {
    render(<OpsModule active />)
    await screen.findAllByTestId('sls-logstore')
    const items = (): HTMLElement[] => screen.getAllByTestId('sls-logstore').map((one) => one.parentElement!)
    expect(items().every((item) => classOf(item).includes('pg-rise-item'))).toBe(true)
    expect(items().map((item) => item.style.getPropertyValue('--pg-i'))).toEqual(['0', '1', '2'])
    await pass(MARKS_GONE)
    expect(items().some(entered)).toBe(false)
    fireEvent.click(screen.getAllByTestId('sls-logstore-star')[2]!)
    const starred = within(screen.getByTestId('sls-logstores-favourites')).getByTestId('sls-logstore').parentElement!
    expect(classOf(starred)).toContain('pg-item-new')
    // The first favourite brings its heading with it.
    const group = (): Element => screen.getByTestId('sls-logstores-favourites').parentElement!
    expect(classOf(group())).toContain('pg-rise-item')
    // Among all of them it does not move: it was there.
    expect(items().filter(entered)).toEqual([starred])
    await pass(MARKS_GONE)
    fireEvent.change(screen.getByTestId('sls-logstores-find'), { target: { value: 'api' } })
    fireEvent.change(screen.getByTestId('sls-logstores-find'), { target: { value: '' } })
    expect(items()).toHaveLength(4)
    expect(items().some(entered)).toBe(false)
    expect(classOf(group())).toBe('')
  })

  it('one starred again pops in again up top', async () => {
    render(<OpsModule active />)
    await screen.findAllByTestId('sls-logstore')
    await pass(MARKS_GONE)
    const favourite = (): HTMLElement | null => screen.queryByTestId('sls-logstores-favourites')?.querySelector<HTMLElement>('[data-testid="sls-logstore"]')?.parentElement ?? null
    fireEvent.click(screen.getAllByTestId('sls-logstore-star')[2]!)
    expect(classOf(favourite())).toContain('pg-item-new')
    await pass(MARKS_GONE)
    fireEvent.click(within(screen.getByTestId('sls-logstores-favourites')).getByTestId('sls-logstore-star'))
    expect(favourite()).toBeNull()
    await pass(MARKS_GONE)
    fireEvent.click(screen.getAllByTestId('sls-logstore-star')[2]!)
    expect(favourite()!.textContent).toBe('risk-engine-prod')
    expect(classOf(favourite())).toContain('pg-item-new')
  })

  it('back after a problem stood in for them, they rise again one after another, as on first sight', async () => {
    // Kept from before: the list is there at once, and the read behind it fails.
    const names = ['api-gateway-prod', 'payment-service-prod', 'risk-engine-prod']
    keep(`sls:stores:${SETTINGS.endpoint}:${SETTINGS.defaultProject}`, names)
    const behind = held<unknown>()
    let reads = 0
    tauri.answer = answerSls({ sls_logstores: () => (++reads === 1 ? behind.promise : { total: 3, logstores: names }) })
    render(<OpsModule active />)
    const items = (): HTMLElement[] => screen.getAllByTestId('sls-logstore').map((one) => one.parentElement!)
    await waitFor(() => expect(items()).toHaveLength(3))
    await pass(MARKS_GONE)
    await act(async () => { behind.refuse(opsError('UNREACHABLE', 'SLS did not answer.')) })
    const note = await within(screen.getByTestId('sls-logstores')).findByText('SLS did not answer.')
    expect(screen.queryAllByTestId('sls-logstore')).toHaveLength(0)
    fireEvent.click(within(note.closest<HTMLElement>('[role="alert"]')!).getByRole('button', { name: EN['ops.common.retry'] }))
    await waitFor(() => expect(items()).toHaveLength(3))
    expect(items().map((item) => [classOf(item).includes('pg-rise-item'), item.style.getPropertyValue('--pg-i')])).toEqual([[true, '0'], [true, '1'], [true, '2']])
    // The read behind them gives the same: nothing moves again.
    await waitFor(() => expect(argsOf('sls_logstores')).toHaveLength(2))
    await pass(MARKS_GONE)
    expect(items().some(entered)).toBe(false)
  })
})

describe('tabs', () => {
  it('a tab just opened pops in and its view fades in; a kept tab shown again is the same view, and nothing in it plays again', async () => {
    const first = await open()
    // Opened in place of the pick scene, it fades in (opacity only: its menus and sheets stay where they are) ...
    expect(classOf(first)).toContain('pg-message-in')
    await pass(MARKS_GONE)
    // ... and the fade is taken off once played, so coming back to Ops plays nothing again.
    expect(classOf(first)).not.toContain('pg-message-in')
    const kept = within(first).getAllByTestId('sls-log')
    fireEvent.click(screen.getAllByTestId('sls-logstore').find((one) => one.textContent === 'risk-engine-prod')!)
    await waitFor(() => expect(screen.getAllByTestId('sls-tab')).toHaveLength(2))
    expect(screen.getAllByTestId('sls-tab-cell').map(classOf).map((names) => names.includes('pg-item-new'))).toEqual([false, true])
    await waitFor(() => expect(shownView()).not.toBe(first))
    // A tab opened later takes the shown one's place the same way.
    expect(classOf(shownView())).toContain('pg-message-in')
    fireEvent.click(screen.getAllByTestId('sls-tab')[0]!)
    expect(shownView()).toBe(first)
    expect(within(first).getAllByTestId('sls-log').every((row, i) => row === kept[i])).toBe(true)
    expect(frames().some(entered)).toBe(false)
    // At most a quick fade of the view, opacity only, and then it is off again.
    expect(classOf(first)).toContain('pg-message-in')
    await pass(MARKS_GONE)
    expect(classOf(first)).not.toContain('pg-message-in')
  })

  it('the tab mark moves once when a tab closes: it waits for the closed chip to go, and slides only to another tab shown', async () => {
    wantMotion()
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls', sls: { cases: [{ id: 'c1', name: 'x', tabs: ['a', 'bb', 'ccc'].map((name) => ({ id: `t${name}`, name, project: 'demo-prod-logs', logstore: 'payment-service-prod' })), active: 'tbb' }] } }))
    // A chip is 50 px a letter of its name, drawn after the chips before it.
    const chip = (el: HTMLElement): boolean => el.tagName === 'DIV' && el.parentElement?.getAttribute('data-testid') === 'sls-tabs'
    const widthOf = (el: HTMLElement): number => (el.textContent?.length ?? 0) * 50
    const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')!
    const left = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetLeft')!
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get(this: HTMLElement) { return chip(this) ? widthOf(this) : 0 } })
    Object.defineProperty(HTMLElement.prototype, 'offsetLeft', { configurable: true, get(this: HTMLElement) {
      if (!chip(this)) return 0
      const before = [...this.parentElement!.children].slice(0, [...this.parentElement!.children].indexOf(this))
      return before.filter((one) => chip(one as HTMLElement)).reduce((sum, one) => sum + widthOf(one as HTMLElement), 0)
    } })
    try {
      render(<OpsModule active />)
      const mark = (): HTMLElement => screen.getByTestId('sls-tab-mark')
      await waitFor(() => expect(mark().style.transform).toBe('translateX(50px) scaleX(100)'))
      expect(classOf(mark())).not.toContain('pg-ly-slide')
      // Closing the tab shown: while its chip fades the mark stays; then it slides once, to the next tab in its place.
      fireEvent.click(within(screen.getAllByTestId('sls-tab-cell')[1]!).getByTestId('sls-tab-close'))
      expect(screen.getByTestId('sls-tabs').querySelectorAll('.pg-leave')).toHaveLength(1)
      expect(mark().style.transform).toBe('translateX(50px) scaleX(100)')
      await pass(200)
      expect(mark().style.transform).toBe('translateX(50px) scaleX(150)')
      expect(classOf(mark())).toContain('pg-ly-slide')
      // Closing a tab before the one shown: the shown one moves, and the mark moves with it, without sliding after it.
      fireEvent.click(within(screen.getAllByTestId('sls-tab-cell')[0]!).getByTestId('sls-tab-close'))
      expect(mark().style.transform).toBe('translateX(50px) scaleX(150)')
      await pass(200)
      expect(mark().style.transform).toBe('translateX(0px) scaleX(150)')
      expect(classOf(mark())).not.toContain('pg-ly-slide')
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', width)
      Object.defineProperty(HTMLElement.prototype, 'offsetLeft', left)
    }
  })

  it('a tab pinned or unpinned pops in where it lands', async () => {
    await open()
    fireEvent.click(screen.getAllByTestId('sls-logstore').find((one) => one.textContent === 'risk-engine-prod')!)
    await waitFor(() => expect(screen.getAllByTestId('sls-tab-cell')).toHaveLength(2))
    await pass(MARKS_GONE)
    fireEvent.contextMenu(screen.getAllByTestId('sls-tab-cell')[1]!, { clientX: 10, clientY: 10 })
    fireEvent.click(within(screen.getByTestId('sls-tab-menu')).getByTestId('sls-tab-menu-pin'))
    const cells = screen.getAllByTestId('sls-tab-cell')
    expect(cells[0]!.getAttribute('data-pinned')).toBe('true')
    expect(cells.map((cell) => classOf(cell).includes('pg-item-new'))).toEqual([true, false])
    await pass(MARKS_GONE)
    expect(screen.getAllByTestId('sls-tab-cell').some((cell) => classOf(cell).includes('pg-item-new'))).toBe(false)
  })

  it('the tab shortcuts wait while a dialog is open: no tab changes or closes under it, no find box opens', async () => {
    await open()
    fireEvent.click(screen.getAllByTestId('sls-logstore').find((one) => one.textContent === 'risk-engine-prod')!)
    await waitFor(() => expect(screen.getAllByTestId('sls-tab')).toHaveLength(2))
    fireEvent.click(within(shownView()).getByTestId('sls-time'))
    expect(screen.getByTestId('sls-time-panel')).toBeTruthy()
    fireEvent.keyDown(document, { key: '1', metaKey: true })
    expect(screen.getAllByTestId('sls-tab')[1]!.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(document, { key: 'w', metaKey: true })
    expect(screen.getAllByTestId('sls-tab')).toHaveLength(2)
    fireEvent.keyDown(document, { key: 'f', metaKey: true })
    expect(screen.queryByTestId('sls-find')).toBeNull()
    expect(screen.getByTestId('sls-time-panel')).toBeTruthy()
  })

  it('the shortcuts wait only for a dialog on screen: one left open where the app hid it, or fading out, stops nothing', async () => {
    await open()
    // As Client's package column is in the module the app hid, a sheet left open in an Ops page kept out of sight, a
    // hidden tab's dialog, and one fading out.
    const elsewhere = document.createElement('div')
    elsewhere.innerHTML = ['class="hidden"', 'data-shown="false"', 'hidden', 'inert'].map((how) => `<div ${how}><section role="dialog" aria-modal="true"></section></div>`).join('')
    document.body.appendChild(elsewhere)
    try {
      const palette = 'Search the logstores of every project'
      fireEvent.keyDown(document, { key: 'k', metaKey: true })
      expect(await screen.findByLabelText(palette)).toBeTruthy()
      // The palette is on screen: ⌘F waits for it.
      fireEvent.keyDown(document, { key: 'f', metaKey: true })
      expect(screen.queryByTestId('sls-find')).toBeNull()
      fireEvent.keyDown(screen.getByLabelText(palette), { key: 'Escape' })
      await waitFor(() => expect(screen.queryByLabelText(palette)).toBeNull())
      fireEvent.keyDown(document, { key: 'f', metaKey: true })
      expect(await screen.findByTestId('sls-find')).toBeTruthy()
    } finally {
      elsewhere.remove()
    }
  })

  it('a tab reading out of sight marks nothing: shown again, its new logs are simply there', async () => {
    const first = await open()
    const logs = held<unknown>()
    tauri.answer = answerSls({ sls_logs: (a) => (a.logstore === 'payment-service-prod' ? logs.promise : page(a.offset as number, 16)) })
    fireEvent.click(within(first).getByTestId('sls-run'))
    fireEvent.click(screen.getAllByTestId('sls-logstore').find((one) => one.textContent === 'risk-engine-prod')!)
    await waitFor(() => expect(shownView()).not.toBe(first))
    await act(async () => { logs.give(page(40, 16)) })
    fireEvent.click(screen.getAllByTestId('sls-tab')[0]!)
    await waitFor(() => expect(within(first).getAllByTestId('sls-log-n')[0]!.textContent).toBe('1'))
    expect(shownView()).toBe(first)
    expect(within(first).getAllByTestId('sls-log')[0]!.textContent).toContain('handled request 40')
    expect(frames().some(entered)).toBe(false)
  })

  it('the count of new logs rolls in once when it changes, as a changed number does', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls', sls: { cases: [{ id: 'c1', name: 'x', tabs: [{ id: 'ta', project: 'demo-prod-logs', logstore: 'payment-service-prod', notify: true }, { id: 'tb', project: 'demo-prod-logs', logstore: 'api-gateway-prod' }], active: 'tb' }] } }))
    render(<OpsModule active />)
    await waitFor(() => expect(argsOf('sls_logs').length).toBe(1))
    await pass(WATCH_MS + 100)
    const badge = await screen.findByTestId('sls-tab-fresh')
    expect(classOf(badge)).toContain('pg-tick')
    await pass(MARKS_GONE)
    expect(classOf(screen.getByTestId('sls-tab-fresh'))).not.toContain('pg-tick')
    // Counted again a minute later, the same: nothing moves.
    const counts = argsOf('sls_histogram').length
    await pass(WATCH_MS - MARKS_GONE)
    expect(argsOf('sls_histogram').length).toBeGreaterThan(counts)
    expect(classOf(screen.getByTestId('sls-tab-fresh'))).not.toContain('pg-tick')
  })
})

describe('what closes fades out', () => {
  it('a value\'s menu stays a moment, not clicked or focused, then goes', async () => {
    wantMotion()
    const view = await open()
    fireEvent.click(within(within(view).getAllByTestId('sls-log')[0]!).getAllByTestId('sls-value')[0]!)
    const menu = screen.getByTestId('sls-value-menu')
    expect(classOf(menu)).not.toContain('pg-leave')
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(classOf(screen.getByTestId('sls-value-menu'))).toContain('pg-leave')
    expect(screen.getByTestId('sls-value-menu').hasAttribute('inert')).toBe(true)
    // A second close while it leaves changes nothing.
    fireEvent.mouseDown(document.body)
    await pass(200)
    expect(screen.queryByTestId('sls-value-menu')).toBeNull()
  })

  it('a closed tab\'s chip, the tab menu, the palette and the find box leave the same way', async () => {
    wantMotion()
    const view = await open()
    fireEvent.click(screen.getAllByTestId('sls-logstore').find((one) => one.textContent === 'risk-engine-prod')!)
    await waitFor(() => expect(screen.getAllByTestId('sls-tab-cell')).toHaveLength(2))
    // The tab menu.
    fireEvent.contextMenu(screen.getAllByTestId('sls-tab-cell')[0]!, { clientX: 10, clientY: 10 })
    fireEvent.click(within(screen.getByTestId('sls-tab-menu')).getByTestId('sls-tab-menu-close'))
    expect(classOf(screen.getByTestId('sls-tab-menu'))).toContain('pg-leave')
    // The closed tab: no longer a tab, its chip still drawn, leaving.
    expect(screen.getAllByTestId('sls-tab-cell')).toHaveLength(1)
    const strip = screen.getByTestId('sls-tabs')
    expect(strip.querySelectorAll('.pg-leave')).toHaveLength(1)
    expect(strip.querySelector('.pg-leave')!.hasAttribute('inert')).toBe(true)
    await pass(200)
    expect(strip.querySelectorAll('.pg-leave')).toHaveLength(0)
    expect(screen.queryByTestId('sls-tab-menu')).toBeNull()
    expect(view.isConnected).toBe(false)
    // The palette.
    fireEvent.keyDown(document, { key: 'k', metaKey: true })
    const input = await screen.findByLabelText('Search the logstores of every project')
    fireEvent.keyDown(input, { key: 'Escape' })
    // A fade only: a frame that moved would carry the finder's own fixed scrim and dialog with it.
    const frame = screen.getByLabelText('Search the logstores of every project').closest('.pg-sls-fade-out')
    expect(frame).not.toBeNull()
    expect(classOf(frame)).not.toContain('pg-leave')
    await pass(200)
    expect(screen.queryByLabelText('Search the logstores of every project')).toBeNull()
    // The find box: opened by hand it slides in; closed it fades out.
    fireEvent.keyDown(document, { key: 'f', metaKey: true })
    const find = await screen.findByTestId('sls-find')
    expect(classOf(find)).toContain('pg-ly-open')
    fireEvent.keyDown(within(find).getByTestId('sls-find-input'), { key: 'Escape' })
    expect(classOf(screen.getByTestId('sls-find'))).toContain('pg-leave')
    await pass(200)
    expect(screen.queryByTestId('sls-find')).toBeNull()
  })

  it('the time picker is a sheet in the middle that rises and fades out; the case menu drops from its chip and fades out', async () => {
    wantMotion()
    const view = await open()
    const trigger = within(view).getByTestId('sls-time')
    trigger.focus()
    fireEvent.click(trigger)
    const dialog = within(screen.getByTestId('sls-time-panel')).getByRole('dialog')
    expect(classOf(dialog)).toContain('pg-sheet-in')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(classOf(dialog)).toContain('pg-leave')
    expect(screen.getByTestId('sls-time-panel').hasAttribute('inert')).toBe(true)
    await pass(200)
    expect(screen.queryByTestId('sls-time-panel')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    fireEvent.click(screen.getByTestId('sls-case'))
    expect(classOf(screen.getByTestId('sls-case-panel'))).toMatch(/pg-ly-open.*origin-top-left|origin-top-left.*pg-ly-open/)
    // What scrolls is inside the panel that moves, not the panel itself.
    expect(classOf(screen.getByTestId('sls-case-panel'))).toContain('overflow-hidden')
    expect(classOf(screen.getByTestId('sls-case-panel').firstElementChild)).toContain('overflow-y-auto')
    fireEvent.click(screen.getByTestId('sls-case'))
    expect(classOf(screen.getByTestId('sls-case-panel'))).toContain('pg-leave')
    await pass(200)
    expect(screen.queryByTestId('sls-case-panel')).toBeNull()
  })
})

describe('in the time dialog and the saved queries', () => {
  it('a typed time that is wrong says so as it arrives; another month\'s days fade in at each step', async () => {
    const view = await open()
    fireEvent.click(within(view).getByTestId('sls-time'))
    fireEvent.change(screen.getByTestId('sls-time-from'), { target: { value: '2026-11-26 10:2' } })
    expect(classOf(screen.getByTestId('sls-time-typed-bad'))).toContain('pg-rise-item')
    const days = (): string => classOf(screen.getByTestId('sls-time-days'))
    expect(days()).not.toMatch(/pg-route-[ab]/)
    fireEvent.click(screen.getByLabelText('Previous month'))
    expect(days()).toContain('pg-route-a')
    fireEvent.click(screen.getByLabelText('Next month'))
    expect(days()).toContain('pg-route-b')
  })

  it('a query saved again pops in on top; the one saved before stays still', async () => {
    const view = await open()
    fireEvent.click(within(view).getByTestId('sls-saved'))
    const save = (): void => { fireEvent.change(screen.getByTestId('sls-saved-name'), { target: { value: 'errors' } }); fireEvent.click(screen.getByTestId('sls-saved-save')) }
    save()
    await pass(MARKS_GONE)
    save()
    expect(screen.getAllByTestId('sls-saved-item').map((item) => classOf(item).includes('pg-item-new'))).toEqual([true, false])
  })
})

describe('the logs around one', () => {
  it('open in a sheet in the middle of the page, never at its right edge; lines rise, lines read further pop in, the button carries the read', async () => {
    wantMotion()
    let back = 1
    tauri.answer = answerSls({ sls_context: () => ({ logs: Array.from({ length: back + 2 }, (_, i) => ({ ...log(50 + i), index: i - back })), backLines: back, forwardLines: 1, complete: true }) })
    const view = await open()
    const opener = within(view).getAllByTestId('sls-log-context')[2]!
    opener.focus()
    fireEvent.click(opener)
    const sheet = await screen.findByTestId('sls-context')
    expect(sheet.getAttribute('role')).toBe('dialog')
    expect(classOf(sheet)).toContain('pg-sheet-in')
    expect(classOf(sheet)).not.toMatch(/\bright-0\b|pg-drawer-in/)
    expect(classOf(sheet.parentElement)).toMatch(/\bfixed\b.*\bplace-items-center\b/)
    expect(classOf(sheet.previousElementSibling)).toContain('pg-scrim-in')
    await waitFor(() => expect(within(sheet).getAllByTestId('sls-context-line')).toHaveLength(3))
    expect(within(sheet).getAllByTestId('sls-context-line').every((line) => classOf(line).includes('pg-rise-item'))).toBe(true)
    await pass(MARKS_GONE)
    const more = held<unknown>()
    back = 3
    const again = tauri.answer
    tauri.answer = (cmd, args) => (cmd === 'sls_context' ? more.promise : again(cmd, args))
    fireEvent.click(within(sheet).getByTestId('sls-context-earlier'))
    expect(classOf(within(sheet).getByTestId('sls-context-earlier'))).toContain('pg-working')
    await act(async () => { more.give({ logs: Array.from({ length: 5 }, (_, i) => ({ ...log(48 + i), index: i - 3 })), backLines: 3, forwardLines: 1, complete: true }) })
    await waitFor(() => expect(within(sheet).getAllByTestId('sls-context-line')).toHaveLength(5))
    expect(within(sheet).getAllByTestId('sls-context-line').map((line) => classOf(line).includes('pg-item-new'))).toEqual([true, true, false, false, false])
    expect(classOf(within(sheet).getByTestId('sls-context-earlier'))).toContain('pg-done')
    // Closing: it fades out, then is gone; the scrim goes with it, and the keyboard is back on the log's button.
    fireEvent.keyDown(sheet, { key: 'Escape' })
    expect(classOf(screen.getByTestId('sls-context'))).toContain('pg-leave')
    expect(classOf(sheet.previousElementSibling)).toContain('pg-leave')
    // The whole frame, so a click on the page under it is not lost on it either.
    expect(sheet.parentElement!.hasAttribute('inert')).toBe(true)
    fireEvent.click(within(sheet).getByTestId('sls-context-close'))
    await pass(200)
    expect(screen.queryByTestId('sls-context')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('reading earlier lines keeps the lines on screen where they are: the earlier ones come in above', async () => {
    let back = 1
    tauri.answer = answerSls({ sls_context: () => ({ logs: Array.from({ length: back + 2 }, (_, i) => ({ ...log(50 + i), index: i - back })), backLines: back, forwardLines: 1, complete: true }) })
    const view = await open()
    fireEvent.click(within(view).getAllByTestId('sls-log-context')[2]!)
    const sheet = await screen.findByTestId('sls-context')
    await waitFor(() => expect(within(sheet).getAllByTestId('sls-context-line')).toHaveLength(3))
    const lines = within(sheet).getByTestId('sls-context-lines')
    let top = 0
    Object.defineProperty(lines, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = value } })
    // Each line 30 px high, drawn at its place among the others, moved up by what is scrolled.
    const layout = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const y = this.parentElement === lines ? [...lines.children].indexOf(this) * 30 - top : 0
      return { top: y, bottom: y + 30, left: 0, right: 0, width: 0, height: 30, x: 0, y, toJSON: () => ({}) } as DOMRect
    })
    try {
      back = 4
      fireEvent.click(within(sheet).getByTestId('sls-context-earlier'))
      await waitFor(() => expect(within(sheet).getAllByTestId('sls-context-line')).toHaveLength(6))
      // Three earlier lines of 30 px came above the chosen log, which is where it was.
      expect(top).toBe(90)
    } finally {
      layout.mockRestore()
    }
  })

  it('reading more that failed shakes its button, and what went wrong arrives above the lines, which stay; pressed again, it asks again', async () => {
    const view = await open()
    fireEvent.click(within(view).getAllByTestId('sls-log-context')[2]!)
    const sheet = await screen.findByTestId('sls-context')
    await waitFor(() => expect(within(sheet).getAllByTestId('sls-context-line')).toHaveLength(3))
    const count = within(sheet).getByTestId('sls-context-count').textContent
    const reads = answerSls()
    tauri.answer = answerSls({ sls_context: () => { throw opsError('NETWORK_ERROR', 'SLS could not be reached') } })
    fireEvent.click(within(sheet).getByTestId('sls-context-later'))
    await waitFor(() => expect(classOf(within(sheet).getByTestId('sls-context-later'))).toContain('pg-fail'))
    expect(classOf(within(sheet).getByTestId('ops-problem').parentElement)).toBe('pg-rise-item')
    // The lines shown stay, counted as SLS gave them (not as asked), and either end can be read again.
    expect(within(sheet).getAllByTestId('sls-context-line')).toHaveLength(3)
    expect(within(sheet).getByTestId('sls-context-count').textContent).toBe(count)
    expect(['sls-context-earlier', 'sls-context-later'].map((id) => (within(sheet).getByTestId(id) as HTMLButtonElement).disabled)).toEqual([false, false])
    // Pressed again: the same lines are asked for, not ten more; once they are read the problem goes.
    tauri.answer = reads
    fireEvent.click(within(sheet).getByTestId('sls-context-later'))
    await waitFor(() => expect(within(sheet).queryByTestId('ops-problem')).toBeNull())
    expect(argsOf('sls_context').slice(-2).map((args) => args.forward_lines)).toEqual([20, 20])
  })
})

describe('the connection', () => {
  it('a test that did not pass shakes its button and says why; one that passed does not', async () => {
    let status = 'credentials_rejected'
    tauri.answer = answerSls({ ops_check: () => ({ status, error: status === 'ok' ? null : opsError('NO_CREDENTIALS', 'The AccessKey was refused') }) })
    render(<SlsConnection settings={SETTINGS} held={HELD as never} onSettings={() => undefined} onChanged={() => undefined} testId="c" />)
    fireEvent.click(screen.getByTestId('c-test'))
    await waitFor(() => expect(classOf(screen.getByTestId('c-test'))).toContain('pg-fail'))
    expect(classOf(screen.getByTestId('c-check'))).toContain('pg-rise-item')
    await pass(MARKS_GONE)
    expect(screen.getByTestId('c-test').querySelector('.pg-ly-spark')).toBeNull()
    status = 'ok'
    fireEvent.click(screen.getByTestId('c-test'))
    await waitFor(() => expect(screen.getByTestId('c').getAttribute('data-state')).toBe('ok'))
    expect(classOf(screen.getByTestId('c-test'))).not.toContain('pg-fail')
    expect(screen.queryByTestId('c-check')).toBeNull()
    // Passed: it sparkles a moment, as every system's test does.
    expect(screen.getByTestId('c-test').querySelector('.pg-ly-spark')).not.toBeNull()
    await pass(MARKS_GONE)
    expect(screen.getByTestId('c-test').querySelector('.pg-ly-spark')).toBeNull()
  })

  it('Save that went through settles the AccessKey\'s rows', async () => {
    tauri.answer = answerSls({ sls_settings_set: () => SETTINGS })
    render(<SlsConnection settings={null} held={{ set: false, username: null, kind: null, secret: null } as never} startEditing onSettings={() => undefined} onChanged={() => undefined} testId="c" />)
    const form = await screen.findByTestId('c-form')
    fireEvent.change(within(form).getByTestId('c-key-id'), { target: { value: 'LTAI-id' } })
    fireEvent.change(within(form).getByTestId('c-key-secret'), { target: { value: 'the-secret' } })
    fireEvent.click(within(form).getByTestId('c-save'))
    await waitFor(() => expect(screen.queryByTestId('c-form')).toBeNull())
    expect(classOf(screen.getByTestId('c-rows'))).toContain('pg-done')
    await pass(MARKS_GONE)
    expect(classOf(screen.getByTestId('c-rows'))).not.toContain('pg-done')
  })

  it('after Save or Cancel the rows come back, swapping in; the clear confirmation fades out', async () => {
    tauri.answer = answerSls({ sls_settings_set: () => SETTINGS })
    render(<SlsConnection settings={SETTINGS} held={HELD as never} onSettings={() => undefined} onChanged={() => undefined} testId="c" />)
    // There from the start: they do not move.
    expect(classOf(screen.getByTestId('c-rows'))).not.toContain('pg-swap-in')
    fireEvent.click(screen.getByTestId('c-edit'))
    fireEvent.click(within(screen.getByTestId('c-form')).getByText('Cancel'))
    expect(classOf(screen.getByTestId('c-rows'))).toContain('pg-swap-in')
    await pass(MARKS_GONE)
    expect(classOf(screen.getByTestId('c-rows'))).not.toContain('pg-swap-in')
    fireEvent.click(screen.getByTestId('c-edit'))
    fireEvent.click(within(screen.getByTestId('c-form')).getByTestId('c-save'))
    await waitFor(() => expect(screen.queryByTestId('c-form')).toBeNull())
    expect(classOf(screen.getByTestId('c-rows'))).toContain('pg-swap-in')
    // 清除凭据, then 取消: the confirmation stays a moment, taking nothing, then goes.
    wantMotion()
    fireEvent.click(screen.getByTestId('c-edit'))
    fireEvent.click(within(screen.getByTestId('c-form')).getByText('Clear credential'))
    const dialog = screen.getByRole('dialog')
    expect(classOf(dialog)).not.toContain('pg-leave')
    fireEvent.click(within(dialog).getByText('Cancel'))
    // The sheet and its scrim fade out; their frame takes nothing on the way.
    expect(screen.getByRole('dialog')).toBe(dialog)
    expect(classOf(dialog)).toContain('pg-leave')
    expect(classOf(dialog.previousElementSibling)).toContain('pg-leave')
    expect(dialog.parentElement!.hasAttribute('inert')).toBe(true)
    // A second close while it leaves changes nothing.
    fireEvent.keyDown(document, { key: 'Escape' })
    await pass(200)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByTestId('c-form')).toBeTruthy()
  })

  it('Save carries a light while it runs, and shakes when it did not go through', async () => {
    const saving = held<unknown>()
    tauri.answer = answerSls({ sls_regions: () => saving.promise })
    render(<SlsConnection settings={null} held={{ set: false, username: null, kind: null, secret: null } as never} startEditing onSettings={() => undefined} onChanged={() => undefined} testId="c" />)
    const form = await screen.findByTestId('c-form')
    fireEvent.change(within(form).getByTestId('c-key-id'), { target: { value: 'LTAI-id' } })
    fireEvent.change(within(form).getByTestId('c-key-secret'), { target: { value: 'the-secret' } })
    fireEvent.click(within(form).getByTestId('c-save'))
    await waitFor(() => expect(classOf(within(form).getByTestId('c-save'))).toContain('pg-working'))
    await act(async () => { saving.refuse(opsError('NETWORK_ERROR', 'SLS could not be reached')) })
    await waitFor(() => expect(classOf(within(form).getByTestId('c-save'))).toContain('pg-fail'))
    expect(classOf(within(form).getByTestId('c-error'))).toContain('pg-rise-item')
  })
})

describe('the pieces', () => {
  it('a log keeps its name when its page is read again; a log without a place in SLS is named by what it says, a repeat numbered', () => {
    expect(logKeys([log(1), log(2)])).toEqual(['PACK-1|0|meta|1|0', 'PACK-2|0|meta|2|0'])
    const bare = (text: string): SlsLog => ({ ...log(1), packId: null, packMeta: null, fields: { content: text } })
    const names = logKeys([bare('a'), bare('b'), bare('a')])
    expect(new Set(names).size).toBe(3)
    expect(names[2]).toBe(`${names[0]}#1`)
    expect(logKeys([bare('a'), bare('b'), bare('a')])).toEqual(names)
  })

  it('one thing that appears rises once; what is there on the first drawing does not, and the mark comes off', async () => {
    const { result, rerender } = renderHook(({ what }: { what: unknown }) => useArrive(what), { initialProps: { what: 'there from the start' as unknown } })
    expect(result.current).toBe('')
    rerender({ what: null })
    expect(result.current).toBe('')
    rerender({ what: 'a problem' })
    expect(result.current).toBe('pg-rise-item')
    await pass(MARKS_GONE)
    expect(result.current).toBe('')
    rerender({ what: 'another problem' })
    expect(result.current).toBe('pg-rise-item')
  })

  it('closed tabs stay a moment where they were, leaving, and only where motion is wanted', async () => {
    const tab = (id: string): SlsTab => ({ id, project: 'p', logstore: id })
    const [a, b, c] = [tab('a'), tab('b'), tab('c')]
    const drawn = (list: ReturnType<typeof useLeavingTabs>): string[] => list.map((one) => `${one.tab.id}${one.leaving ? '-' : ''}`)
    const still = renderHook(({ tabs }: { tabs: SlsTab[] }) => useLeavingTabs('c1', tabs), { initialProps: { tabs: [a!, b!, c!] } })
    still.rerender({ tabs: [a!, c!] })
    expect(drawn(still.result.current)).toEqual(['a', 'c'])
    wantMotion()
    const moving = renderHook(({ id, tabs }: { id: string; tabs: SlsTab[] }) => useLeavingTabs(id, tabs), { initialProps: { id: 'c1', tabs: [a!, b!, c!] } })
    moving.rerender({ id: 'c1', tabs: [a!, c!] })
    expect(drawn(moving.result.current)).toEqual(['a', 'b-', 'c'])
    await pass(200)
    expect(drawn(moving.result.current)).toEqual(['a', 'c'])
    // Another case's tabs are another row: nothing of the last one stays.
    moving.rerender({ id: 'c2', tabs: [b!] })
    expect(drawn(moving.result.current)).toEqual(['b'])
  })
})
