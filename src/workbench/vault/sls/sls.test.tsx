import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { Profiler } from 'react'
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
import { setLanguage } from '@/workbench/lib/i18n'
import { en } from '@/workbench/lib/i18n/en'
import { zh } from '@/workbench/lib/i18n/zh'
import looseLogs from './fixtures/looseLogs.json'
import appLogs from './fixtures/appLogs.json'
import { EXPORT_CREDENTIALS } from '../../settings/settingsTransfer'
import { applyAiSettings } from '../../settings/aiSettingsApply'
import { listSites } from '../../sites/sitesApi'
import { OpsModule } from '../OpsModule'
import { OPS_LOCAL_KEY, readLocal, slsLocal, upgradeSls } from '../opsLocal'
import type { OpsError, SlsLog } from '../opsApi'
import { SlsConnection } from './SlsConnection'
import { marksOf } from '../../components/page'
import { noticesNow } from '../../components/page/noticeStore'
import { LogRow } from './SlsLogs'
import { FindTerms } from './SlsObject'
import { DEFAULT_DISPLAY } from './SlsView'
import { WATCH_MS } from './SlsPane'
import { addTerm, appOfPod, consoleUrl, findQuery, findTerms, logsCsv, pagerPages, parseRange, resolveTime, splitQuery, valueKind } from './slsState'
import { MAX_TABS, closeOthers, closeTab, duplicateTab, nthTab, openLinkTab, openTab, ordered, stepTab, type SlsTabs } from './slsCases'
import type { SlsTab } from '../opsLocal'
import { openLink, openTarget, resetOpenTargets } from '../../openLink'
import { linkTime } from './SlsPane'

// 2026-11-26 10:37:25 local time.
const NOW = new Date(2026, 10, 26, 10, 37, 25).getTime()
const NOW_S = Math.floor(NOW / 1000)
const argsOf = (cmd: string) => tauri.calls.filter((c) => c.cmd === cmd).map((c) => c.args.args as Record<string, unknown>)
const plainOf = (cmd: string) => tauri.calls.filter((c) => c.cmd === cmd).map((c) => c.args)
const opsError = (code: string, message = code): OpsError => ({ code, message_zh: message, message_en: message, retryable: false })
const SETTINGS = { endpoint: 'ap-southeast-1.log.aliyuncs.com', region: 'ap-southeast-1', defaultProject: 'demo-prod-logs' }
const HELD = { set: true, username: 'LTAI-fixture-id', kind: 'token', secret: 'fixture-secret', securityToken: null }
const STACK = ['ERROR [Pay] charge failed', ...Array.from({ length: 30 }, (_, i) => `    at com.example.Client.call(Client.java:${i})`)].join('\n')

const log = (n: number, patch: Partial<SlsLog> = {}): SlsLog => ({
  time: NOW_S - n, source: `10.0.0.${n}`, topic: '', packId: `PACK-${n}`, packMeta: `0|meta|${n}|0`,
  tags: { __hostname__: `host-${n}`, __receive_time__: String(NOW_S - n + 1) },
  fields: { _namespace_: n % 2 === 0 ? 'payment' : 'risk', _pod_name_: `payment-service-7d9f8c6b5-x2kq${n % 10}`, content: n === 1 ? STACK : `INFO handled request ${n} creditAlert` },
  ...patch,
})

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
      case 'sls_projects': return { total: 2, projects: [{ name: 'demo-prod-logs', description: '', region: 'ap-southeast-1', status: 'Normal' }, { name: 'demo-audit', description: '', region: 'cn-hangzhou', status: 'Normal' }] }
      case 'sls_logstores': return { total: 3, logstores: ['api-gateway-prod', 'payment-service-prod', 'risk-engine-prod'] }
      case 'sls_index': return { fullText: true, fields: [{ name: '_namespace_', type: 'text', alias: null, jsonKeys: [] }, { name: 'latency', type: 'long', alias: null, jsonKeys: [] }], hints: [] }
      case 'sls_histogram': {
        const from = a.from as number
        const to = a.to as number
        const step = Math.ceil((to - from) / 3)
        return { buckets: [0, 1, 2].map((i) => ({ from: from + i * step, to: Math.min(to, from + (i + 1) * step), count: 30 + i, complete: true })), total: 93, complete: true }
      }
      case 'sls_logs': {
        const line = a.line as number
        const offset = a.offset as number
        return { logs: Array.from({ length: Math.min(line, 4) }, (_, i) => log(offset + i)), count: Math.min(line, 4), complete: true, processedRows: 93, elapsedMs: 12 }
      }
      case 'sls_field_values': return { field: a.field, values: [{ value: 'payment', count: 60 }, { value: 'risk', count: 31 }], complete: true }
      case 'sls_context': return { logs: [-1, 0, 1].map((index) => ({ ...log(5 + index), index })), backLines: a.back_lines, forwardLines: a.forward_lines, complete: true }
      case 'ops_check': return { status: 'ok', error: null }
      case 'sls_regions': return [{ region: 'ap-southeast-1', endpoint: 'ap-southeast-1.log.aliyuncs.com', projects: 2 }]
      default: return undefined
    }
  }
}

const open = async (logstore = 'payment-service-prod'): Promise<HTMLElement> => {
  render(<OpsModule active />)
  const row = (await screen.findAllByTestId('sls-logstore')).find((one) => one.textContent === logstore)!
  fireEvent.click(row)
  await waitFor(() => expect(screen.getAllByTestId('sls-log').length).toBeGreaterThan(0))
  return screen.getByTestId('sls-view')
}
const lastLogs = () => argsOf('sls_logs').at(-1)!

beforeEach(() => {
  resetOpsCache()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  tauri.calls = []
  tauri.answer = answerSls()
  deletePersistedValue(OPS_LOCAL_KEY)
  setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls' }))
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => undefined) }, configurable: true })
})
afterEach(() => { vi.useRealTimers() })

describe('the arithmetic', () => {
  it('presets: counted back from now, 整点对齐 floors the start, calendar ones from midnight, any length, as the console', () => {
    expect(resolveTime({ preset: '15m' }, NOW)).toEqual({ from: NOW_S - 900, to: NOW_S })
    // 10:37:25 − 1 h = 09:37:25, aligned to 09:00:00.
    expect(resolveTime({ preset: '1h', align: true }, NOW).from).toBe(new Date(2026, 10, 26, 9, 0, 0).getTime() / 1000)
    expect(resolveTime({ preset: '15m', align: true }, NOW).from).toBe(new Date(2026, 10, 26, 10, 22, 0).getTime() / 1000)
    expect(resolveTime({ preset: 'today' }, NOW).from).toBe(new Date(2026, 10, 26).getTime() / 1000)
    expect(resolveTime({ preset: 'yesterday' }, NOW)).toEqual({ from: new Date(2026, 10, 25).getTime() / 1000, to: new Date(2026, 10, 26).getTime() / 1000 })
    // 26 Nov 2026 is a Thursday: the week began on Monday the 23rd.
    expect(resolveTime({ preset: 'this-week' }, NOW).from).toBe(new Date(2026, 10, 23).getTime() / 1000)
    expect(resolveTime({ preset: 'last-week' }, NOW)).toMatchObject({ from: new Date(2026, 10, 16).getTime() / 1000, to: new Date(2026, 10, 23).getTime() / 1000 })
    const year = resolveTime({ preset: 'this-year' }, NOW)
    expect(year).toEqual({ from: new Date(2026, 0, 1).getTime() / 1000, to: NOW_S })
    expect(resolveTime({ from: 100, to: 200 }, NOW)).toEqual({ from: 100, to: 200 })
    // A range typed as the console shows it.
    const day = (h: number, m: number, s = 0) => new Date(2026, 10, 26, h, m, s).getTime() / 1000
    expect(parseRange('2026-11-26 10:28:05 ~ 2026-11-26 10:43:05')).toEqual({ from: day(10, 28, 5), to: day(10, 43, 5) })
    expect(parseRange(' 2026-11-26 09:00 至 2026-11-26 10:00 ')).toEqual({ from: day(9, 0), to: day(10, 0) })
    for (const bad of ['', '2026-11-26 10:00', '2026-02-31 10:00 ~ 2026-03-01 10:00', '2026-11-26 11:00 ~ 2026-11-26 10:00', '2026-11-26 25:00 ~ 2026-11-27 10:00']) expect(parseRange(bad)).toBeNull()
  })

  it('a value goes into the query quoted, before an analytic part; excluded with "and not"', () => {
    expect(addTerm('', '_namespace_', 'payment')).toBe('_namespace_: "payment"')
    expect(addTerm('*', 'k', 'a"b')).toBe('k: "a\\"b"')
    expect(addTerm('', 'k', 'v', true)).toBe('* and not k: "v"')
    expect(addTerm('level: ERROR', 'k', 'v', true)).toBe('level: ERROR and not k: "v"')
    expect(addTerm('a | select count(*) as n', '__tag__:__hostname__', 'h1')).toBe('a and __tag__:__hostname__: "h1" | select count(*) as n')
    expect(splitQuery('x: "a|b" | select 1')).toEqual({ search: 'x: "a|b"', analytic: 'select 1' })
  })

  it('the find box: "quoted" text is one phrase, AND in any case separates terms, anything else is found as typed', () => {
    expect(findTerms('"order id" AND 12345')).toEqual(['order id', '12345'])
    expect(findTerms('order id and 12345')).toEqual(['order id', '12345'])
    expect(findTerms('"order id" 12345')).toEqual(['order id', '12345'])
    expect(findTerms('"x AND y" aNd z')).toEqual(['x AND y', 'z'])
    // Neither quotes nor AND: as today, the text as typed (spaces too).
    expect(findTerms('Order ID')).toEqual(['Order ID'])
    expect(findTerms(' spaced ')).toEqual([' spaced '])
    expect(findTerms('android band')).toEqual(['android band'])
    expect(findTerms('')).toEqual([])
    // Half typed: an open quote runs to the end, a trailing AND waits for its term; the word alone is found as typed.
    expect(findTerms('"order i')).toEqual(['order i'])
    expect(findTerms('timeout AND')).toEqual(['timeout'])
    expect(findTerms('and')).toEqual(['and'])
    expect(findTerms('""')).toEqual(['""'])
    // A quote inside a word is a character, so JSON as written is still found.
    expect(findTerms('id="42"')).toEqual(['id="42"'])
    expect(findTerms('"status":"ok"')).toEqual(['status":"ok'])
    // OR and NOT are words like any other.
    expect(findTerms('a OR b')).toEqual(['a OR b'])
    expect(findTerms('"a" OR "b"')).toEqual(['a', 'OR', 'b'])
    expect(findTerms('NOT x')).toEqual(['NOT x'])
  })

  it('the find\'s matches as the text they cover: each starts in the node with its first character, ends in the one with its last', () => {
    let start = 0
    const nodes = ['ab', '', 'cde', 'f'].map((data) => { const entry = { node: document.createTextNode(data), start }; start += data.length; return entry })
    const where = (marks: StaticRangeInit[]) => marks.map((one) => [(one.startContainer as Text).data, one.startOffset, (one.endContainer as Text).data, one.endOffset])
    // In "abcdef": "bc" across the empty node, "e" ending where its node ends, "f" alone in the last.
    expect(where(marksOf(nodes, [[1, 3], [4, 5], [5, 6]]))).toEqual([['ab', 1, 'cde', 1], ['cde', 2, 'cde', 3], ['f', 0, 'f', 1]])
    expect(marksOf(nodes, [])).toEqual([])
  })

  it('the find\'s terms as an SLS query: phrases quoted, joined with and', () => {
    expect(findQuery(['order id', '12345'])).toBe('"order id" and 12345')
    expect(findQuery(['req_1'])).toBe('req_1')
    // Anything but a plain word is quoted: SLS's own words, separators, other scripts; quotes and backslashes escaped.
    expect(findQuery(['and', 'OR', 'not'])).toBe('"and" and "OR" and "not"')
    expect(findQuery(['2568c323-fe44', 'a:b', '错误'])).toBe('"2568c323-fe44" and "a:b" and "错误"')
    expect(findQuery(['say "hi"', 'C:\\temp'])).toBe('"say \\"hi\\"" and "C:\\\\temp"')
  })

  it('the console link carries the same search, base64, and the times', () => {
    const url = new URL(consoleUrl({ project: 'demo-prod-logs', logstore: 'pay', region: 'ap-southeast-1', query: 'content: 错误', from: 1, to: 2 }))
    expect(url.origin + url.pathname).toBe('https://sls.console.alibabacloud.com/lognext/project/demo-prod-logs/logsearch/pay')
    expect(new TextDecoder().decode(Uint8Array.from(atob(url.searchParams.get('queryString')!), (c) => c.charCodeAt(0)))).toBe('content: 错误')
    expect([url.searchParams.get('startTime'), url.searchParams.get('endTime'), url.searchParams.get('slsRegion')]).toEqual(['1', '2', 'ap-southeast-1'])
  })

  it('pages around the current one, pods and namespaces recognised, a page as CSV', () => {
    expect(pagerPages(1, 100)).toEqual([1, 2, 3, 4, null, 100])
    expect(pagerPages(50, 100)).toEqual([1, null, 49, 50, 51, null, 100])
    expect(pagerPages(2, 2)).toEqual([1, 2])
    expect(['_pod_name_', 'pod', 'k8s.pod.name', '_namespace_', '__tag__:_namespace_', 'content', 'podcast'].map(valueKind)).toEqual(['pod', 'pod', 'pod', 'namespace', 'namespace', null, null])
    expect(appOfPod('risk-analysis-worker-b949f895c-pqrch')).toBe('risk-analysis-worker')
    expect(appOfPod('redis-0')).toBe('redis')
    expect(logsCsv([{ ...log(2), fields: { a: 'x,"y"' }, tags: {} }]).split('\n')[1]).toBe(`${NOW_S - 2},10.0.0.2,"x,""y"""`)
  })
})

