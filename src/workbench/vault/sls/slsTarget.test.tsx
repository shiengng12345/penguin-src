// A link that opens one exact log (plan sls-open-in-place, B, owner 2026-12-07): the log placed in the link's own
// search, on its page, its row marked, open and centred, the page's other rows one line each; the line above the list
// that says where it is (回到这条, 只看同一次请求的日志, ×), or why it was not placed; placed once per link.
// Fixtures are made up: no real ids or log text. A fake invoke answers `sls_logs` with `at` as Rust does.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
import { dismissNotice, noticesNow } from '../../components/page/noticeStore'
import { en as EN } from '../../lib/i18n/en'
import { openLink, resetOpenTargets } from '../../openLink'
import { resetAutoRetry } from '../autoRetry'
import { OpsModule } from '../OpsModule'
import { resetOpsCache } from '../opsCache'
import { OPS_LOCAL_KEY, slsLocal, type SlsTab } from '../opsLocal'
import type { OpsError, SlsLocated, SlsLog, SlsWhy } from '../opsApi'
import { linkTime } from './SlsPane'
import { markedValues, mytTime, pairOf, relatedQuery } from './SlsTarget'

const NOW = new Date(2026, 10, 28, 22, 0, 0).getTime()
const NOW_S = Math.floor(NOW / 1000)
const argsOf = (cmd: string) => tauri.calls.filter((c) => c.cmd === cmd).map((c) => c.args.args as Record<string, unknown>)
const opsError = (code: string, retryable = false): OpsError => ({ code, message_zh: code, message_en: code, retryable })
const SETTINGS = { endpoint: 'ap-southeast-1.log.aliyuncs.com', region: 'ap-southeast-1', defaultProject: 'demo-prod-logs' }
const HELD = { set: true, username: 'LTAI-fixture-id', kind: 'token', secret: 'fixture-secret', securityToken: null }
const fill = (text: string, params: Record<string, string | number> = {}): string => text.replace(/\{(\w+)\}/g, (slot, name: string) => String(params[name] ?? slot))
const held = <T,>() => {
  let release!: (value: T) => void
  let refuse!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { release = yes; refuse = no })
  return { promise, release, refuse }
}

// Shaped like the owner's case: a label, then JSON whose `message` is JSON in a string holding `attributes`.
const contentOf = (extra: Record<string, unknown>, status = 500): string => {
  const inner = { level: 'error', attributes: { operation: 'receivePlayerTransfer', httpStatus: status, operationId: 'op-demo-0019' }, message: 'transfer refused by upstream' }
  return `21:57:43 api|payment-gateway  | ${JSON.stringify({ level: 'error', service: 'payment-gateway', ...extra, message: `${JSON.stringify(inner)}\n` })}`
}
const target = (id: string, time: number, extra: Record<string, unknown>): SlsLog => ({
  time, source: null, topic: null, packId: id, packMeta: `0|bWV0YQ==|1|0`, tags: {}, fields: { _pod_name_: 'payment-gateway-6b7d9c5f4-q2w8e', content: contentOf(extra) },
})
const T1 = target('PACK-T1', NOW_S - 137, { traceId: 'trace-demo-0001', requestId: 'req-demo-7f3a21' })
const T2 = target('PACK-T2', NOW_S - 300, {})

// The logstore the links open: 250 logs, newest first, one every 6 s (log n at `NOW_S - 30 - 6n`). Logs 44–47 are one
// request's (trace-demo-0009); log 46, no. 47 newest first, is the one the AI opens.
const STORE = 'payment-service-prod'
const OTHER = 'risk-engine-prod'
const FROM = NOW_S - 1800
const TRACE = new Set([44, 45, 46, 47])
const logOf = (n: number): SlsLog => ({
  time: NOW_S - 30 - 6 * n, source: `10.0.0.${n}`, topic: '', packId: `PACK-${Math.floor(n / 50)}`, packMeta: `0|meta|${n % 50}|0`, tags: {},
  fields: { _pod_name_: 'payment-gateway-6b7d9c5f4-q2w8e', content: TRACE.has(n) ? contentOf({ traceId: 'trace-demo-0009' }, n === 46 ? 500 : 200) : `ERROR charge failed for request ${n}` },
})
const STORED = Array.from({ length: 250 }, (_, n) => logOf(n))
const pairText = (n: number): string => `${STORED[n]!.time}|${STORED[n]!.packId}|${STORED[n]!.packMeta}`
const linkTo = (n: number, extra = '', query = 'level%3A+ERROR'): string =>
  `penguin://open/sls?project=demo-prod-logs&logstore=${STORE}&query=${query}&from=${FROM}&to=${NOW_S}&log=${encodeURIComponent(pairText(n))}&mark=operation&mark=httpStatus${extra}`

/** What Rust answers for a reason forced on the next placing reads (null: placed, or not, as the logs say). */
let forced: SlsLocated | null = null
const matches = (log: SlsLog, query: string): boolean =>
  query === '' || query === '*' || query === 'level: ERROR' || String(log.fields.content).includes(/^"(.*)"$/.exec(query)?.[1] ?? query)
const hitsOf = (a: Record<string, unknown>): SlsLog[] => STORED.filter((log) => log.time! >= (a.from as number) && log.time! < (a.to as number) && matches(log, String(a.query ?? '')))
/** `sls_logs` as Rust answers it: a page by offset; with `at`, the page that holds the log and `located`, else page 1
 *  and why not (sls::insight::locate). */