describe('Ops › 日志', () => {
  it('a fifth tab; opening a logstore reads its index, the counts and the newest 20 logs of the last 15 minutes', async () => {
    const view = await open()
    expect(screen.getByTestId('ops-system-sls').getAttribute('aria-selected')).toBe('true')
    // The page shows the fields only: no examples, so no sample read for them (CP UAT r5 review).
    expect(argsOf('sls_index')).toEqual([{ project: 'demo-prod-logs', logstore: 'payment-service-prod', examples: false }])
    const search = { project: 'demo-prod-logs', logstore: 'payment-service-prod', from: NOW_S - 900, to: NOW_S, query: '' }
    // The counts' call leaves the empty-field hint to the logs' call (one lookup per page).
    // 彩色 (the default): the counts come with their level split (sls-colour B).
    expect(argsOf('sls_histogram')).toEqual([{ ...search, hint: false, by_level: true }])
    expect(argsOf('sls_logs')).toEqual([{ ...search, line: 20, offset: 0, reverse: true }])
    expect(within(view).getByTestId('sls-total').textContent).toBe('Logs: 93')
    expect(within(view).getByTestId('sls-complete').textContent).toBe('Exact result')
    // The total is said once, on the chart's line; 显示设置 has one button.
    expect(within(view).queryByTestId('sls-count')).toBeNull()
    expect(within(view).getAllByRole('button', { name: 'Display settings' })).toHaveLength(1)
    // Tabs are remembered.
    expect(readLocal().sls?.tabs?.map((tab) => tab.logstore)).toEqual(['payment-service-prod'])
  })

  it('Enter in the query runs it; pages, go-to-page, the order and the page size read only the logs again', async () => {
    const view = await open()
    const query = within(view).getByTestId('sls-query')
    fireEvent.change(query, { target: { value: 'content: ERROR' } })
    fireEvent.keyDown(query, { key: 'Enter' })
    await waitFor(() => expect(argsOf('sls_histogram')).toHaveLength(2))
    expect(argsOf('sls_histogram')[1]!.query).toBe('content: ERROR')
    const histograms = argsOf('sls_histogram').length
    fireEvent.click(within(view).getByTestId('sls-page-2'))
    await waitFor(() => expect(lastLogs()).toMatchObject({ offset: 20, line: 20, reverse: true, query: 'content: ERROR' }))
    expect(within(view).getByTestId('sls-page-2').getAttribute('aria-current')).toBe('page')
    await waitFor(() => expect(within(view).getAllByTestId('sls-log-n')[0]!.textContent).toBe('21'))
    fireEvent.change(within(view).getByTestId('sls-jump'), { target: { value: '5' } })
    fireEvent.click(within(view).getByTestId('sls-jump-go'))
    await waitFor(() => expect(lastLogs()).toMatchObject({ offset: 80 }))
    fireEvent.click(within(view).getByTestId('sls-sort'))
    await waitFor(() => expect(lastLogs()).toMatchObject({ offset: 0, reverse: false }))
    expect(within(view).getByTestId('sls-sort').textContent).toContain('↑')
    fireEvent.change(within(view).getByTestId('sls-per-page'), { target: { value: '50' } })
    await waitFor(() => expect(lastLogs()).toMatchObject({ offset: 0, line: 50, reverse: false }))
    expect(readLocal().sls?.perPage).toBe(50)
    expect(argsOf('sls_histogram')).toHaveLength(histograms)
    expect(readLocal().sls?.history?.[0]).toBe('content: ERROR')
  })

  it('time presets, 整点对齐, a custom range, and the times used last', async () => {
    const view = await open()
    fireEvent.click(within(view).getByTestId('sls-time'))
    fireEvent.click(screen.getByTestId('sls-time-preset-1h'))
    await waitFor(() => expect(argsOf('sls_histogram').at(-1)).toMatchObject({ from: NOW_S - 3600, to: NOW_S }))
    expect(within(view).getByTestId('sls-time-label').textContent).toBe('Last 1 hour')
    fireEvent.click(within(view).getByTestId('sls-time'))
    fireEvent.click(screen.getByTestId('sls-time-align'))
    fireEvent.click(screen.getByTestId('sls-time-apply'))
    await waitFor(() => expect(argsOf('sls_histogram').at(-1)).toMatchObject({ from: new Date(2026, 10, 26, 9).getTime() / 1000, to: NOW_S }))
    fireEvent.click(within(view).getByTestId('sls-time'))
    // A dialog in the middle: the 17 presets in two groups, a small calendar, the two ends typed.
    expect(screen.getByRole('dialog')).toBe(within(screen.getByTestId('sls-time-panel')).getByRole('dialog'))
    expect(screen.getAllByTestId(/^sls-time-preset-/)).toHaveLength(17)
    // The 24th to the 25th of the month shown, keeping the times of the current range; then the times typed.
    fireEvent.click(within(screen.getByTestId('sls-time-calendar')).getByRole('button', { name: '2026-11-24' }))
    fireEvent.click(within(screen.getByTestId('sls-time-calendar')).getByRole('button', { name: '2026-11-25' }))
    expect((screen.getByTestId('sls-time-from') as HTMLInputElement).value).toBe('2026-11-24 09:00:00')
    fireEvent.change(screen.getByTestId('sls-time-from'), { target: { value: '2026-11-24 08:00:00' } })
    fireEvent.change(screen.getByTestId('sls-time-to'), { target: { value: '2026-11-25 09:30:00' } })
    expect(screen.queryByTestId('sls-time-length')).toBeNull()
    fireEvent.click(screen.getByTestId('sls-time-apply'))
    await waitFor(() => expect(argsOf('sls_histogram').at(-1)).toMatchObject({ from: new Date(2026, 10, 24, 8).getTime() / 1000, to: new Date(2026, 10, 25, 9, 30).getTime() / 1000 }))
    expect(readLocal().sls?.times?.slice(0, 3)).toEqual([{ from: new Date(2026, 10, 24, 8).getTime() / 1000, to: new Date(2026, 10, 25, 9, 30).getTime() / 1000 }, { preset: '1h', align: true }, { preset: '1h' }])
    fireEvent.click(within(view).getByTestId('sls-time'))
    fireEvent.click(screen.getAllByTestId('sls-time-recent')[2]!)
    await waitFor(() => expect(argsOf('sls_histogram').at(-1)).toMatchObject({ from: NOW_S - 3600 }))
  })

  it('a histogram bar, or a stretch dragged across bars, narrows the time', async () => {
    const view = await open()
    const bars = within(view).getAllByTestId('sls-bar')
    fireEvent.click(bars[1]!)
    await waitFor(() => expect(argsOf('sls_histogram').at(-1)).toMatchObject({ from: NOW_S - 900 + 300, to: NOW_S - 900 + 600 }))
    const now = within(view).getAllByTestId('sls-bar')
    const { from } = argsOf('sls_histogram').at(-1) as { from: number }
    fireEvent.mouseDown(now[0]!)
    fireEvent.mouseEnter(now[2]!)
    fireEvent.mouseUp(document)
    await waitFor(() => expect(argsOf('sls_histogram').at(-1)).toMatchObject({ from, to: NOW_S - 900 + 600 }))
  })

  it('a 728 px window holds the histogram\'s 30 bars: the narrow window\'s 44 px touch width does not reach a chart\'s bars', async () => {
    tauri.answer = answerSls({ sls_histogram: (a) => ({ buckets: Array.from({ length: 30 }, (_, i) => ({ from: (a.from as number) + i * 30, to: (a.from as number) + (i + 1) * 30, count: 100 + i, complete: true })), total: 3435, complete: true }) })
    // Inside the workbench, as the app draws it: the kit's narrow-window rules are scoped to it.
    render(<div className="pg-workbench"><OpsModule active /></div>)
    fireEvent.click((await screen.findAllByTestId('sls-logstore')).find((one) => one.textContent === 'payment-service-prod')!)
    await waitFor(() => expect(screen.getAllByTestId('sls-bar')).toHaveLength(30))
    // The kit's touch targets (page.css, under 768 px): unlayered, so they outrank a plain utility, not an important one.
    const touch = [...readFileSync('src/workbench/components/page/page.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter((rule) => /\bmin-width:\s*44px/.test(rule[2]!)).map((rule) => rule[1]!.trim())
    expect(touch.length).toBeGreaterThan(0)
    const least = (bar: HTMLElement): number => {
      const own = /(?:^|\s)min-w-\[(\d+)px\](!?)(?=\s|$)/.exec(bar.className)
      return own?.[2] === '!' ? Number(own[1]) : Math.max(touch.some((selector) => bar.matches(selector)) ? 44 : 0, Number(own?.[1] ?? 0))
    }
    const bars = screen.getAllByTestId('sls-bar')
    const gap = Number(/(?:^|\s)gap-\[(\d+)px\]/.exec(bars[0]!.parentElement!.className)?.[1])
    // The bars' row is 626 px wide in a 728 px window (measured in Chromium and WebKit over the harness).
    expect(bars.reduce((n, bar) => n + least(bar), 0) + gap * (bars.length - 1)).toBeLessThanOrEqual(626)
  })

  it('each bar stands on the 0 line: its mark sits at the foot of its button, never centred in it', async () => {
    const view = await open()
    for (const bar of within(view).getAllByTestId('sls-bar')) {
      // The mark's margin-top: auto takes the room above it only in a flex box; a plain button centres what it holds.
      expect((bar.firstElementChild as HTMLElement).style.marginTop).toBe('auto')
      expect(bar.className.split(' ')).toEqual(expect.arrayContaining(['flex', 'flex-col']))
    }
  })

  it('no field column: the logs take the width', async () => {
    const view = await open()
    expect(within(view).queryByTestId('sls-fields')).toBeNull()
    expect(within(view).queryAllByTestId('sls-field')).toHaveLength(0)
  })

  it('a log row follows a language switch: its own words change with it, though nothing else draws it again', () => {
    const noop = (): void => undefined
    render(<LogRow log={log(1)} n={1} name="1" display={DEFAULT_DISPLAY} open unfold={false} fields={null} onToggle={noop} onPick={noop} onContext={noop} onCopy={noop} />)
    const words = (): string[] => [screen.getByTestId('sls-log-copy').getAttribute('aria-label')!, screen.getByTestId('sls-log-toggle').getAttribute('aria-label')!, screen.getByTestId('sls-unfold').textContent!]
    expect(words()).toEqual([en['ops.sls.logs.copy_log'], en['ops.sls.logs.collapse'], 'Show all 31 lines'])
    try {
      act(() => setLanguage('zh', { remember: false }))
      expect(words()).toEqual([zh['ops.sls.logs.copy_log'], zh['ops.sls.logs.collapse'], '展开全部 31 行'])
    } finally {
      act(() => setLanguage('en', { remember: false }))
    }
  })

  it('a value menu adds to or excludes from the query, or opens a new tab for it', async () => {
    const view = await open()
    const value = () => within(within(view).getAllByTestId('sls-log')[0]!).getAllByTestId('sls-value')[0]!
    fireEvent.click(value())
    let menu = screen.getByTestId('sls-value-menu')
    expect(within(menu).getByTestId('sls-value-menu-value').textContent).toBe('payment')
    // No Argo CD or Grafana here: those items are not offered.
    expect(within(menu).queryByTestId('sls-menu-argo')).toBeNull()
    expect(within(menu).queryByTestId('sls-menu-grafana')).toBeNull()
    expect(document.activeElement?.getAttribute('role')).toBe('menuitem')
    fireEvent.click(within(menu).getByTestId('sls-menu-add'))
    await waitFor(() => expect(lastLogs().query).toBe('_namespace_: "payment"'))
    await waitFor(() => expect(within(view).getAllByTestId('sls-log').length).toBeGreaterThan(0))
    fireEvent.click(value())
    menu = screen.getByTestId('sls-value-menu')
    fireEvent.click(within(menu).getByTestId('sls-menu-exclude'))
    await waitFor(() => expect(lastLogs().query).toBe('_namespace_: "payment" and not _namespace_: "payment"'))
    await waitFor(() => expect(within(view).getAllByTestId('sls-log').length).toBeGreaterThan(0))
    // A tag: its name in the query is __tag__:<name>.
    fireEvent.click(within(within(view).getAllByTestId('sls-log')[0]!).getAllByTestId('sls-tag')[1]!)
    fireEvent.click(within(screen.getByTestId('sls-value-menu')).getByTestId('sls-menu-new-tab'))
    await waitFor(() => expect(screen.getAllByTestId('sls-tab')).toHaveLength(2))
    await waitFor(() => expect(lastLogs().query).toBe('__tag__:__hostname__: "host-0"'))
    expect(readLocal().sls?.tabs?.map((tab) => [tab.logstore, tab.query])).toEqual([['payment-service-prod', '_namespace_: "payment" and not _namespace_: "payment"'], ['payment-service-prod', '__tag__:__hostname__: "host-0"']])
    // Escape closes a menu, focus back on the value.
    fireEvent.click(within(screen.getAllByTestId('sls-view').find((one) => !one.hidden)!).getAllByTestId('sls-value')[0]!)
    fireEvent.keyDown(screen.getByTestId('sls-value-menu'), { key: 'Escape' })
    expect(screen.queryByTestId('sls-value-menu')).toBeNull()
  })

  it('a pod never opens Argo CD: the logs are production, Argo CD here is not', async () => {
    tauri.answer = answerSls({ sites_list: () => [{ key: 'CP', environments: [{ env: 'QAT', vaultUrl: null, argoUrl: 'https://argocd.example.invalid', pulsars: [], vaultStatus: null, argoStatus: null }] }], argocd_list_apps: () => [] })
    await listSites() // the shared list may hold an earlier test's answer
    const view = await open()
    fireEvent.click(within(within(view).getAllByTestId('sls-log')[0]!).getAllByTestId('sls-value')[1]!)
    expect(within(screen.getByTestId('sls-value-menu')).queryByTestId('sls-menu-argo')).toBeNull()
  })

  it('the time can be typed as the console shows it; a wrong one says how, and runs nothing', async () => {
    await open()
    fireEvent.click(screen.getByTestId('sls-time'))
    const start = screen.getByTestId('sls-time-from') as HTMLInputElement
    const end = screen.getByTestId('sls-time-to') as HTMLInputElement
    expect(document.activeElement).toBe(start)
    const calls = argsOf('sls_logs').length
    fireEvent.change(start, { target: { value: '2026-11-26 10:2' } })
    expect(screen.getByTestId('sls-time-typed-bad')).toBeTruthy()
    expect((screen.getByTestId('sls-time-apply') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(start, { key: 'Enter' })
    // The end before the start is wrong too.
    fireEvent.change(start, { target: { value: '2026-11-26 11:00:00' } })
    fireEvent.change(end, { target: { value: '2026-11-26 10:00:00' } })
    expect(end.getAttribute('aria-invalid')).toBe('true')
    expect(argsOf('sls_logs')).toHaveLength(calls)
    fireEvent.change(start, { target: { value: '2025-01-01 00:00:00' } })
    expect(screen.queryByTestId('sls-time-typed-bad')).toBeNull()
    fireEvent.keyDown(end, { key: 'Enter' })
    // Almost two years: no limit, as the console.
    await waitFor(() => expect(lastLogs()).toMatchObject({ from: new Date(2025, 0, 1).getTime() / 1000, to: new Date(2026, 10, 26, 10).getTime() / 1000 }))
    expect(screen.queryByTestId('sls-time-panel')).toBeNull()
  })

  it('前后文 reads the logs around one, marks it, and reads more on request', async () => {
    const view = await open()
    fireEvent.click(within(view).getAllByTestId('sls-log-context')[2]!)
    const drawer = await screen.findByTestId('sls-context')
    await waitFor(() => expect(within(drawer).getAllByTestId('sls-context-line')).toHaveLength(3))
    expect(argsOf('sls_context')).toEqual([{ project: 'demo-prod-logs', logstore: 'payment-service-prod', pack_id: 'PACK-2', pack_meta: '0|meta|2|0', back_lines: 10, forward_lines: 10 }])
    const lines = within(drawer).getAllByTestId('sls-context-line')
    expect(lines.map((line) => line.hasAttribute('data-current'))).toEqual([false, true, false])
    expect(lines[1]!.textContent).toContain('This log')
    fireEvent.click(within(drawer).getByTestId('sls-context-earlier'))
    await waitFor(() => expect(argsOf('sls_context').at(-1)).toMatchObject({ back_lines: 20, forward_lines: 10 }))
    fireEvent.click(within(drawer).getByTestId('sls-context-later'))
    await waitFor(() => expect(argsOf('sls_context').at(-1)).toMatchObject({ back_lines: 20, forward_lines: 20 }))
    fireEvent.keyDown(drawer, { key: 'Escape' })
    expect(screen.queryByTestId('sls-context')).toBeNull()
  })

  it('⌘F finds in the logs shown: count, next and previous, the current log marked, Esc; never queries again', async () => {
    const view = await open()
    const slsCalls = () => tauri.calls.filter((call) => call.cmd.startsWith('sls_')).length
    const calls = slsCalls()
    fireEvent.keyDown(document, { key: 'f', metaKey: true })
    const find = await screen.findByTestId('sls-find')
    const input = within(find).getByTestId('sls-find-input')
    expect(document.activeElement).toBe(input)
    fireEvent.change(input, { target: { value: 'creditalert' } })
    // Logs 0, 2 and 3 say it (log 1 is the stack); case is ignored.
    await waitFor(() => expect(within(find).getByTestId('sls-find-count').textContent).toBe('1/3'))
    const rows = within(view).getAllByTestId('sls-log')
    expect(rows[0]!.hasAttribute('data-find-current')).toBe(true)
    expect(window.getSelection()?.toString()).toBe('creditAlert')
    // The first ↩ goes to the one lit in the list and closes it; the next ones step on.
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(within(find).getByTestId('sls-find-count').textContent).toBe('2/3')
    expect(rows[2]!.hasAttribute('data-find-current')).toBe(true)
    expect(rows[0]!.hasAttribute('data-find-current')).toBe(false)
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(within(find).getByTestId('sls-find-count').textContent).toBe('3/3')
    fireEvent.click(within(find).getByTestId('sls-find-next'))
    expect(within(find).getByTestId('sls-find-count').textContent).toBe('1/3')
    fireEvent.change(input, { target: { value: 'nothing-like-this' } })
    await waitFor(() => expect(within(find).getByTestId('sls-find-count').textContent).toBe('0/0'))
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByTestId('sls-find')).toBeNull()
    expect(slsCalls()).toBe(calls)
  })

  it('⌘F holds no live range per match, only for the current one: WebKit updates every live range at every change of the page', async () => {
    await open()
    fireEvent.keyDown(document, { key: 'f', metaKey: true })
    const find = await screen.findByTestId('sls-find')
    const made = vi.spyOn(document, 'createRange')
    // Dozens of "e"s on the page.
    fireEvent.change(within(find).getByTestId('sls-find-input'), { target: { value: 'e' } })
    await waitFor(() => expect(Number(within(find).getByTestId('sls-find-count').textContent?.split('/')[1])).toBeGreaterThan(30))
    expect(made.mock.calls.length).toBeLessThanOrEqual(2)
    made.mockRestore()
  })

  it('favourites and saved queries are kept on this computer', async () => {
    const view = await open()
    const star = screen.getAllByTestId('sls-logstore-star')[2]!
    fireEvent.click(star)
    expect(readLocal().sls?.favourites).toEqual(['demo-prod-logs/risk-engine-prod'])
    expect(within(screen.getByTestId('sls-logstores-favourites')).getByText('risk-engine-prod')).toBeTruthy()
    fireEvent.change(within(view).getByTestId('sls-query'), { target: { value: 'level: ERROR' } })
    fireEvent.click(within(view).getByTestId('sls-saved'))
    fireEvent.change(screen.getByTestId('sls-saved-name'), { target: { value: 'Payment errors' } })
    fireEvent.click(screen.getByTestId('sls-saved-save'))
    expect(readLocal().sls?.saved).toEqual([{ name: 'Payment errors', project: 'demo-prod-logs', logstore: 'payment-service-prod', query: 'level: ERROR', time: { preset: '15m' } }])
    fireEvent.click(within(screen.getAllByTestId('sls-saved-item')[0]!).getByText('Payment errors'))
    await waitFor(() => expect(lastLogs().query).toBe('level: ERROR'))
    // 复制链接: the console's address for the same search.
    fireEvent.click(within(view).getByTestId('sls-copy-link'))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalled())
    const copied = new URL(vi.mocked(navigator.clipboard.writeText).mock.calls.at(-1)![0] as string)
    expect(copied.pathname).toBe('/lognext/project/demo-prod-logs/logsearch/payment-service-prod')
    expect(atob(copied.searchParams.get('queryString')!)).toBe('level: ERROR')
  })

  it('no index: says so in SLS\'s words', async () => {
    tauri.answer = answerSls({ sls_index: () => { throw opsError('NO_INDEX', 'This logstore has no index') } })
    const view = await open()
    expect((await within(view).findByTestId('sls-problem')).textContent).toContain('This logstore has no index')
  })

  it('a bad query: SLS\'s own message', async () => {
    tauri.answer = answerSls({ sls_logs: () => { throw opsError('QUERY_ERROR', 'The query is not valid: line 1:5 mismatched input') } })
    render(<OpsModule active />)
    fireEvent.click((await screen.findAllByTestId('sls-logstore'))[0]!)
    expect((await screen.findByTestId('sls-problem')).textContent).toContain('line 1:5 mismatched input')
  })

  it('throttled: says so, and Retry runs the query again', async () => {
    let throttle = true
    tauri.answer = answerSls({ sls_histogram: (a) => { if (throttle) throw opsError('TOO_FREQUENT', 'Too many queries'); return answerSls()('sls_histogram', { args: a }) } })
    render(<OpsModule active />)
    fireEvent.click((await screen.findAllByTestId('sls-logstore'))[0]!)
    const problem = await screen.findByTestId('sls-problem')
    expect(problem.textContent).toContain('Too many queries')
    throttle = false
    fireEvent.click(within(problem).getByText('Retry'))
    await waitFor(() => expect(screen.queryByTestId('sls-problem')).toBeNull())
  })

  it('no AccessKey: the fix is offered right here', async () => {
    tauri.answer = answerSls({ sls_projects: () => { throw opsError('NO_CREDENTIALS', 'No AccessKey') } })
    render(<OpsModule active />)
    const note = await screen.findByTestId('sls-projects-problem')
    fireEvent.click(within(note).getByTestId('ops-fix-here'))
    expect(await screen.findByTestId('ops-connect-panel-form')).toBeTruthy()
  })

  it('not configured: the connection opens on its form instead of the logs', async () => {
    tauri.answer = answerSls({ sls_settings_get: () => null })
    render(<OpsModule active />)
    expect((await screen.findByTestId('ops-connect')).getAttribute('data-reason')).toBe('address')
    expect(screen.queryByTestId('sls-pane')).toBeNull()
  })
})

// A made-up worker's log: a time and process before the JSON, and its record written as a JSON string inside it.
const RECORD = {
  resource: { attributes: { service: 'checkout-worker' } },
  severityText: 'WARN',
  body: 'timeout of 3000ms exceeded',
  attributes: {
    context: 'BillingClient',
    err: { message: 'timeout', stack: 'Error: timeout\n    at call (client.js:10:5)\n    at run (worker.js:20:7)', config: { method: 'post', data: { orderId: 'order-42', amount: '50' } } },
  },
}
const JSON_CONTENT = `10:37:25 9|checkout-worker  | ${JSON.stringify({ message: `${JSON.stringify(RECORD)}\n`, type: 'out', process_id: 9 })}`
// A plain line that only ends in braces stays text.
const ENDS_IN_BRACES = 'ERROR payment failed, context={}'
const withJson = () => answerSls({ sls_logs: () => ({ logs: [log(0), log(1, { fields: { _namespace_: 'payment', content: JSON_CONTENT } }), log(2, { fields: { _namespace_: 'payment', content: ENDS_IN_BRACES } })], count: 3, complete: true, processedRows: 3, elapsedMs: 3 }) })

describe('Ops › 日志: a log that holds JSON', () => {
  beforeEach(() => { tauri.answer = withJson() })
  const jsonRow = (view: HTMLElement) => within(view).getAllByTestId('sls-log')[1]!
  const button = (row: HTMLElement, name: string) => within(row).getByRole('button', { name })
  const findBox = async () => {
    fireEvent.keyDown(document, { key: 'f', metaKey: true })
    const find = await screen.findByTestId('sls-find')
    return { find, input: within(find).getByTestId('sls-find-input'), count: () => within(find).getByTestId('sls-find-count').textContent }
  }

  it('shows an object, not escaped text: the text before it as a label, an unpacked JSON string marked, two levels open and the rest folded to a preview', async () => {
    const view = await open()
    const row = jsonRow(view)
    expect(row.textContent).not.toContain('\\')
    expect(within(row).getByTestId('sls-object-label').textContent).toBe('10:37:25 9|checkout-worker')
    expect(within(row).getAllByTestId('sls-object-unpacked').map((one) => one.textContent)).toEqual(['Was a JSON string, unpacked'])
    expect(button(row, 'Fold content').getAttribute('aria-expanded')).toBe('true')
    expect(button(row, 'Fold message').getAttribute('aria-expanded')).toBe('true')
    expect(button(row, 'Open attributes').getAttribute('aria-expanded')).toBe('false')
    expect(within(row).getAllByTestId('sls-object-preview').map((one) => one.textContent)).toEqual(['{ attributes: {…} }', '{ context: "BillingClient", err: {…} }'])
    for (const line of ['severityText: "WARN"', 'body: "timeout of 3000ms exceeded"', 'process_id: 9']) expect(within(row).getByTestId('sls-object').textContent).toContain(line)
    // A log without JSON is drawn as it always was.
    expect(within(within(view).getAllByTestId('sls-log')[0]!).queryByTestId('sls-object')).toBeNull()
    expect(within(within(view).getAllByTestId('sls-log')[0]!).getAllByTestId('sls-value').map((one) => one.textContent)).toEqual(['payment', 'payment-service-7d9f8c6b5-x2kq0', 'INFO handled request 0 creditAlert'])
    expect(within(within(view).getAllByTestId('sls-log')[2]!).queryByTestId('sls-object')).toBeNull()
    expect(within(within(view).getAllByTestId('sls-log')[2]!).getAllByTestId('sls-value').map((one) => one.textContent)).toEqual(['payment', ENDS_IN_BRACES])

    // A click opens a folded part; a long string shows its first line, the rest on request.
    fireEvent.click(button(row, 'Open attributes'))
    fireEvent.click(within(row).getAllByTestId('sls-object-preview').find((one) => one.textContent?.startsWith('{ message'))!)
    const more = within(row).getByTestId('sls-object-lines')
    expect(more.textContent).toBe('Show the other 2 lines')
    expect(row.textContent).toContain('Error: timeout')
    expect(row.textContent).not.toContain('worker.js')
    fireEvent.click(more)
    expect(row.textContent).toContain('at run (worker.js:20:7)')
    // 恢复折叠 folds back to the first look; 全部展开 opens everything, long strings too.
    fireEvent.click(within(row).getByTestId('sls-object-fold-back'))
    expect(button(row, 'Open attributes')).toBeTruthy()
    fireEvent.click(within(row).getByTestId('sls-object-expand-all'))
    expect(row.textContent).toContain('orderId: "order-42"')
    expect(row.textContent).toContain('worker.js')
    expect(row.textContent).not.toContain('\\')
  })

  it('a Node inspect object and `key: value` lines unfold too: the first text as a label, JSON strings and blocks as levels, ⌘F and 原文 as for JSON', async () => {
    tauri.answer = answerSls({ sls_logs: () => ({ logs: [log(0, { fields: { _namespace_: 'payment', content: looseLogs.shapeA } }), log(1, { fields: { _namespace_: 'payment', content: looseLogs.shapeB } })], count: 2, complete: true, processedRows: 2, elapsedMs: 2 }) })
    const view = await open()
    const [a, b] = within(view).getAllByTestId('sls-log') as [HTMLElement, HTMLElement]
    expect(within(a).getByTestId('sls-object-label').textContent).toBe('2026-11-29T05:24:17.108Z API request / response:')
    // The field itself was Node's text (its mark leads), and two JSON strings inside it were unpacked.
    expect(within(a).getAllByTestId('sls-object-unpacked').map((one) => one.textContent)).toEqual(['Node print format, unpacked', 'Was a JSON string, unpacked', 'Was a JSON string, unpacked'])
    for (const line of ['action: "DepositEndpointHandler.createProposalV2"', 'timeTaken: "1446.506ms"', 'proposalId: "100"', 'merchantFee: 0']) expect(within(a).getByTestId('sls-object').textContent).toContain(line)
    expect(within(b).getByTestId('sls-object-label').textContent).toBe('/riskcontrol.DepositLimitService/CheckPlayerDepositLimit')
    for (const line of ['tokenPlayerId: undefined', 'loginTokenPlayerId: null', 'traceparent: [']) expect(within(b).getByTestId('sls-object').textContent).toContain(line)
    // ⌘F opens the fold that holds a match.
    expect(button(a, 'Open cardList').getAttribute('aria-expanded')).toBe('false')
    const { input, count } = await findBox()
    fireEvent.change(input, { target: { value: 'rate' } })
    await waitFor(() => expect(count()).toBe('1/1'))
    expect(button(a, 'Fold cardList').getAttribute('aria-expanded')).toBe('true')
    // The list of what was found goes first, then the box.
    fireEvent.keyDown(input, { key: 'Escape' })
    fireEvent.keyDown(input, { key: 'Escape' })
    // 原文 is the text as it always was (its first lines, 展开全部 for the rest), and copy copies all of it.
    fireEvent.click(within(within(b).getByTestId('sls-object-mode')).getByRole('radio', { name: 'Original text' }))
    const raw = within(b).getAllByTestId('sls-value').find((one) => one.textContent?.startsWith('/riskcontrol'))!
    expect(looseLogs.shapeB.startsWith(raw.textContent!)).toBe(true)
    fireEvent.click(raw)
    fireEvent.click(within(screen.getByTestId('sls-value-menu')).getByTestId('sls-menu-copy'))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(looseLogs.shapeB))
  })

  it('several application logs in one log (pm2 JSON mode) show one a line, as a table, a timeline or cards; one log a line (after the fix) reads the same', async () => {
    tauri.answer = answerSls({ sls_logs: () => ({ logs: [log(0, { fields: { _namespace_: 'fpms-nt', content: appLogs.pm2Batch } }), log(1, { fields: { _namespace_: 'fpms-nt', content: appLogs.afterFixPm2Text } })], count: 2, complete: true, processedRows: 2, elapsedMs: 3 }) })
    const view = await open()
    const [batch, after] = within(view).getAllByTestId('sls-log') as [HTMLElement, HTMLElement]
    expect(within(batch).getByTestId('sls-app-logs-count').textContent).toBe('6 app logs')
    expect(within(batch).getByTestId('sls-app-logs').dataset.layout).toBe('table')
    const rows = (): HTMLElement[] => within(batch).getAllByTestId('sls-app-log')
    expect(rows().map((one) => within(one).getByTestId('sls-app-log-level').textContent)).toEqual(['35', 'INFO', 'WARN', '35', 'WARN', 'INFO'])
    expect(rows().map((one) => one.dataset.tone)).toEqual(['plain', 'info', 'warn', 'plain', 'warn', 'info'])
    expect(rows()[0]!.textContent).toContain('11:43:31.226')
    expect(rows()[0]!.textContent).toContain('[LoginConfigCacheManager] Cached login config data')
    expect(batch.textContent).not.toContain('\\')
    // [MKT] {…}: the text before the JSON as a label, the JSON as a preview; the RPC log's first line as its label.
    expect(rows()[1]!.textContent).toMatch(/\[MKT\]\{ provider: "unknown"/)
    // A row opens its fields; ⌘F opens the row that holds a match.
    fireEvent.click(button(rows()[1]!, 'Open app log 2'))
    expect(within(rows()[1]!).getByTestId('sls-object-inner-label').textContent).toBe('[MKT]')
    expect(rows()[1]!.textContent).toContain('span_id: "89abcdef01234567"')
    expect(button(rows()[5]!, 'Open app log 6').getAttribute('aria-expanded')).toBe('false')
    const { input, count } = await findBox()
    fireEvent.change(input, { target: { value: 'STATUS_SUCCESS' } })
    await waitFor(() => expect(count()).toBe('1/1'))
    expect(button(rows()[5]!, 'Fold app log 6').getAttribute('aria-expanded')).toBe('true')
    expect(within(rows()[5]!).getAllByTestId('sls-object-inner-label').map((one) => one.textContent)).toContain('/auth.FrontendAuthService/PlayerLoginOrRegisterWithSMS')
    // The list of what was found goes first, then the box.
    fireEvent.keyDown(input, { key: 'Escape' })
    fireEvent.keyDown(input, { key: 'Escape' })
    // The switch changes how they show, here and in 显示设置, and is kept.
    fireEvent.click(within(within(batch).getByTestId('sls-app-logs-view')).getByRole('radio', { name: 'Timeline' }))
    await waitFor(() => expect(within(batch).getByTestId('sls-app-logs').dataset.layout).toBe('timeline'))
    expect(readLocal().sls?.display?.appLogs).toBe('timeline')
    expect(rows()[2]!.textContent).toContain('[KafkaProducerService] producer not initialized, skipping message')
    fireEvent.click(within(within(batch).getByTestId('sls-app-logs-view')).getByRole('radio', { name: 'Cards' }))
    await waitFor(() => expect(within(batch).getByTestId('sls-app-logs').dataset.layout).toBe('cards'))
    expect(rows()[3]!.textContent).toContain('kafkaMessage')
    // 原文 is the content as it always was.
    fireEvent.click(within(within(batch).getByTestId('sls-object-mode')).getByRole('radio', { name: 'Original text' }))
    expect(within(batch).getAllByTestId('sls-value').find((one) => one.textContent?.startsWith('11:43:32'))!.textContent).toBe(appLogs.pm2Batch)
    // After the fix, one log a line: the pm2 label, then the log, its time and level read the same way.
    expect(within(after).getByTestId('sls-object-label').textContent).toBe('15:00:58 2|settlementServer')
    expect(within(after).getByTestId('sls-object-app-log').textContent).toBe('15:00:57.445INFO')
    expect(within(after).getByTestId('sls-object').textContent).toContain('msg: "Refreshed LIMIT_CONCURRENT_CALL_FUNCTIONS cache with 14 functions"')
  })

  it('原文 is the text as it always was, with its menu (copy gives the original); a value in the object has its own menu', async () => {
    const view = await open()
    const row = jsonRow(view)
    fireEvent.click(within(row).getAllByTestId('sls-object-value').find((one) => one.textContent === '"WARN"')!)
    expect(within(screen.getByTestId('sls-value-menu')).getByTestId('sls-value-menu-value').textContent).toBe('WARN')
    fireEvent.click(within(screen.getByTestId('sls-value-menu')).getByTestId('sls-menu-add'))
    await waitFor(() => expect(lastLogs().query).toBe('content: "WARN"'))
    await waitFor(() => expect(within(view).queryAllByTestId('sls-object')).toHaveLength(1))
    const again = jsonRow(view)
    fireEvent.click(within(within(again).getByTestId('sls-object-mode')).getByRole('radio', { name: 'Original text' }))
    expect(within(again).queryByTestId('sls-object')).toBeNull()
    const raw = within(again).getAllByTestId('sls-value').find((one) => one.textContent?.startsWith('10:37:25'))!
    expect(raw.textContent).toBe(JSON_CONTENT)
    fireEvent.click(raw)
    fireEvent.click(within(screen.getByTestId('sls-value-menu')).getByTestId('sls-menu-copy'))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(JSON_CONTENT))
    fireEvent.click(within(within(again).getByTestId('sls-object-mode')).getByRole('radio', { name: 'Object' }))
    expect(within(again).getByTestId('sls-object')).toBeTruthy()
  })

  it('⌘F finds inside folded parts: the fold and every fold around it open, next and previous go there; closing the find leaves them open', async () => {
    const view = await open()
    const row = jsonRow(view)
    const { find, input, count } = await findBox()
    fireEvent.change(input, { target: { value: 'ORDER-42' } })
    await waitFor(() => expect(count()).toBe('1/1'))
    expect(window.getSelection()?.toString()).toBe('order-42')
    expect(row.hasAttribute('data-find-current')).toBe(true)
    for (const name of ['Fold attributes', 'Fold err', 'Fold config', 'Fold data']) expect(button(row, name).getAttribute('aria-expanded')).toBe('true')
    expect(button(row, 'Open resource')).toBeTruthy()
    // In the rest of a long string: its other lines open. What was opened for the text before (config) folds again.
    fireEvent.change(input, { target: { value: 'worker.js' } })
    await waitFor(() => expect(count()).toBe('1/1'))
    expect(window.getSelection()?.toString()).toBe('worker.js')
    expect(button(row, 'Open config')).toBeTruthy()
    // Three in the log; next and previous step through them in order. Once typing pauses, the stack's other lines,
    // opened for worker.js, fold again: this match is in its first line.
    fireEvent.change(input, { target: { value: 'timeout' } })
    await waitFor(() => expect(within(row).getByTestId('sls-object-lines').textContent).toBe('Show the other 2 lines'))
    await waitFor(() => expect(count()).toBe('1/3'))
    // The first ↩ goes to the one lit in the list and closes it; the next ones step on.
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(count()).toBe('2/3')
    expect(window.getSelection()?.anchorNode?.parentElement?.closest('[data-testid="sls-object-value"]')?.textContent).toBe('"timeout"')
    fireEvent.click(within(find).getByTestId('sls-find-next'))
    expect(window.getSelection()?.anchorNode?.parentElement?.closest('[data-testid="sls-object-value"]')?.textContent).toBe('Error: timeout')
    fireEvent.click(within(find).getByTestId('sls-find-prev'))
    expect(count()).toBe('2/3')
    // The view's own words (counts, marks, buttons) are not found.
    fireEvent.change(input, { target: { value: 'items' } })
    await waitFor(() => expect(count()).toBe('0/0'))
    // A fold closed by hand while finding stays closed: what it hides is not found until it is opened again.
    fireEvent.change(input, { target: { value: 'worker.js' } })
    await waitFor(() => expect(count()).toBe('1/1'))
    fireEvent.click(button(row, 'Fold err'))
    await waitFor(() => expect(count()).toBe('0/0'))
    fireEvent.click(button(row, 'Open err'))
    await waitFor(() => expect(count()).toBe('1/1'))
    fireEvent.click(button(row, 'Fold err'))
    await waitFor(() => expect(count()).toBe('0/0'))
    // Esc closes the find: what it opened stays open to be read on, what was folded by hand stays folded.
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByTestId('sls-find')).toBeNull()
    expect(button(row, 'Fold attributes').getAttribute('aria-expanded')).toBe('true')
    expect(button(row, 'Open err')).toBeTruthy()
    fireEvent.click(within(row).getByTestId('sls-object-fold-back'))
    expect(button(row, 'Open attributes')).toBeTruthy()
  })

  it('⌘F understands "quoted" phrases and AND: every term is found; without either, the text as typed, as before', async () => {
    tauri.answer = answerSls()
    await open()
    const { input, count } = await findBox()
    // creditAlert in logs 0, 2 and 3 (case ignored); "request 2" in log 2.
    fireEvent.change(input, { target: { value: '"request 2" AND creditalert' } })
    await waitFor(() => expect(count()).toBe('1/4'))
    fireEvent.change(input, { target: { value: 'request 2 creditalert' } })
    await waitFor(() => expect(count()).toBe('1/1'))
    fireEvent.change(input, { target: { value: 'request 2 and creditalert' } })
    await waitFor(() => expect(count()).toBe('1/4'))
  })

  it('搜全部日志 puts the find\'s terms in the query box as an SLS query and runs it here, same time; the query before is in 最近的查询', async () => {
    tauri.answer = answerSls()
    await open()
    const first = lastLogs()
    // Typed, not run: kept as well.
    fireEvent.change(screen.getByTestId('sls-query'), { target: { value: 'level: ERROR' } })
    const { find, input } = await findBox()
    const all = within(find).getByTestId('sls-find-search-all') as HTMLButtonElement
    expect(all.disabled).toBe(true)
    fireEvent.change(input, { target: { value: '"order id" AND 12345' } })
    fireEvent.click(all)
    await waitFor(() => expect(lastLogs().query).toBe('"order id" and 12345'))
    expect(lastLogs()).toMatchObject({ project: 'demo-prod-logs', logstore: 'payment-service-prod', from: first.from, to: first.to })
    expect((screen.getByTestId('sls-query') as HTMLTextAreaElement).value).toBe('"order id" and 12345')
    expect((within(screen.getByTestId('sls-find')).getByTestId('sls-find-input') as HTMLInputElement).value).toBe('"order id" AND 12345')
    fireEvent.click(screen.getByTestId('sls-history'))
    expect(screen.getAllByTestId('sls-history-item').map((one) => one.textContent)).toEqual(['"order id" and 12345', 'level: ERROR'])
    fireEvent.click(screen.getAllByTestId('sls-history-item')[1]!)
    await waitFor(() => expect(lastLogs().query).toBe('level: ERROR'))
  })

  it('typing in ⌘F over 100 logs holding JSON: no object is drawn again until typing pauses, one or two letters open nothing, and every key stays quick', async () => {
    tauri.answer = answerSls({ sls_logs: () => ({ logs: Array.from({ length: 100 }, (_, i) => log(i, { fields: { _namespace_: 'payment', content: JSON_CONTENT } })), count: 100, complete: true, processedRows: 100, elapsedMs: 3 }) })
    const view = await open()
    await waitFor(() => expect(within(view).getAllByTestId('sls-object')).toHaveLength(100))
    const opened = () => within(view).getAllByTestId('sls-object-twisty').filter((one) => one.getAttribute('aria-expanded') === 'true').length
    const atFirst = opened()
    const touched = new MutationObserver(() => undefined)
    for (const one of within(view).getAllByTestId('sls-object')) touched.observe(one, { subtree: true, childList: true, characterData: true, attributes: true })
    const { input, count } = await findBox()
    const type = (text: string): number[] => [...text].map((_, i) => { const start = performance.now(); fireEvent.change(input, { target: { value: text.slice(0, i + 1) } }); return performance.now() - start })
    const pause = () => act(() => new Promise((done) => setTimeout(done, 400)))

    // Typed without a pause: the find marks what is shown at every key; the objects are not drawn again.
    const keys = type('order-42')
    expect(touched.takeRecords()).toHaveLength(0)
    // Typing pauses: the folds that hold a match open (attributes, err, config and data in each log), only those.
    const typed = performance.now()
    await waitFor(() => expect(count()).toBe('1/100'), { timeout: 5000 })
    const settled = performance.now() - typed
    expect(opened()).toBe(atFirst + 4 * 100)
    touched.disconnect()

    // One or two letters would open nearly everything: they open nothing (what the find opened folds again), three do.
    fireEvent.change(input, { target: { value: 'o' } })
    await waitFor(() => expect(opened()).toBe(atFirst), { timeout: 5000 })
    expect(count()).not.toBe('0/0')
    fireEvent.change(input, { target: { value: 'or' } })
    await pause()
    expect(opened()).toBe(atFirst)
    fireEvent.change(input, { target: { value: 'ord' } })
    await waitFor(() => expect(opened()).toBe(atFirst + 4 * 100), { timeout: 5000 })

    console.info(`[sls perf] typing "order-42" over 100 JSON logs: each key ${keys.map((ms) => ms.toFixed(0)).join(' ')} ms; what holds it opened ${settled.toFixed(0)} ms after the last key`)
    // jsdom is several times slower than the app's WebKit; these leave room for a busy machine.
    expect([...keys].sort((a, b) => a - b)[keys.length >> 1]).toBeLessThan(600)
    expect(Math.max(...keys)).toBeLessThan(1200)
    expect(settled).toBeLessThan(4000)
  }, 30_000)

  it('显示设置 › JSON 默认显示: 原文 is kept in Penguin’s storage and shows every JSON value as its text, now and next time', async () => {
    const view = await open()
    expect(within(jsonRow(view)).getByTestId('sls-object')).toBeTruthy()
    fireEvent.click(within(view).getByTestId('sls-display'))
    const choice = await screen.findByTestId('sls-display-json')
    expect(within(choice).getByRole('radio', { name: 'Object' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(within(choice).getByRole('radio', { name: 'Original text' }))
    expect(readLocal().sls?.display?.json).toBe('raw')
    await waitFor(() => expect(within(jsonRow(view)).queryByTestId('sls-object')).toBeNull())
    expect(within(jsonRow(view)).getAllByTestId('sls-value').some((one) => one.textContent === JSON_CONTENT)).toBe(true)
    // One value can still be turned by hand.
    fireEvent.click(within(within(jsonRow(view)).getByTestId('sls-object-mode')).getByRole('radio', { name: 'Object' }))
    expect(within(jsonRow(view)).getByTestId('sls-object')).toBeTruthy()
  })

  it('JSON 默认显示 kept as 原文 is how the page opens', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls', sls: { display: { ...DEFAULT_DISPLAY, json: 'raw' } } }))
    const view = await open()
    expect(within(jsonRow(view)).queryByTestId('sls-object')).toBeNull()
    expect(within(within(jsonRow(view)).getByTestId('sls-object-mode')).getByRole('radio', { name: 'Original text' }).getAttribute('aria-checked')).toBe('true')
  })

  it('a display change the AI made (settings_sls_display_set) shows on the open page at once, in its settings too', async () => {
    const view = await open()
    const time = () => within(view).getAllByTestId('sls-log-time')[0]!.textContent
    const before = time()
    await act(async () => { await applyAiSettings('sls_display', { timeFormat: 'full', json: 'raw', hiddenTags: ['source'] }) })
    expect(time()).not.toBe(before)
    expect(time()).toMatch(/^2026-11-26 10:37:2\d$/)
    expect(within(jsonRow(view)).queryByTestId('sls-object')).toBeNull()
    fireEvent.click(within(view).getAllByTestId('sls-display')[0]!)
    const panel = within(view).getAllByTestId('sls-display-panel')[0]!
    expect(within(within(panel).getByTestId('sls-display-time')).getByRole('radio', { name: '2026-11-26 00:30:01' }).getAttribute('aria-checked')).toBe('true')
    expect((within(panel).getByTestId('sls-display-tag-source') as HTMLInputElement).checked).toBe(false)
    // And a change made on the page is kept the same way (one writer for both).
    fireEvent.click(within(within(panel).getByTestId('sls-display-time')).getByRole('radio', { name: 'ISO 8601' }))
    expect(readLocal().sls?.display).toEqual({ wrap: true, timeFormat: 'iso', json: 'raw', colour: true, appLogs: 'table', hiddenTags: ['source'] })
  })
})

describe('Ops › 日志: the page around the rows', () => {
  it('the list makes room at its top while ⌘F is open, and takes it back when it closes', async () => {
    const view = await open()
    const list = within(view).getByTestId('sls-log-scroller').firstElementChild as HTMLElement
    expect(list.className).not.toContain('pt-12')
    fireEvent.keyDown(document, { key: 'f', metaKey: true })
    await screen.findByTestId('sls-find')
    expect(list.className).toContain('pt-12')
    expect(list.className).toContain('max-[767px]:pt-16')
    fireEvent.keyDown(within(screen.getByTestId('sls-find')).getByTestId('sls-find-input'), { key: 'Escape' })
    expect(list.className).not.toContain('pt-12')
  })

  it('every log’s names column is the page’s longest shown name, one more for its colon, at most 24', async () => {
    const view = await open()
    const list = within(view).getByTestId('sls-log-scroller').firstElementChild as HTMLElement
    // _namespace_ (11) is the longest of _namespace_, _pod_name_ and content.
    expect(list.style.getPropertyValue('--sls-names')).toBe('12ch')
  })
})

describe('tabs', () => {
  const tab = (id: string, patch: Partial<SlsTab> = {}): SlsTab => ({ id, project: 'p', logstore: `s-${id}`, ...patch })
  const one = (tabs: SlsTab[], active?: string): SlsTabs => ({ tabs, active })

  it('kept with investigations (排查), the one shown gives its tabs; the others stay kept, never deleted', () => {
    const cases = [{ id: 'c1', name: 'Everyday', tabs: [tab('a')], active: 'a' }, { id: 'c2', name: 'Payments', tabs: [tab('b'), tab('c', { logRan: true } as unknown as Partial<SlsTab>)], active: 'c' }]
    const up = upgradeSls({ project: 'p', cases, caseId: 'c2' })
    expect(up.tabs!.map((t) => [t.id, t.placed])).toEqual([['b', undefined], ['c', true]])
    expect(up.active).toBe('c')
    expect(up.cases).toBe(cases)
    expect(up.caseId).toBe('c2')
    // No case shown kept (or one gone): the first; tabs kept already (or none at all) are as they are.
    expect(upgradeSls({ cases, caseId: 'gone' }).tabs!.map((t) => t.id)).toEqual(['a'])
    expect(upgradeSls({ tabs: [], cases }).tabs).toEqual([])
    expect(upgradeSls({})).toEqual({})
  })

  it('opening reuses a tab on the same logstore unless asked for a new one; the oldest unpinned goes past the limit', () => {
    const start = one([tab('a'), tab('b')], 'a')
    expect(openTab(start, tab('x', { logstore: 's-b' }), true)).toMatchObject({ active: 'b', tabs: start.tabs })
    expect(openTab(start, tab('x', { logstore: 's-b' }), false).tabs).toHaveLength(3)
    let full = one([tab('pin', { pinned: true }), ...Array.from({ length: MAX_TABS - 1 }, (_, i) => tab(`t${i}`))])
    full = openTab(full, tab('new'), false)
    expect(full.tabs).toHaveLength(MAX_TABS)
    expect(full.tabs.map((t) => t.id)).toContain('pin')
    expect(full.tabs.map((t) => t.id)).not.toContain('t0')
    expect(full.active).toBe('new')
  })

  it('closing shows the right-hand neighbour; close others keeps the pinned; pinned come first; duplicates sit next to the original', () => {
    const start = one([tab('a'), tab('b'), tab('c', { pinned: true })], 'b')
    expect(ordered(start.tabs).map((t) => t.id)).toEqual(['c', 'a', 'b'])
    expect(closeTab(start, 'b').active).toBe('a')
    expect(closeTab(one([tab('a'), tab('b'), tab('c')], 'a'), 'a').active).toBe('b')
    expect(closeTab(start, 'a').active).toBe('b')
    expect(closeOthers(start, 'a').tabs.map((t) => t.id)).toEqual(['a', 'c'])
    const copy = duplicateTab(one([tab('a', { query: 'q', notify: true, pinned: true }), tab('b')]), 'a', 'a2')
    expect(copy.tabs.map((t) => [t.id, t.query, Boolean(t.pinned), Boolean(t.notify)])).toEqual([['a', 'q', true, true], ['a2', 'q', false, false], ['b', undefined, false, false]])
    expect(copy.active).toBe('a2')
  })

  it('⌘1–⌘9 and ⌃Tab follow the order shown', () => {
    const start = one([tab('a'), tab('b'), tab('c', { pinned: true })], 'b')
    expect([nthTab(start, 1), nthTab(start, 2), nthTab(start, 9), nthTab(start, 5)]).toEqual(['c', 'a', 'b', undefined])
    expect([stepTab(start, 1), stepTab(start, -1)]).toEqual(['c', 'a'])
  })
})

describe('Ops › 日志 tabs', () => {
  const stored = (sls: object): void => setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls', sls }))

  it('comes back as it was left: its tabs, query, time and page', async () => {
    stored({ tabs: [{ id: 'ta', project: 'demo-prod-logs', logstore: 'payment-service-prod', query: 'level: ERROR', time: { preset: '1h' }, page: 3 }, { id: 'tb', project: 'demo-audit', logstore: 'risk-engine-prod', name: 'audit' }], active: 'ta' })
    render(<OpsModule active />)
    await waitFor(() => expect(argsOf('sls_logs').length).toBe(1))
    expect(lastLogs()).toMatchObject({ project: 'demo-prod-logs', logstore: 'payment-service-prod', query: 'level: ERROR', from: NOW_S - 3600, offset: 40 })
    expect(screen.getAllByTestId('sls-tab').map((t) => t.getAttribute('aria-label'))).toEqual(['demo-prod-logs / payment-service-prod', 'demo-audit / audit'])
    // A tab of another project than the one browsed says its project over its name.
    expect(screen.getAllByTestId('sls-tab-project').map((t) => t.textContent)).toEqual(['demo-audit'])
    // Page 3 is drawn once the count is (the logs' read alone is one page of four).
    expect((await screen.findByTestId('sls-page-3')).getAttribute('aria-current')).toBe('page')
    expect(screen.getByTestId('sls-project-name').textContent).toBe('demo-prod-logs')
    // The other tab is another project: the side list follows it.
    fireEvent.click(screen.getAllByTestId('sls-tab')[1]!)
    await waitFor(() => expect(screen.getByTestId('sls-project-name').textContent).toBe('demo-audit'))
    expect(readLocal().sls?.active).toBe('tb')
  })

  it('kept with investigations (排查): the tabs of the one shown are the row; the others are kept, not shown', async () => {
    const other = { id: 'c2', name: 'Other', tabs: [{ id: 'tc', project: 'demo-prod-logs', logstore: 'api-gateway-prod' }], active: 'tc' }
    stored({ cases: [{ id: 'c1', name: 'Payments slow', tabs: [{ id: 'ta', project: 'demo-prod-logs', logstore: 'payment-service-prod', query: 'level: ERROR' }, { id: 'tb', project: 'demo-prod-logs', logstore: 'risk-engine-prod' }], active: 'tb' }, other], caseId: 'c1' })
    render(<OpsModule active />)
    await waitFor(() => expect(lastLogs()).toMatchObject({ logstore: 'risk-engine-prod' }))
    expect(screen.getAllByTestId('sls-tab').map((t) => t.textContent)).toEqual(['payment-service-prod', 'risk-engine-prod'])
    expect(screen.getAllByTestId('sls-tab')[1]!.getAttribute('aria-selected')).toBe('true')
    // No investigation chip, list or names anywhere on the page.
    expect(screen.queryByTestId('sls-case')).toBeNull()
    expect(screen.getByTestId('sls-pane').textContent).not.toMatch(/Payments slow|Investigation|Everyday/)
    fireEvent.click(screen.getAllByTestId('sls-tab')[0]!)
    await waitFor(() => expect(readLocal().sls?.active).toBe('ta'))
    expect(readLocal().sls?.tabs?.map((t) => t.id)).toEqual(['ta', 'tb'])
    expect(readLocal().sls?.cases?.[1]).toEqual(other)
  })

  it('the last tab closed: the empty page lists this project\'s logstores right there', async () => {
    await open()
    fireEvent.click(screen.getByTestId('sls-tab-close'))
    await waitFor(() => expect(screen.queryAllByTestId('sls-tab')).toHaveLength(0))
    expect(screen.getByTestId('sls-pick')).toBeTruthy()
    // The empty page explains project → logstore in three steps and lists this project's logstores right there.
    const pickPage = screen.getByTestId('sls-pick')
    expect(within(pickPage).getByTestId('empty-steps').querySelectorAll('li')).toHaveLength(3)
    const listed = within(pickPage).getAllByTestId('sls-pick-logstore').map((one) => one.title)
    expect(listed).toContain('payment-service-prod')
    fireEvent.change(within(pickPage).getByTestId('sls-pick-find'), { target: { value: 'payment-service-prod' } })
    expect(within(pickPage).getAllByTestId('sls-pick-logstore').map((one) => one.title)).toEqual(['payment-service-prod'])
    // Not this project: the switch panel opens on its project list.
    fireEvent.click(within(pickPage).getByTestId('sls-pick-switch'))
    expect(await screen.findByTestId('sls-switch-panel')).toBeTruthy()
    fireEvent.click(screen.getByTestId('sls-switch-close'))
    await waitFor(() => expect(screen.queryByTestId('sls-switch-panel')).toBeNull())
    // A logstore picked there is a tab again.
    fireEvent.click(within(pickPage).getAllByTestId('sls-pick-logstore')[0]!)
    await waitFor(() => expect(screen.getAllByTestId('sls-tab').map((t) => t.textContent)).toEqual(['payment-service-prod']))
  })

  it('right click on a tab: rename, pin (first, no ×, kept by close others), duplicate, close; nothing to move', async () => {
    await open()
    const menu = (at = 0) => { fireEvent.contextMenu(screen.getAllByTestId('sls-tab-cell')[at]!, { clientX: 10, clientY: 10 }); return screen.getByTestId('sls-tab-menu') }
    fireEvent.click(within(menu()).getByTestId('sls-tab-menu-rename'))
    fireEvent.change(screen.getByTestId('sls-tab-rename'), { target: { value: 'pay errors' } })
    fireEvent.keyDown(screen.getByTestId('sls-tab-rename'), { key: 'Enter' })
    await waitFor(() => expect(screen.getAllByTestId('sls-tab')[0]!.textContent).toBe('pay errors'))
    fireEvent.click(within(menu()).getByTestId('sls-tab-menu-duplicate'))
    await waitFor(() => expect(screen.getAllByTestId('sls-tab')).toHaveLength(2))
    fireEvent.click(within(menu(1)).getByTestId('sls-tab-menu-pin'))
    await waitFor(() => expect(screen.getAllByTestId('sls-tab-cell')[0]!.getAttribute('data-pinned')).toBe('true'))
    expect(within(screen.getAllByTestId('sls-tab-cell')[0]!).queryByTestId('sls-tab-close')).toBeNull()
    fireEvent.click(within(screen.getByTestId('sls-logstores')).getAllByTestId('sls-logstore').find((b) => b.textContent === 'risk-engine-prod')!)
    await waitFor(() => expect(screen.getAllByTestId('sls-tab')).toHaveLength(3))
    fireEvent.click(within(menu(2)).getByTestId('sls-tab-menu-close-others'))
    await waitFor(() => expect(screen.getAllByTestId('sls-tab').map((t) => t.textContent)).toEqual(['pay errors', 'risk-engine-prod']))
    const items = [...menu(1).querySelectorAll('[role^="menuitem"]')].map((item) => item.getAttribute('data-testid'))
    expect(items).toEqual(['sls-tab-menu-rename', 'sls-tab-menu-duplicate', 'sls-tab-menu-pin', 'sls-tab-menu-notify', 'sls-tab-menu-close-others', 'sls-tab-menu-close'])
    fireEvent.click(within(screen.getByTestId('sls-tab-menu')).getByTestId('sls-tab-menu-close'))
    await waitFor(() => expect(screen.getAllByTestId('sls-tab')).toHaveLength(1))
    expect(readLocal().sls?.tabs?.map((t) => [t.logstore, t.name, Boolean(t.pinned)])).toEqual([['payment-service-prod', 'pay errors', true]])
    expect(readLocal().sls?.cases).toBeUndefined()
    // ⌘W does not close a pinned tab.
    fireEvent.keyDown(document, { key: 'w', metaKey: true })
    expect(screen.getAllByTestId('sls-tab')).toHaveLength(1)
  })

  it('⌘K searches every project\'s logstores and opens one; ⌘W closes it; ⌘1 shows the first', async () => {
    await open()
    fireEvent.keyDown(document, { key: 'k', metaKey: true })
    const input = await screen.findByLabelText('Search the logstores of every project')
    await waitFor(() => expect(plainOf('sls_logstores').map((a) => (a.args as { project: string }).project).sort()).toEqual(['demo-audit', 'demo-prod-logs']))
    fireEvent.change(input, { target: { value: 'audit/risk' } })
    await waitFor(() => expect(screen.getAllByTestId('sls-palette-title').map((t) => t.textContent)).toEqual(['risk-engine-prod']))
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(screen.getAllByTestId('sls-tab')).toHaveLength(2))
    expect(screen.getByTestId('sls-project-name').textContent).toBe('demo-audit')
    await waitFor(() => expect(lastLogs()).toMatchObject({ project: 'demo-audit', logstore: 'risk-engine-prod' }))
    fireEvent.keyDown(document, { key: 'w', metaKey: true })
    await waitFor(() => expect(screen.getAllByTestId('sls-tab')).toHaveLength(1))
    fireEvent.keyDown(document, { key: '1', metaKey: true })
    expect(screen.getAllByTestId('sls-tab')[0]!.getAttribute('aria-selected')).toBe('true')
  })

  it('切换: a centred project picker; a click on a project switches the side list to it, a logstore there opens it in a tab', async () => {
    await open()
    fireEvent.click(screen.getByTestId('sls-switch'))
    const panel = screen.getByTestId('sls-switch-panel')
    fireEvent.click(within(panel).getAllByTestId('sls-switch-project').find((b) => b.textContent?.startsWith('demo-audit'))!)
    await waitFor(() => expect(screen.queryByTestId('sls-switch-panel')).toBeNull())
    expect(screen.getByTestId('sls-project-name').textContent).toBe('demo-audit')
    fireEvent.click((await within(screen.getByTestId('sls-logstores')).findAllByTestId('sls-logstore')).find((b) => b.textContent === 'api-gateway-prod')!)
    await waitFor(() => expect(lastLogs()).toMatchObject({ project: 'demo-audit', logstore: 'api-gateway-prod' }))
    expect(plainOf('sls_regions')).toEqual([{ accessKeyId: null, accessKeySecret: null, securityToken: null }])
  })

  it('有新日志就提醒: a hidden marked tab is counted every minute from when it was left; showing it clears the count', async () => {
    const ticks: Array<() => void> = []
    const real = window.setInterval.bind(window)
    const every = vi.spyOn(window, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => { if (ms !== WATCH_MS) return real(fn, ms); ticks.push(fn); return 0 }) as unknown as typeof window.setInterval)
    stored({ tabs: [{ id: 'ta', project: 'demo-prod-logs', logstore: 'payment-service-prod', query: 'level: ERROR | select count(*)', notify: true }, { id: 'tb', project: 'demo-prod-logs', logstore: 'api-gateway-prod' }], active: 'tb' })
    render(<OpsModule active />)
    await waitFor(() => expect(argsOf('sls_logs').length).toBe(1))
    await waitFor(() => expect(ticks.length).toBeGreaterThan(0))
    vi.setSystemTime(NOW + 120_000)
    ticks.at(-1)!()
    const counted = () => argsOf('sls_histogram').filter((a) => a.logstore === 'payment-service-prod')
    await waitFor(() => expect(counted()).toHaveLength(1))
    expect(counted()[0]).toEqual({ project: 'demo-prod-logs', logstore: 'payment-service-prod', from: NOW_S, to: NOW_S + 120, query: 'level: ERROR', hint: false })
    expect((await screen.findByTestId('sls-tab-fresh')).textContent).toBe('93 new')
    fireEvent.click(screen.getAllByTestId('sls-tab')[0]!)
    await waitFor(() => expect(screen.queryByTestId('sls-tab-fresh')).toBeNull())
    every.mockRestore()
  })
})

describe('SLS connection', () => {
  it('set up right here with two fields: the region is found from the key, the AccessKey bound to its endpoint', async () => {
    let settings: unknown = null
    let held: unknown = { set: false, username: null, kind: null, secret: null }
    tauri.answer = answerSls({
      sls_settings_get: () => settings,
      ops_credential_status: () => held,
      sls_regions: () => [{ region: 'cn-hangzhou', endpoint: 'cn-hangzhou.log.aliyuncs.com', projects: 4 }],
    })
    tauri.answer = ((base) => (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'sls_settings_set') { settings = args.settings; return settings }
      if (cmd === 'sls_credential_set') { held = { set: true, username: args.accessKeyId, kind: 'token', secret: args.accessKeySecret, securityToken: args.securityToken }; return held }
      return base(cmd, args)
    })(tauri.answer)
    render(<OpsModule active />)
    const form = await screen.findByTestId('ops-connect-panel-form')
    // Only the two fields show; the endpoint and STS token wait under 更多.
    expect(within(form).queryByTestId('ops-connect-panel-endpoint')).toBeNull()
    fireEvent.change(within(form).getByTestId('ops-connect-panel-key-id'), { target: { value: 'LTAI-id' } })
    fireEvent.change(within(form).getByTestId('ops-connect-panel-key-secret'), { target: { value: 'the-secret' } })
    fireEvent.click(within(form).getByTestId('ops-connect-panel-save'))
    await waitFor(() => expect(plainOf('sls_credential_set')).toHaveLength(1))
    expect(plainOf('sls_regions')).toEqual([{ accessKeyId: 'LTAI-id', accessKeySecret: 'the-secret', securityToken: null }])
    expect(plainOf('sls_settings_set')).toEqual([{ settings: { endpoint: 'cn-hangzhou.log.aliyuncs.com', region: 'cn-hangzhou', defaultProject: null } }])
    expect(plainOf('sls_credential_set')).toEqual([{ accessKeyId: 'LTAI-id', accessKeySecret: 'the-secret', securityToken: null, expectedEndpoint: 'cn-hangzhou.log.aliyuncs.com' }])
    // Set up: the logs open.
    expect(await screen.findByTestId('sls-pane')).toBeTruthy()
  })

  it('用本机 SLS 的设置 fills the key; several regions are a choice; a typed endpoint is used as typed', async () => {
    tauri.answer = answerSls({
      sls_settings_get: () => null,
      ops_credential_status: () => ({ set: false, username: null, kind: null, secret: null }),
      sls_local_key: () => ({ accessKeyId: 'LTAI-local', accessKeySecret: 'local-secret', from: '~/.claude.json' }),
      sls_regions: () => [{ region: 'ap-southeast-1', endpoint: 'ap-southeast-1.log.aliyuncs.com', projects: 9 }, { region: 'cn-hongkong', endpoint: 'cn-hongkong.log.aliyuncs.com', projects: 2 }],
      sls_settings_set: (a) => a,
    })
    tauri.answer = ((base) => (cmd: string, args: Record<string, unknown>) => (cmd === 'sls_settings_set' ? args.settings : base(cmd, args)))(tauri.answer)
    render(<OpsModule active />)
    const form = await screen.findByTestId('ops-connect-panel-form')
    fireEvent.click(within(form).getByTestId('ops-connect-panel-import'))
    await waitFor(() => expect((within(form).getByTestId('ops-connect-panel-key-id') as HTMLInputElement).value).toBe('LTAI-local'))
    expect((within(form).getByTestId('ops-connect-panel-key-secret') as HTMLInputElement).value).toBe('local-secret')
    expect(within(form).getByTestId('ops-connect-panel-note').textContent).toContain('~/.claude.json')
    fireEvent.click(within(form).getByTestId('ops-connect-panel-save'))
    const choice = await within(form).findByTestId('ops-connect-panel-regions')
    expect(plainOf('sls_settings_set')).toEqual([])
    expect((within(choice).getByTestId('ops-connect-panel-region-ap-southeast-1') as HTMLInputElement).checked).toBe(true)
    fireEvent.click(within(choice).getByTestId('ops-connect-panel-region-cn-hongkong'))
    fireEvent.click(within(form).getByTestId('ops-connect-panel-save'))
    await waitFor(() => expect(plainOf('sls_credential_set')).toHaveLength(1))
    expect(plainOf('sls_settings_set')).toEqual([{ settings: { endpoint: 'cn-hongkong.log.aliyuncs.com', region: 'cn-hongkong', defaultProject: null } }])
    expect(plainOf('sls_regions')).toHaveLength(1)
  })

  it('nothing on this computer: says where it looked', async () => {
    tauri.answer = answerSls({ sls_settings_get: () => null, ops_credential_status: () => ({ set: false, username: null, kind: null, secret: null }), sls_local_key: () => null })
    render(<OpsModule active />)
    const form = await screen.findByTestId('ops-connect-panel-form')
    fireEvent.click(within(form).getByTestId('ops-connect-panel-import'))
    expect((await within(form).findByTestId('ops-connect-panel-note')).textContent).toContain('Codex')
    fireEvent.click(within(form).getByTestId('ops-connect-panel-more'))
    fireEvent.change(within(form).getByTestId('ops-connect-panel-endpoint'), { target: { value: 'my-vpc.log.aliyuncs.com' } })
    fireEvent.change(within(form).getByTestId('ops-connect-panel-key-id'), { target: { value: 'LTAI-id' } })
    fireEvent.change(within(form).getByTestId('ops-connect-panel-key-secret'), { target: { value: 's' } })
    fireEvent.click(within(form).getByTestId('ops-connect-panel-save'))
    await waitFor(() => expect(plainOf('sls_credential_set')).toHaveLength(1))
    expect(plainOf('sls_regions')).toEqual([])
    expect(plainOf('sls_settings_set')[0]).toMatchObject({ settings: { endpoint: 'my-vpc.log.aliyuncs.com' } })
  })

  it('shows everything in full with copy, tests the connection, and warns the AccessKey can be disabled', async () => {
    render(<SlsConnection settings={SETTINGS} held={HELD as never} onSettings={() => undefined} onChanged={() => undefined} testId="c" />)
    expect(screen.getByTestId('c-endpoint-value').textContent).toContain('ap-southeast-1.log.aliyuncs.com')
    expect(screen.getByTestId('c-key-id-value').textContent).toContain('LTAI-fixture-id')
    expect(screen.getByTestId('c-secret-value').textContent).toContain('fixture-secret')
    expect(screen.getByTestId('c-key-warn').textContent).toContain('disabled or rotated')
    fireEvent.click(screen.getByTestId('c-test'))
    await waitFor(() => expect(plainOf('ops_check')).toEqual([{ system: 'sls', site: null, env: null }]))
    await waitFor(() => expect(screen.getByTestId('c').getAttribute('data-state')).toBe('ok'))
  })

  it('is a choice of the settings export, with its words in both languages', () => {
    expect(EXPORT_CREDENTIALS).toContainEqual({ id: 'sls', area: 'sites' })
    expect(en['settingsPage.data.choice.sls']).toBeTruthy()
    expect(en['settingsPage.data.cmp.item.sls']).toBe('SLS')
  })
})