function logsOf(a: Record<string, unknown>): unknown {
  const hits = hitsOf(a)
  const listed = a.reverse === false ? [...hits].reverse() : hits
  const line = a.line as number
  const slice = (offset: number) => { const logs = listed.slice(offset, offset + line); return { logs, count: logs.length, complete: true, processedRows: hits.length, elapsedMs: 9 } }
  const at = a.at as { time: number; pack_id: string; pack_meta: string } | undefined
  if (!at) return slice(a.offset as number)
  const not = (why: SlsWhy) => ({ ...slice(0), located: { found: false, why } })
  if (forced) return { ...slice(0), located: forced }
  if (String(a.query).includes('|')) return not('analytic')
  if (at.time < (a.from as number) || at.time >= (a.to as number)) return not('outside_window')
  const same = (log: SlsLog) => log.packId === at.pack_id && log.packMeta === at.pack_meta
  const i = listed.findIndex(same)
  if (i < 0) return not(STORED.some(same) ? 'not_in_search' : 'gone')
  const page = Math.floor(i / line) + 1
  return { ...slice((page - 1) * line), located: { found: true, offset: i, page, row: i % line } }
}
/** Single commands answered otherwise in a test. */
let patch: Record<string, (a: Record<string, unknown>) => unknown> = {}
function answerSls(cmd: string, args: Record<string, unknown>): unknown {
  const a = (args.args ?? {}) as Record<string, unknown>
  if (patch[cmd]) return patch[cmd]!(a)
  switch (cmd) {
    case 'sites_list': return []
    case 'sls_settings_get': return SETTINGS
    case 'grafana_url_get': case 'jenkins_url_get': return null
    case 'ops_credential_status': return HELD
    case 'sls_projects': return { total: 1, projects: [{ name: 'demo-prod-logs', description: '', region: 'ap-southeast-1', status: 'Normal' }] }
    case 'sls_logstores': return { total: 2, logstores: [STORE, OTHER] }
    case 'sls_index': return { fullText: true, fields: [], hints: [] }
    case 'sls_histogram': { const total = hitsOf(a).length; return { buckets: [{ from: a.from, to: a.to, count: total, complete: true }], total, complete: true } }
    case 'sls_logs': return logsOf(a)
    case 'sls_context': {
      const one = STORED.find((log) => log.packId === a.pack_id && log.packMeta === a.pack_meta)
      if (!one) throw opsError('QUERY_ERROR')
      return { logs: [{ ...one, index: 0 }, { ...STORED[0]!, index: 1 }], backLines: a.back_lines, forwardLines: a.forward_lines, complete: true }
    }
    case 'ops_check': return { status: 'ok', error: null }
    case 'sls_regions': return [{ region: 'ap-southeast-1', endpoint: SETTINGS.endpoint, projects: 1 }]
    default: return undefined
  }
}

beforeEach(() => {
  resetOpsCache()
  resetOpenTargets()
  resetAutoRetry()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  tauri.calls = []
  tauri.answer = answerSls
  forced = null
  patch = {}
  deletePersistedValue(OPS_LOCAL_KEY)
  setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'vault' }))
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { vi.useRealTimers() })

const READS = ['sls_index', 'sls_histogram', 'sls_logs', 'sls_context', 'sls_field_values']
const readsFrom = (start: number): Array<Record<string, unknown> & { cmd: string }> => tauri.calls.slice(start).filter((c) => READS.includes(c.cmd)).map((c) => ({ cmd: c.cmd, ...(c.args.args as Record<string, unknown>) }))
const placings = () => argsOf('sls_logs').filter((a) => a.at !== undefined)
const tabs = (): SlsTab[] => slsLocal().tabs ?? []
const tabNow = (): SlsTab => tabs().find((tab) => tab.logstore === STORE && tab.name === undefined)!
const view = (): HTMLElement => screen.getAllByTestId('sls-view').find((one) => !one.hidden)!
const rows = (): HTMLElement[] => within(view()).queryAllByTestId('sls-log')
const marked = (): HTMLElement | undefined => rows().find((row) => row.hasAttribute('data-target'))
const numberOf = (row: HTMLElement): string => within(row).getByTestId('sls-log-n').textContent!
const where = (): string => within(view()).getByTestId('sls-target-where').textContent!
/** The shown view's element `id`, once it is there. */
const findIn = (id: string): Promise<HTMLElement> => waitFor(() => within(view()).getByTestId(id))
/** Opens a link and gives its log's row once placed (a new link remounts the page: its own placing read, then its line). */
const opened = async (link: string): Promise<HTMLElement> => {
  const before = placings().length
  openLink(link, 'ai')
  await waitFor(() => expect(placings().length).toBeGreaterThan(before))
  await findIn('sls-target-line')
  return waitFor(() => { const row = marked(); expect(row).toBeDefined(); return row! })
}
const noteOf = (): HTMLElement => within(view()).getByTestId('sls-target-note')

/** jsdom lays nothing out: here each row's frame is 40 px high and the link's log `tall`, the list `view` px high, and the
 *  find box's room (pt-12) is above the rows; the scroller keeps what it is scrolled to. */