describe('performance', () => {
  it('100 logs with 200-line stacks draw fast, and a parent re-render redraws none of them', () => {
    const stack = ['ERROR boom', ...Array.from({ length: 200 }, (_, i) => `    at com.example.deep.Frame${i}.run(Frame.java:${i})`)].join('\n')
    const logs = Array.from({ length: 100 }, (_, i) => log(i, { fields: { _namespace_: 'payment', _pod_name_: 'p', content: stack, trace: `t-${i}` } }))
    const noop = (): void => undefined
    const List = (props: { tick: number }) => <div data-tick={props.tick}>{logs.map((one, i) => <LogRow key={i} log={one} n={i + 1} name={String(i)} display={DEFAULT_DISPLAY} open unfold={false} fields={null} onToggle={noop} onPick={noop} onContext={noop} onCopy={noop} />)}</div>
    const start = performance.now()
    const { rerender } = render(<List tick={0} />)
    const first = performance.now() - start
    const again = performance.now()
    rerender(<List tick={1} />)
    const second = performance.now() - again
    console.info(`[sls perf] 100 logs × 201-line stacks: first render ${first.toFixed(0)} ms, re-render ${second.toFixed(1)} ms`)
    expect(screen.getAllByTestId('sls-log')).toHaveLength(100)
    // Long stacks are folded to 8 lines until opened.
    expect(screen.getAllByTestId('sls-unfold')[0]!.textContent).toBe('Show all 201 lines')
    expect(first).toBeLessThan(3000)
    expect(second).toBeLessThan(first)
  })

  it('100 logs holding JSON: a closed log reads none of it, opened they draw fast, and a parent re-render redraws none', () => {
    const logs = Array.from({ length: 100 }, (_, i) => log(i, { fields: { _namespace_: 'payment', content: JSON_CONTENT } }))
    const noop = (): void => undefined
    const List = (props: { open: boolean; tick: number }) => <div data-tick={props.tick}>{logs.map((one, i) => <LogRow key={i} log={one} n={i + 1} name={String(i)} display={DEFAULT_DISPLAY} open={props.open} unfold={false} fields={null} onToggle={noop} onPick={noop} onContext={noop} onCopy={noop} />)}</div>
    const parse = vi.spyOn(JSON, 'parse')
    const { rerender } = render(<List open={false} tick={0} />)
    expect(parse).not.toHaveBeenCalled()
    const start = performance.now()
    rerender(<List open tick={0} />)
    const first = performance.now() - start
    const reads = parse.mock.calls.length
    const again = performance.now()
    rerender(<List open tick={1} />)
    const second = performance.now() - again
    parse.mockRestore()
    console.info(`[sls perf] 100 JSON logs opened: first render ${first.toFixed(0)} ms, re-render ${second.toFixed(1)} ms, ${reads} JSON reads`)
    expect(screen.getAllByTestId('sls-object')).toHaveLength(100)
    expect(first).toBeLessThan(3000)
    expect(second).toBeLessThan(first)
  })

  it('100 logs holding JSON: a find text that opens nothing in them draws none of them again', () => {
    const logs = Array.from({ length: 100 }, (_, i) => log(i, { fields: { _namespace_: 'payment', content: JSON_CONTENT } }))
    const noop = (): void => undefined
    const took: number[] = []
    const List = (props: { terms: readonly string[] | null }) => (
      <FindTerms.Provider value={props.terms}>
        <Profiler id="logs" onRender={(_id, _phase, actual) => { took.push(actual) }}>
          {logs.map((one, i) => <LogRow key={i} log={one} n={i + 1} name={String(i)} display={DEFAULT_DISPLAY} open unfold={false} fields={null} onToggle={noop} onPick={noop} onContext={noop} onCopy={noop} />)}
        </Profiler>
      </FindTerms.Provider>
    )
    const { rerender } = render(<List terms={[]} />)
    // Found nowhere, too short to open anything, then found where it is already shown (body): nothing to draw again.
    for (const terms of [['nothing like it'], ['ok'], ['3000ms']]) rerender(<List terms={terms} />)
    console.info(`[sls perf] 100 JSON logs, find texts that open nothing: first render ${took[0]!.toFixed(0)} ms, then ${took.slice(1).map((ms) => ms.toFixed(1)).join(', ')} ms`)
    for (const ms of took.slice(1)) expect(ms).toBeLessThan(took[0]! / 8)
  })
})