function layout(tall = 120, high = 400): { set(next: number): void } {
  let height = tall
  const scrolled = new WeakMap<Element, number>()
  const isScroller = (el: Element | null): boolean => el?.getAttribute('data-testid') === 'sls-log-scroller'
  const isFrame = (el: Element): boolean => isScroller(el.parentElement?.parentElement ?? null)
  const heightOf = (el: Element): number => (el.querySelector('[data-target]') ? height : 40)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return isFrame(this) ? heightOf(this) : 0 })
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
    if (!isFrame(this)) return 0
    const all = [...this.parentElement!.children]
    return (this.parentElement!.className.includes('pt-12') ? 48 : 0) + all.slice(0, all.indexOf(this)).reduce((sum, one) => sum + heightOf(one), 0)
  })
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) { return isScroller(this) ? high : 0 })
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', { configurable: true, get(this: Element) { return scrolled.get(this) ?? 0 }, set(this: Element, value: number) { scrolled.set(this, value) } })
  return { set: (next) => { height = next } }
}
afterEach(() => { Reflect.deleteProperty(HTMLElement.prototype, 'scrollTop') })
const scrollTop = (): number => within(view()).getByTestId('sls-log-scroller').scrollTop

describe('the pieces', () => {
  it('reads a link’s log, its marked values and its related id', () => {
    expect(pairOf('1795868758|5F2C-1|0|MTc=|1|0')).toEqual({ time: 1795868758, packId: '5F2C-1', packMeta: '0|MTc=|1|0' })
    expect(pairOf('17|P')).toBeNull()
    expect(mytTime(Date.UTC(2026, 10, 28, 13, 57, 43) / 1000)).toBe('2026-11-28 21:57:43 MYT')
    expect([...markedValues(T1, ['operation', 'httpStatus', '_pod_name_', 'upstreamStatus'])].map(([name, one]) => [name, one.value, one.top])).toEqual([
      ['_pod_name_', 'payment-gateway-6b7d9c5f4-q2w8e', true], ['operation', 'receivePlayerTransfer', false], ['httpStatus', '500', false],
    ])
    // The trace first; a logstore without full text searches a top-level field it indexes, else nothing.
    expect(relatedQuery(T1, { fullText: true, fields: [] })).toEqual({ name: 'traceId', query: '"trace-demo-0001"' })
    expect(relatedQuery(T1, { fullText: false, fields: [] })).toBeNull()
    const top = { ...T2, fields: { ...T2.fields, request_id: 'req-top-1' } }
    expect(relatedQuery(top, { fullText: false, fields: [{ name: 'request_id', type: 'text', alias: null }] as never })).toEqual({ name: 'request_id', query: 'request_id: "req-top-1"' })
    expect(relatedQuery(T2, { fullText: true, fields: [] })).toBeNull()
  })

  it('a saved logRan reads as placed', () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'vault', sls: { cases: [{ id: 'c1', name: 'x', tabs: [{ id: 't1', project: 'p', logstore: 'l', log: pairText(46), logRan: true }] }] } }))
    const tab = slsLocal().tabs![0]!
    expect([tab.placed, 'logRan' in tab]).toEqual([true, false])
  })
})