describe('opened from a penguin://open/sls link', () => {
  const NO_SEND = ['sls_settings_set', 'ops_credential_set', 'jenkins_trigger', 'jenkins_abort', 'vault_write', 'argocd_sync', 'argocd_restart', 'argocd_rollback']
  beforeEach(() => { resetOpenTargets(); setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'vault' })) })

  it('switches to the logs, opens the tab and runs its query; an older link\'s case is left aside; a second link lands beside it', async () => {
    render(<OpsModule active />)
    openLink(`penguin://open/sls?project=demo-prod-logs&logstore=payment-service-prod&query=level%3A+ERROR&from=${NOW_S - 600}&to=${NOW_S}&case=checkout`, 'ai')
    await waitFor(() => expect(screen.getAllByTestId('sls-log').length).toBeGreaterThan(0))
    expect(lastLogs()).toMatchObject({ project: 'demo-prod-logs', logstore: 'payment-service-prod', query: 'level: ERROR', from: NOW_S - 600, to: NOW_S })
    expect(screen.queryByTestId('sls-case')).toBeNull()
    // Its toast names the logstore, not the old 排查.
    expect(noticesNow().at(-1)?.text).toContain('payment-service-prod')
    expect(noticesNow().at(-1)?.text).not.toContain('checkout')
    openTarget({ module: 'sls', project: 'demo-prod-logs', logstore: 'risk-engine-prod', preset: '1h' }, 'ai')
    await waitFor(() => expect(screen.getAllByTestId('sls-tab').map((t) => t.textContent)).toEqual(['payment-service-prod', 'risk-engine-prod']))
    await waitFor(() => expect(lastLogs()).toMatchObject({ logstore: 'risk-engine-prod', from: NOW_S - 3600 }))
    expect(slsLocal().tabs!.map((one) => one.logstore)).toEqual(['payment-service-prod', 'risk-engine-prod'])
    expect(readLocal().sls!.cases).toBeUndefined()
    expect(tauri.calls.filter((c) => NO_SEND.includes(c.cmd))).toEqual([])
  })

  // CP UAT 2026-11-29: links of another order or page 2 were the same link; opened afresh they must land on those logs.
  it('a link with an order, page and page size reads exactly that page, in that order', async () => {
    render(<OpsModule active />)
    openLink(`penguin://open/sls?project=demo-prod-logs&logstore=payment-service-prod&query=level%3A+ERROR&from=${NOW_S - 600}&to=${NOW_S}&order=oldest&page=3&size=50`, 'ai')
    await waitFor(() => expect(lastLogs()).toMatchObject({ logstore: 'payment-service-prod', query: 'level: ERROR', from: NOW_S - 600, to: NOW_S, line: 50, offset: 100, reverse: false }))
  })

  // A log link opens at its log's own page (plan sls-open-in-place D11): the read carries the log, not the page's offset.
  it('a log link ignores the page it carries', async () => {
    tauri.answer = answerSls({ sls_logs: (a) => ({ logs: [log(0), log(1), log(2)], count: 3, complete: true, processedRows: 93, elapsedMs: 12, ...(a.at ? { located: { found: true, offset: 1, page: 1, row: 1 } } : {}) }) })
    render(<OpsModule active />)
    openLink(`penguin://open/sls?project=demo-prod-logs&logstore=payment-service-prod&query=level%3A+ERROR&from=${NOW_S - 600}&to=${NOW_S}&page=3&size=50&log=${encodeURIComponent(`${NOW_S - 1}|PACK-1|0|meta|1|0`)}`, 'ai')
    await waitFor(() => expect(screen.getAllByTestId('sls-log').filter((row) => row.hasAttribute('data-target'))).toHaveLength(1))
    expect(argsOf('sls_logs')).toEqual([{ project: 'demo-prod-logs', logstore: 'payment-service-prod', query: 'level: ERROR', from: NOW_S - 600, to: NOW_S, line: 50, reverse: true, at: { time: NOW_S - 1, pack_id: 'PACK-1', pack_meta: '0|meta|1|0' } }])
    expect(screen.getByTestId('sls-page-1').getAttribute('aria-current')).toBe('page')
    expect(readLocal().sls!.tabs![0]).toMatchObject({ page: 1, size: 50, placed: true })
  })

  it('reuses a tab with the very same search, makes a new one for another, and keeps the find text', () => {
    const tab = (id: string, extra: Partial<SlsTab> = {}): SlsTab => ({ id, project: 'p', logstore: 'l', query: 'q', time: { from: 1, to: 2 }, ...extra })
    let local = openLinkTab({}, tab('t1'))
    local = openLinkTab(local, tab('t2', { find: 'trace-1' }))
    expect(local.tabs!.map((one) => one.id)).toEqual(['t1'])
    expect(local.tabs![0]!.find).toBe('trace-1')
    expect(local.active).toBe('t1')
    local = openLinkTab(local, tab('t3', { query: 'other' }))
    expect(local.tabs!.map((one) => one.id)).toEqual(['t1', 't3'])
    expect(local.active).toBe('t3')
    expect(local.project).toBe('p')
    expect(linkTime({ module: 'sls', logstore: 'l', preset: '7d' })).toEqual({ preset: '1w' })
    expect(linkTime({ module: 'sls', logstore: 'l', preset: '2h' }, NOW)).toEqual({ from: NOW_S - 7200, to: NOW_S })
  })

  it('a bad link changes nothing', async () => {
    render(<OpsModule active />)
    expect(openLink('penguin://open/sls?logstore=a&query=password%3Dhunter2hunter2')).toBe(false)
    await waitFor(() => expect(screen.getByTestId('ops-module')).toBeTruthy())
    expect(readLocal().system).toBe('vault')
  })
})

// sls-colour B (approved 2026-11-29): error rows marked, chips by kind, the date dimmed, the bars split by level; 显示设置
// › 黑白 turns it all off (and the level split is no longer asked for).
describe('Ops › 日志: colours', () => {
  const withLevels = (levels: unknown) => answerSls({ sls_histogram: (a) => ({ ...(answerSls()('sls_histogram', { args: a }) as object), ...(levels === undefined ? {} : { levels }) }) })
  const LEVELS = { by: 'words', buckets: [{ bad: 3, warn: 1 }, { bad: 0, warn: 2 }, { bad: 5, warn: 0 }], bad: 8, warn: 3, complete: true }

  it('marks error rows, colours chips by kind, dims the date, and splits the bars with a legend', async () => {
    tauri.answer = withLevels(LEVELS)
    const view = await open()
    expect(view.getAttribute('data-colour')).toBe('on')
    const rows = within(view).getAllByTestId('sls-log')
    // log 1 is an ERROR stack: the only red bar; INFO rows have none.
    expect(rows.map((row) => row.getAttribute('data-level'))).toEqual([null, 'bad', null, null])
    expect(rows[1]!.className).toContain('--pg-ly-log-bad')
    const source = within(rows[0]!).getAllByTestId('sls-tag').find((chip) => chip.textContent === '10.0.0.0')!
    expect(source.className).toContain('--pg-ly-log-ip')
    const time = within(rows[0]!).getByTestId('sls-log-time')
    expect(time.children).toHaveLength(2)
    expect(time.children[0]!.className).toContain('text-muted-foreground')
    await waitFor(() => expect(within(view).getAllByTestId('sls-bar-split')).toHaveLength(3))
    const legend = within(view).getByTestId('sls-hist-legend')
    expect(legend.textContent).toBe('Errors8Warnings3Other82')
    expect(within(view).getAllByTestId('sls-bar')[0]!.getAttribute('aria-label')).toContain('(3 errors, 1 warnings)')
  })

  it('keeps one colour of bar when no level can be told', async () => {
    tauri.answer = withLevels(undefined)
    const view = await open()
    await waitFor(() => expect(within(view).getAllByTestId('sls-bar')).toHaveLength(3))
    expect(within(view).queryAllByTestId('sls-bar-split')).toHaveLength(0)
    expect(within(view).queryByTestId('sls-hist-legend')).toBeNull()
  })

  it('黑白 in 显示设置 turns the colours off, is kept, and stops asking for the level split', async () => {
    tauri.answer = withLevels(LEVELS)
    const view = await open()
    await waitFor(() => expect(within(view).getAllByTestId('sls-bar-split')).toHaveLength(3))
    fireEvent.click(within(view).getAllByTestId('sls-display')[0]!)
    const panel = within(view).getAllByTestId('sls-display-panel')[0]!
    fireEvent.click(within(within(panel).getByTestId('sls-display-colour')).getByRole('radio', { name: 'Black & white' }))
    expect(readLocal().sls?.display?.colour).toBe(false)
    await waitFor(() => expect(view.getAttribute('data-colour')).toBe('off'))
    const rows = within(view).getAllByTestId('sls-log')
    expect(rows.every((row) => !row.hasAttribute('data-level'))).toBe(true)
    expect(within(rows[0]!).getAllByTestId('sls-tag').every((chip) => !chip.className.includes('--pg-ly-log-'))).toBe(true)
    expect(within(rows[0]!).getByTestId('sls-log-time').children).toHaveLength(0)
    expect(within(view).queryAllByTestId('sls-bar-split')).toHaveLength(0)
    const asked = argsOf('sls_histogram').length
    fireEvent.click(within(view).getByTestId('sls-run'))
    await waitFor(() => expect(argsOf('sls_histogram').length).toBe(asked + 1))
    expect(argsOf('sls_histogram').at(-1)!.by_level).toBeUndefined()
    // Back to 彩色 (the panel is still open): the counts are read again with the split, without another search.
    fireEvent.click(within(within(within(view).getAllByTestId('sls-display-panel')[0]!).getByTestId('sls-display-colour')).getByRole('radio', { name: 'Colour' }))
    await waitFor(() => expect(argsOf('sls_histogram').at(-1)!.by_level).toBe(true))
    await waitFor(() => expect(within(view).getAllByTestId('sls-bar-split')).toHaveLength(3))
  })
})