describe('opened at one log', () => {
  it('opens the link’s own search at the log’s page: one sls_logs with at, no context read, no other query', async () => {
    render(<OpsModule active />)
    const before = tauri.calls.length
    const row = await opened(linkTo(46))
    await waitFor(() => expect(where()).toBe(fill(EN['ops.sls.target.where'], { n: 47, page: 3, pages: 13 })))
    // Exactly the index, the bars and one page read that carries the log (and no offset: Rust refuses both).
    const reads = readsFrom(before)
    expect(reads.map((one) => one.cmd).sort()).toEqual(['sls_histogram', 'sls_index', 'sls_logs'])
    const read = argsOf('sls_logs')[0]!
    expect(read).toEqual({ project: 'demo-prod-logs', logstore: STORE, from: FROM, to: NOW_S, query: 'level: ERROR', line: 20, reverse: true, at: { time: STORED[46]!.time, pack_id: 'PACK-0', pack_meta: '0|meta|46|0' } })
    expect(read).not.toHaveProperty('offset')
    // Page 3 of the AI's own search, the log at its own number.
    expect(numberOf(row)).toBe('47')
    expect(within(view()).getByTestId('sls-page-3').getAttribute('aria-current')).toBe('page')
    expect(numberOf(rows()[0]!)).toBe('41')
    expect((within(view()).getByTestId('sls-query') as HTMLTextAreaElement).value).toBe('level: ERROR')
    expect(tabNow()).toMatchObject({ page: 3, placed: true, query: 'level: ERROR' })
    expect(screen.queryByTestId('sls-target')).toBeNull()
  })

  it('marks the log’s row with the accent and bar, open, its marked keys ringed, every field shown; the page’s other rows closed, 全部展开 opens them', async () => {
    // 显示字段 shows only `content`: the link's log shows every field anyway.
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'vault', sls: { shown: { [`demo-prod-logs/${STORE}`]: ['content'] } } }))
    render(<OpsModule active />)
    const row = await opened(linkTo(46))
    expect(row.className).toContain('data-[target]:bg-[var(--pg-ly-accent-soft)]')
    expect(within(row).getByTestId('sls-log-fields').textContent).toContain('_pod_name_')
    // Three levels down (content › message › attributes), open with no click, both keys ringed.
    expect(within(row).getAllByTestId('sls-object-marked').map((one) => one.querySelector('[data-mark]')?.textContent)).toEqual(['operation: ', 'httpStatus: '])
    const others = rows().filter((one) => one !== row)
    expect(others).toHaveLength(19)
    expect(others.every((one) => within(one).queryByTestId('sls-log-preview') !== null)).toBe(true)
    fireEvent.click(within(view()).getByTestId('sls-expand-all'))
    await waitFor(() => expect(rows().every((one) => within(one).queryByTestId('sls-log-fields') !== null)).toBe(true))
    expect(within(others[0]!).getByTestId('sls-log-fields').textContent).not.toContain('_pod_name_')
    expect(within(others[0]!).queryAllByTestId('sls-object-marked')).toHaveLength(0)
  })

  it('centres the row in the list, never the remembered scroll', async () => {
    // The very same search was left on page 7, scrolled far down: the link takes the tab and starts it again (D11).
    const old: SlsTab = { id: 'tA', project: 'demo-prod-logs', endpoint: SETTINGS.endpoint, region: SETTINGS.region, logstore: STORE, query: 'level: ERROR', time: { from: FROM, to: NOW_S }, page: 7, scroll: 999 }
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'vault', sls: { project: 'demo-prod-logs', cases: [{ id: 'c1', name: 'x', tabs: [old], active: 'tA' }], caseId: 'c1' } }))
    const sizes = layout(120, 400)
    render(<OpsModule active />)
    const row = await opened(linkTo(46))
    expect(tabs().map((tab) => tab.id)).toEqual(['tA'])
    // Row 6 of the page, 40 px each, the log 120 px: centred in 400 px.
    expect(row.closest('[data-testid="sls-log-scroller"] > div > div')).toBe(row.parentElement)
    expect(scrollTop()).toBe(240 - (400 - 120) / 2)
    expect(tabNow().page).toBe(3)
    // A row taller than the list: its top 8 px under the list's top (回到这条 places it again the same way).
    sizes.set(600)
    fireEvent.click(within(view()).getByTestId('sls-target-back'))
    expect(scrollTop()).toBe(240 - 8)
  })

  it('a row at the end of its page goes as far as the rows reach, not as far as their rise scrolls', async () => {
    layout(120, 400)
    render(<OpsModule active />)
    await opened(linkTo(59))
    // No. 60, the page's last row: 19 rows of 40 px above it, the rows end 880 px down, 400 px of them shown.
    expect(numberOf(marked()!)).toBe('60')
    expect(scrollTop()).toBe(19 * 40 + 120 - 400)
  })

  const NOTES: Array<[SlsWhy, SlsLocated, string, string, Record<string, string | number>, 'info' | 'warn', 'show' | 'again' | null]> = [
    ['gone', { found: false, why: 'gone' }, 'gone_title', 'gone', {}, 'info', null],
    ['not_found', { found: false, why: 'not_found' }, 'gone_title', 'not_found', {}, 'info', null],
    ['not_in_search', { found: false, why: 'not_in_search' }, 'not_in_search_title', 'not_in_search', {}, 'info', 'show'],
    ['outside_window', { found: false, why: 'outside_window' }, 'outside_title', 'outside', { time: mytTime(STORED[46]!.time!) }, 'info', 'show'],
    ['analytic', { found: false, why: 'analytic' }, 'analytic_title', 'analytic', {}, 'info', 'show'],
    ['too_many', { found: false, why: 'too_many', read: 2000 }, 'far_title', 'too_many', { n: (2000).toLocaleString() }, 'info', 'show'],
    ['too_deep', { found: false, why: 'too_deep', before: 1_234_567 }, 'far_title', 'too_deep', { n: (1_234_567).toLocaleString() }, 'info', 'show'],
    ['incomplete', { found: false, why: 'incomplete' }, 'incomplete_title', 'incomplete', {}, 'warn', 'again'],
    ['timeout', { found: false, why: 'timeout', seconds: 20 }, 'far_title', 'timeout', { n: 20 }, 'warn', 'again'],
  ]
  it.each(NOTES)('each reason the log is not placed is one line over page 1: %s', async (why, located, title, text, params, tone, button) => {
    forced = located
    const { unmount } = render(<OpsModule active />)
    openLink(linkTo(46), 'ai')
    const note = await findIn('sls-target-note')
    expect(note.querySelector('b')!.textContent).toBe(EN[`ops.sls.target.${title}` as keyof typeof EN])
    expect(note.textContent).toContain(fill(EN[`ops.sls.target.${text}` as keyof typeof EN], params))
    expect(note.className).toContain(tone === 'warn' ? 'warn-soft' : 'info-soft')
    expect(within(note).getByTestId('sls-target-close').getAttribute('aria-label')).toBe(EN['ops.sls.target.dismiss'])
    expect([within(note).queryByTestId('sls-target-show') !== null, within(note).queryByTestId('sls-target-again') !== null]).toEqual([button === 'show', button === 'again'])
    // Page 1 of the same search, every row open as always, nothing marked.
    await waitFor(() => expect(rows()).toHaveLength(20))
    expect(numberOf(rows()[0]!)).toBe('1')
    expect(rows().every((one) => within(one).queryByTestId('sls-log-fields') !== null)).toBe(true)
    expect(marked()).toBeUndefined()
    const n = located.found ? undefined : located.read ?? located.before ?? located.seconds
    expect(tabNow()).toMatchObject({ page: 1, placed: { why, ...(n === undefined ? {} : { n }) } })
    if (button === 'show') {
      fireEvent.click(within(note).getByTestId('sls-target-show'))
      await screen.findByTestId('sls-context')
      expect(argsOf('sls_context').at(-1)).toMatchObject({ pack_id: 'PACK-0', pack_meta: '0|meta|46|0' })
    }
    // Shown again: the same line at once, and nothing is looked for again (D10).
    const placed = placings().length
    unmount()
    render(<OpsModule active />)
    expect((await findIn('sls-target-note')).textContent).toContain(fill(EN[`ops.sls.target.${text}` as keyof typeof EN], params))
    await waitFor(() => expect(rows()).toHaveLength(20))
    expect(placings()).toHaveLength(placed)
    if (button !== 'again') return
    // 再找一次 places it.
    forced = null
    fireEvent.click(within(noteOf()).getByTestId('sls-target-again'))
    await waitFor(() => expect(marked()).toBeDefined())
    expect(placings()).toHaveLength(placed + 1)
    expect(where()).toBe(fill(EN['ops.sls.target.where'], { n: 47, page: 3, pages: 13 }))
  })

  it('a failed located read, retried by itself, places the log', async () => {
    let tries = 0
    patch = { sls_logs: (a) => { if (a.at && ++tries === 1) throw opsError('UNREACHABLE', true); return logsOf(a) } }
    render(<OpsModule active />)
    openLink(linkTo(46), 'ai')
    await findIn('sls-problem')
    // The network is back: the note reads again by itself, still with the log.
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect(marked()).toBeDefined())
    expect(placings()).toHaveLength(2)
    expect(where()).toBe(fill(EN['ops.sls.target.where'], { n: 47, page: 3, pages: 13 }))
  })

  it('paging while the log is being placed cancels the placing', async () => {
    const slow = held<void>()
    patch = { sls_logs: async (a) => { if (a.at && placings().length === 1) await slow.promise; return logsOf(a) } }
    render(<OpsModule active />)
    openLink(linkTo(46), 'ai')
    fireEvent.click(await findIn('sls-page-2'))
    await waitFor(() => expect(numberOf(rows()[0]!)).toBe('21'))
    expect(tabNow()).toMatchObject({ page: 2, placed: true })
    expect(where()).toBe(EN['ops.sls.target.elsewhere'])
    // The placing's answer comes late: it is dropped.
    await act(async () => { slow.release() })
    expect(numberOf(rows()[0]!)).toBe('21')
    expect(marked()).toBeUndefined()
    expect(tabNow().page).toBe(2)
  })

  it('a log link with no query that is too_many opens 前后文 by itself, once', async () => {
    forced = { found: false, why: 'too_many', read: 2000 }
    const { unmount } = render(<OpsModule active />)
    openLink(`penguin://open/sls?project=demo-prod-logs&logstore=${STORE}&log=${encodeURIComponent(pairText(46))}`, 'ai')
    const sheet = await screen.findByTestId('sls-context')
    expect(argsOf('sls_context')).toEqual([{ project: 'demo-prod-logs', logstore: STORE, pack_id: 'PACK-0', pack_meta: '0|meta|46|0', back_lines: expect.any(Number), forward_lines: expect.any(Number) }])
    expect(within(view()).getByTestId('sls-target-context').textContent).toBe(EN['ops.sls.target.context_opened'])
    fireEvent.click(within(sheet).getByTestId('sls-context-close'))
    await waitFor(() => expect(screen.queryByTestId('sls-context')).toBeNull())
    expect(within(view()).queryByTestId('sls-target-context')).toBeNull()
    // Shown again: the note, and no 前后文 by itself.
    unmount()
    render(<OpsModule active />)
    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
    expect(noteOf()).toBeTruthy()
    expect(screen.queryByTestId('sls-context')).toBeNull()
    expect(argsOf('sls_context')).toHaveLength(1)
  })

  it('a second link into the tab on screen places the new log with the link’s order and size', async () => {
    render(<OpsModule active />)
    await opened(linkTo(46))
    const row = await opened(linkTo(120, '&order=oldest&size=50'))
    expect(screen.getAllByTestId('sls-tab')).toHaveLength(1)
    expect(tabNow()).toMatchObject({ log: pairText(120), order: 'oldest', size: 50, placed: true, page: 3 })
    expect(placings().at(-1)).toMatchObject({ line: 50, reverse: false, at: { pack_id: 'PACK-2', pack_meta: '0|meta|20|0' } })
    // Oldest first, 50 a page: log 120 is no. 130, on page 3 of 5.
    expect(numberOf(row)).toBe('130')
    await waitFor(() => expect(where()).toBe(fill(EN['ops.sls.target.where'], { n: 130, page: 3, pages: 5 })))
    expect((within(view()).getByTestId('sls-per-page') as HTMLSelectElement).value).toBe('50')
    expect(within(view()).getByTestId('sls-sort').textContent).toContain('↑')
  })

  it('a tab shown again keeps its page and scroll: the log is placed once per link', async () => {
    layout(120, 400)
    const { unmount } = render(<OpsModule active />)
    await opened(linkTo(46))
    expect(scrollTop()).toBe(100)
    fireEvent.click((await screen.findAllByTestId('sls-logstore')).find((one) => one.textContent === OTHER)!)
    await waitFor(() => expect(screen.getAllByTestId('sls-tab')).toHaveLength(2))
    fireEvent.click(screen.getAllByTestId('sls-tab').find((one) => one.textContent?.includes(STORE))!)
    await waitFor(() => expect(marked()).toBeDefined())
    expect(placings()).toHaveLength(1)
    // Every new link remounts the page: the tab comes back on its page, with no new finding.
    expect(scrollTop()).toBe(100)
    unmount()
    render(<OpsModule active />)
    await waitFor(() => expect(marked()).toBeDefined())
    expect(placings()).toHaveLength(1)
    expect(argsOf('sls_logs').at(-1)).toMatchObject({ offset: 40, line: 20 })
    await waitFor(() => expect(scrollTop()).toBe(100))
    await waitFor(() => expect(where()).toBe(fill(EN['ops.sls.target.where'], { n: 47, page: 3, pages: 13 })))
    // The same link again is another placing.
    await opened(linkTo(46))
    await waitFor(() => expect(placings()).toHaveLength(2))
  })

  it('the owner’s own search forgets the log; 重试 places it again', async () => {
    let tries = 0
    patch = { sls_logs: (a) => { if (a.at && ++tries === 1) throw opsError('THROTTLED'); return logsOf(a) } }
    render(<OpsModule active />)
    openLink(linkTo(46), 'ai')
    const problem = await findIn('sls-problem')
    fireEvent.click(within(problem).getByRole('button', { name: EN['ops.common.retry'] }))
    await waitFor(() => expect(marked()).toBeDefined())
    expect(placings()).toHaveLength(2)
    // Another query: the line and the marks go with the log.
    fireEvent.change(within(view()).getByTestId('sls-query'), { target: { value: '"request 7"' } })
    fireEvent.click(within(view()).getByTestId('sls-run'))
    await waitFor(() => expect(argsOf('sls_logs').at(-1)!.query).toBe('"request 7"'))
    await waitFor(() => expect(within(view()).queryByTestId('sls-target-line')).toBeNull())
    expect(argsOf('sls_logs').at(-1)).not.toHaveProperty('at')
    expect(marked()).toBeUndefined()
    expect(tabNow().log).toBeUndefined()
    expect(tabNow().placed).toBeUndefined()
  })

  it('flipping the order or the page size places the log again, and a remount keeps the new order and size', async () => {
    const { unmount } = render(<OpsModule active />)
    await opened(linkTo(46))
    fireEvent.click(within(view()).getByTestId('sls-sort'))
    // Oldest first: log 46 is no. 204, on page 11.
    await waitFor(() => expect(where()).toBe(fill(EN['ops.sls.target.where'], { n: 204, page: 11, pages: 13 })))
    expect(placings().at(-1)).toMatchObject({ reverse: false, line: 20 })
    expect(tabNow()).toMatchObject({ order: 'oldest', page: 11, placed: true })
    fireEvent.change(within(view()).getByTestId('sls-per-page'), { target: { value: '50' } })
    await waitFor(() => expect(where()).toBe(fill(EN['ops.sls.target.where'], { n: 204, page: 5, pages: 5 })))
    expect(placings().at(-1)).toMatchObject({ reverse: false, line: 50 })
    expect(placings()).toHaveLength(3)
    expect(tabNow()).toMatchObject({ order: 'oldest', size: 50, page: 5 })
    unmount()
    render(<OpsModule active />)
    await waitFor(() => expect(marked()).toBeDefined())
    expect(argsOf('sls_logs').at(-1)).toMatchObject({ line: 50, offset: 200, reverse: false })
    expect(numberOf(marked()!)).toBe('204')
    expect(placings()).toHaveLength(3)
  })

  it('a link without a window opens the half hour around its log', async () => {
    const at = STORED[46]!.time!
    expect(linkTime({ module: 'sls', logstore: 'l', log: pairText(46) })).toEqual({ from: at - 900, to: at + 900 })
    render(<OpsModule active />)
    await opened(`penguin://open/sls?project=demo-prod-logs&logstore=${STORE}&query=level%3A+ERROR&log=${encodeURIComponent(pairText(46))}`)
    expect(placings()[0]).toMatchObject({ from: at - 900, to: at + 900 })
  })

  it('a link’s page size outside 20/50/100 shows in the choice', async () => {
    render(<OpsModule active />)
    await opened(linkTo(46, '&size=37'))
    const choice = within(view()).getByTestId('sls-per-page') as HTMLSelectElement
    expect([...choice.options].map((one) => one.value)).toEqual(['20', '37', '50', '100'])
    expect(choice.value).toBe('37')
    await waitFor(() => expect(where()).toBe(fill(EN['ops.sls.target.where'], { n: 47, page: 2, pages: 7 })))
  })

  it('the pager shows the log’s page before the count arrives', async () => {
    const count = held<void>()
    patch = { sls_histogram: async (a) => { await count.promise; const total = hitsOf(a).length; return { buckets: [{ from: a.from, to: a.to, count: total, complete: true }], total, complete: true } } }
    render(<OpsModule active />)
    await opened(linkTo(46))
    expect(within(view()).getByTestId('sls-page-3').getAttribute('aria-current')).toBe('page')
    expect(where()).toBe(fill(EN['ops.sls.target.where_page'], { n: 47, page: 3 }))
    await act(async () => { count.release() })
    await waitFor(() => expect(where()).toBe(fill(EN['ops.sls.target.where'], { n: 47, page: 3, pages: 13 })))
  })
})

describe('B: the line above the list', () => {
  it('the line says where the log is; 回到这条 scrolls on its page and reads its page from elsewhere', async () => {
    layout(120, 400)
    const glide = vi.fn(function (this: Element, to: ScrollToOptions) { this.scrollTop = to.top ?? 0 })
    // Motion wanted (a wide window): 回到这条 glides.
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: (media: string) => ({ matches: false, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }) })
    Object.defineProperty(Element.prototype, 'scrollTo', { configurable: true, value: glide })
    try {
      render(<OpsModule active />)
      await opened(linkTo(46))
      await waitFor(() => expect(where()).toBe(fill(EN['ops.sls.target.where'], { n: 47, page: 3, pages: 13 })))
      // Arrived centred at once; only 回到这条 glides.
      expect(scrollTop()).toBe(100)
      expect(glide).not.toHaveBeenCalled()
      within(view()).getByTestId('sls-log-scroller').scrollTop = 0
      fireEvent.click(within(view()).getByTestId('sls-target-back'))
      expect(glide).toHaveBeenCalledWith({ top: 100, behavior: 'smooth' })
      expect(placings()).toHaveLength(1)
      // From another page: the line still says where the log is, and 回到这条 reads its page again, with the log.
      fireEvent.click(within(view()).getByTestId('sls-page-1'))
      await waitFor(() => expect(numberOf(rows()[0]!)).toBe('1'))
      expect(where()).toBe(fill(EN['ops.sls.target.where'], { n: 47, page: 3, pages: 13 }))
      expect(marked()).toBeUndefined()
      fireEvent.click(within(view()).getByTestId('sls-target-back'))
      await waitFor(() => expect(marked()).toBeDefined())
      expect(placings()).toHaveLength(2)
      expect(within(view()).getByTestId('sls-page-3').getAttribute('aria-current')).toBe('page')
      expect(scrollTop()).toBe(100)
    } finally {
      Reflect.deleteProperty(window, 'matchMedia')
      Reflect.deleteProperty(Element.prototype, 'scrollTo')
    }
  })

  it('only this request’s logs opens a new 分页 named 同一次请求 with the log, and is not offered when the search already is that id’s', async () => {
    render(<OpsModule active />)
    await opened(linkTo(46))
    const related = within(view()).getByTestId('sls-target-related')
    expect(related.textContent).toBe(EN['ops.sls.target.related'])
    expect(related.getAttribute('title')).toBe(fill(EN['ops.sls.target.related_tip'], { name: 'traceId' }))
    fireEvent.click(related)
    await waitFor(() => expect(screen.getAllByTestId('sls-tab')).toHaveLength(2))
    expect(screen.getAllByTestId('sls-tab').map((one) => one.textContent)).toEqual([STORE, EN['ops.sls.target.related_tab']])
    // The request's 分页: its id's search, newest first, the log placed in it.
    await waitFor(() => expect(where()).toBe(fill(EN['ops.sls.target.where'], { n: 3, page: 1, pages: 1 })))
    expect(placings().at(-1)).toMatchObject({ query: '"trace-demo-0009"', from: FROM, to: NOW_S })
    expect(rows()).toHaveLength(4)
    expect(within(view()).queryByTestId('sls-target-related')).toBeNull()
    // The AI's 分页 is as it was.
    expect(tabNow()).toMatchObject({ query: 'level: ERROR', log: pairText(46), placed: true, page: 3 })
    // An sls_find or trace link: the search already is the id's.
    await opened(linkTo(44, '', '%22trace-demo-0009%22'))
    await waitFor(() => expect(where()).toBe(fill(EN['ops.sls.target.where'], { n: 1, page: 1, pages: 1 })))
    expect(within(view()).queryByTestId('sls-target-related')).toBeNull()
  })

  it('another page keeps where the log is, with 回到这条; shown again on that page, the line says only that it is not there', async () => {
    const { unmount } = render(<OpsModule active />)
    await opened(linkTo(46))
    fireEvent.click(within(view()).getByTestId('sls-page-1'))
    await waitFor(() => expect(numberOf(rows()[0]!)).toBe('1'))
    expect(where()).toBe(fill(EN['ops.sls.target.where'], { n: 47, page: 3, pages: 13 }))
    expect(within(view()).getByTestId('sls-target-back')).toBeTruthy()
    // A remount on page 1 knows the log was placed, not where (§3 B): no SLS call to find out.
    unmount()
    render(<OpsModule active />)
    await waitFor(() => expect(numberOf(rows()[0]!)).toBe('1'))
    await waitFor(() => expect(where()).toBe(EN['ops.sls.target.elsewhere']))
    expect(placings()).toHaveLength(1)
  })

  it('an AI log link shows no toast over the time picker: its line says what it opened', async () => {
    dismissNotice()
    render(<OpsModule active />)
    await opened(linkTo(46))
    expect(noticesNow()).toEqual([])
    // A link with no log is said in a toast, as before.
    openLink(`penguin://open/sls?project=demo-prod-logs&logstore=${OTHER}&query=level%3A+WARN`, 'ai')
    expect(noticesNow().map((one) => one.text)).toEqual([fill(EN['openLink.byAi'], { what: `${EN['openLink.page.sls']} · ${OTHER}` })])
    dismissNotice()
  })

  it('× forgets the log for good', async () => {
    const { unmount } = render(<OpsModule active />)
    await opened(linkTo(46))
    const close = within(view()).getByTestId('sls-target-close')
    expect(close.getAttribute('aria-label')).toBe(EN['ops.sls.target.close'])
    fireEvent.click(close)
    await waitFor(() => expect(within(view()).queryByTestId('sls-target-line')).toBeNull())
    expect(marked()).toBeUndefined()
    expect([tabNow().log, tabNow().mark, tabNow().placed]).toEqual([undefined, undefined, undefined])
    unmount()
    render(<OpsModule active />)
    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
    expect(within(view()).queryByTestId('sls-target-line')).toBeNull()
    expect(marked()).toBeUndefined()
    expect(placings()).toHaveLength(1)
  })

  // [what places it again, the log, the page it lands on, page size, that page's offset, its first row's number]
  it.each([
    ['the order', 46, 11, 20, 200, '201'],
    ['the page size', 120, 3, 50, 100, '101'],
    ['回到这条', 46, 3, 20, 40, '41'],
  ] as const)('× while %s places the log again: the tab keeps the page it shows, also when shown again', async (what, n, page, line, offset, first) => {
    const slow = held<void>()
    const { unmount } = render(<OpsModule active />)
    await opened(linkTo(n))
    // 回到这条 from page 2: the page the tab had is not the log's.
    if (what === '回到这条') {
      fireEvent.click(within(view()).getByTestId('sls-page-2'))
      await waitFor(() => expect(numberOf(rows()[0]!)).toBe('21'))
    }
    patch = { sls_logs: async (a) => { if (a.at) await slow.promise; return logsOf(a) } }
    const placed = placings().length
    if (what === 'the order') fireEvent.click(within(view()).getByTestId('sls-sort'))
    if (what === 'the page size') fireEvent.change(within(view()).getByTestId('sls-per-page'), { target: { value: '50' } })
    if (what === '回到这条') fireEvent.click(within(view()).getByTestId('sls-target-back'))
    await waitFor(() => expect(placings()).toHaveLength(placed + 1))
    fireEvent.click(within(view()).getByTestId('sls-target-close'))
    await waitFor(() => expect(within(view()).queryByTestId('sls-target-line')).toBeNull())
    await act(async () => { slow.release() })
    // The answer is the log's page: shown under its number, nothing marked (× forgot the log), and kept by the tab.
    await waitFor(() => expect(within(view()).getByTestId(`sls-page-${page}`).getAttribute('aria-current')).toBe('page'))
    expect(numberOf(rows()[0]!)).toBe(first)
    expect(marked()).toBeUndefined()
    expect([tabNow().page, tabNow().log, tabNow().placed]).toEqual([page, undefined, undefined])
    // Shown again (back from another page, or after a restart): that page, read by its offset, nothing placed.
    unmount()
    render(<OpsModule active />)
    await waitFor(() => expect(numberOf(rows()[0]!)).toBe(first))
    expect(argsOf('sls_logs').at(-1)).toMatchObject({ line, offset })
    expect(argsOf('sls_logs').at(-1)).not.toHaveProperty('at')
    expect(placings()).toHaveLength(placed + 1)
  })

  it('with ⌘F open, the line’s buttons are not under the find box', async () => {
    layout(120, 400)
    render(<OpsModule active />)
    await opened(linkTo(46))
    fireEvent.click(within(view()).getByTestId('sls-find-open'))
    const find = await within(view()).findByTestId('sls-find')
    const line = within(view()).getByTestId('sls-target-line')
    // The find box sits in the list's wrapper; the line is above that wrapper, so nothing of the box covers it.
    expect(find.parentElement!.contains(line)).toBe(false)
    expect(line.compareDocumentPosition(find.parentElement!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    for (const id of ['sls-target-back', 'sls-target-related', 'sls-target-close']) expect(line.contains(within(view()).getByTestId(id))).toBe(true)
    // Centred in what the box leaves: 48 px of room, the row 48 px further down.
    fireEvent.click(within(view()).getByTestId('sls-target-back'))
    expect(scrollTop()).toBe(240 + 48 - 48 - (400 - 48 - 120) / 2)
  })
})

describe('the pane (D13)', () => {
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 300)))
  const stale = (start: number) => readsFrom(start).filter((one) => one.logstore === OTHER)

  it('a link opens with no read for the tab shown before it', async () => {
    // SLS on screen, another tab shown.
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls' }))
    render(<OpsModule active />)
    fireEvent.click((await screen.findAllByTestId('sls-logstore')).find((one) => one.textContent === OTHER)!)
    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
    await settle()
    const before = tauri.calls.length
    await opened(linkTo(46))
    await settle()
    expect(stale(before)).toEqual([])
    expect(readsFrom(before).map((one) => one.cmd).sort()).toEqual(['sls_histogram', 'sls_index', 'sls_logs'])
  })

  it('a link opens with no read for the tab shown last, from another page', async () => {
    const old: SlsTab = { id: 'tA', project: 'demo-prod-logs', endpoint: SETTINGS.endpoint, region: SETTINGS.region, logstore: OTHER, query: 'level: WARN', time: { from: NOW_S - 3600, to: NOW_S } }
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'vault', sls: { project: 'demo-prod-logs', cases: [{ id: 'c1', name: 'x', tabs: [old], active: 'tA' }], caseId: 'c1' } }))
    render(<OpsModule active />)
    await settle()
    await opened(linkTo(46))
    await settle()
    expect(stale(0)).toEqual([])
    expect(readsFrom(0).map((one) => one.cmd).sort()).toEqual(['sls_histogram', 'sls_index', 'sls_logs'])
  })
})
