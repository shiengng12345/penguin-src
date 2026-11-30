// A link that opens one exact log (linkage item 1): the card above the results, its first line, its marked keys, the
// related-id search below with the log marked in it, the "gone" line, a second link into the tab on screen, closing.
// Fixtures are made up: no real ids or log text.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
import { openLink, resetOpenTargets } from '../../openLink'
import { OpsModule } from '../OpsModule'
import { resetOpsCache } from '../opsCache'
import { OPS_LOCAL_KEY, readLocal } from '../opsLocal'
import type { OpsError, SlsLog } from '../opsApi'
import { markedValues, mytTime, pairOf, relatedQuery } from './SlsTarget'

const NOW = new Date(2026, 10, 28, 22, 0, 0).getTime()
const NOW_S = Math.floor(NOW / 1000)
const argsOf = (cmd: string) => tauri.calls.filter((c) => c.cmd === cmd).map((c) => c.args.args as Record<string, unknown>)
const opsError = (code: string): OpsError => ({ code, message_zh: code, message_en: code, retryable: false })
const SETTINGS = { endpoint: 'ap-southeast-1.log.aliyuncs.com', region: 'ap-southeast-1', defaultProject: 'demo-prod-logs' }
const HELD = { set: true, username: 'LTAI-fixture-id', kind: 'token', secret: 'fixture-secret', securityToken: null }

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
const plain = (n: number): SlsLog => ({ time: NOW_S - n, source: `10.0.0.${n}`, topic: '', packId: `PACK-${n}`, packMeta: `0|meta|${n}|0`, tags: {}, fields: { content: `INFO handled request ${n}` } })
const linkTo = (log: SlsLog, marks: string[] = ['operation', 'httpStatus']): string =>
  `penguin://open/sls?project=demo-prod-logs&logstore=payment-service-prod&query=level%3A+ERROR&from=${NOW_S - 900}&to=${NOW_S}&log=${encodeURIComponent(`${log.time}|${log.packId}|${log.packMeta}`)}${marks.map((m) => `&mark=${m}`).join('')}`

let contextAnswer: (a: Record<string, unknown>) => unknown
function answerSls(cmd: string, args: Record<string, unknown>): unknown {
  const a = (args.args ?? {}) as Record<string, unknown>
  switch (cmd) {
    case 'sites_list': return []
    case 'sls_settings_get': return SETTINGS
    case 'grafana_url_get': case 'jenkins_url_get': return null
    case 'ops_credential_status': return HELD
    case 'sls_projects': return { total: 1, projects: [{ name: 'demo-prod-logs', description: '', region: 'ap-southeast-1', status: 'Normal' }] }
    case 'sls_logstores': return { total: 2, logstores: ['payment-service-prod', 'risk-engine-prod'] }
    case 'sls_index': return { fullText: true, fields: [], hints: [] }
    case 'sls_histogram': return { buckets: [{ from: a.from, to: a.to, count: 3, complete: true }], total: 3, complete: true }
    case 'sls_logs': {
      // The related id's search finds the target among its request's logs.
      const logs = String(a.query).includes('trace-demo-0001') ? [plain(20), T1, plain(200)] : [plain(1), plain(2), plain(3)]
      return { logs, count: logs.length, complete: true, processedRows: 3, elapsedMs: 9 }
    }
    case 'sls_context': return contextAnswer(a)
    case 'ops_check': return { status: 'ok', error: null }
    case 'sls_regions': return [{ region: 'ap-southeast-1', endpoint: SETTINGS.endpoint, projects: 1 }]
    default: return undefined
  }
}
const contextOf = (...logs: SlsLog[]) => (a: Record<string, unknown>) => {
  const one = logs.find((log) => log.packId === a.pack_id)
  if (!one) throw opsError('QUERY_ERROR')
  return { logs: [{ ...one, index: 0 }, { ...plain(9), index: 1 }], backLines: a.back_lines, forwardLines: a.forward_lines, complete: true }
}

beforeEach(() => {
  resetOpsCache()
  resetOpenTargets()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  tauri.calls = []
  tauri.answer = answerSls
  contextAnswer = contextOf(T1, T2)
  deletePersistedValue(OPS_LOCAL_KEY)
  setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'vault' }))
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { vi.useRealTimers() })

const tabNow = () => readLocal().sls!.cases!.flatMap((one) => one.tabs).find((tab) => tab.logstore === 'payment-service-prod')!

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
})

describe('opened at one log', () => {
  it('shows the log on top: time, interface and 500 at first glance, its marked keys open and ringed', async () => {
    render(<OpsModule active />)
    openLink(linkTo(T1), 'ai')
    const card = await screen.findByTestId('sls-target')
    // One context read, 0 before and 1 after, by the log's pair.
    expect(argsOf('sls_context')).toEqual([{ project: 'demo-prod-logs', logstore: 'payment-service-prod', pack_id: 'PACK-T1', pack_meta: T1.packMeta, back_lines: 0, forward_lines: 1 }])
    const line = within(card).getByTestId('sls-target-line')
    expect(within(line).getByTestId('sls-target-time').textContent).toBe(mytTime(T1.time!))
    expect(within(line).getAllByTestId('sls-target-value').map((one) => one.textContent)).toEqual(['operationreceivePlayerTransfer', 'httpStatus500'])
    expect(within(line).getByText('500').className).toContain('text-destructive')
    expect(within(card).queryByTestId('sls-target-missing')).toBeNull()
    // Three levels down (content › message › attributes), open with no click, both keys ringed.
    const marked = within(card).getAllByTestId('sls-object-marked')
    expect(marked.map((one) => one.querySelector('[data-mark]')?.textContent)).toEqual(['operation: ', 'httpStatus: '])
  })

  it('searches the log’s traceId below, marks the log in that list, and keeps the replaced query', async () => {
    render(<OpsModule active />)
    openLink(linkTo(T1), 'ai')
    await screen.findByTestId('sls-target')
    await waitFor(() => expect(argsOf('sls_logs').at(-1)!.query).toBe('"trace-demo-0001"'))
    await waitFor(() => expect(screen.getAllByTestId('sls-log').filter((row) => row.hasAttribute('data-target'))).toHaveLength(1))
    const view = screen.getByTestId('sls-view')
    const list = within(view).getAllByTestId('sls-log').filter((row) => !screen.getByTestId('sls-target').contains(row))
    expect(list.map((row) => row.hasAttribute('data-target'))).toEqual([false, true, false])
    // The list's own copy is folded as always: only the card opens and rings the marks.
    expect(within(list[1]!).queryAllByTestId('sls-object-marked')).toHaveLength(0)
    expect((screen.getByTestId('sls-query') as HTMLTextAreaElement).value).toBe('"trace-demo-0001"')
    expect(screen.getByTestId('sls-target-below').textContent).toContain('traceId')
    expect(readLocal().sls!.history?.[0]).toBe('"trace-demo-0001"')
    expect(readLocal().sls!.history).toContain('level: ERROR')
    expect(tabNow().logRan).toBe(true)
  })

  it('a log without a related id: the card only, the link’s own query below', async () => {
    render(<OpsModule active />)
    openLink(linkTo(T2, ['operation', 'upstreamStatus']), 'ai')
    const card = await screen.findByTestId('sls-target')
    expect(within(card).getByTestId('sls-target-missing').textContent).toContain('upstreamStatus')
    await waitFor(() => expect(screen.getAllByTestId('sls-log').length).toBeGreaterThan(3))
    expect(argsOf('sls_logs').map((one) => one.query)).toEqual(['level: ERROR'])
  })

  it('a log no longer in SLS: one line in the card’s place, the results as usual', async () => {
    contextAnswer = () => { throw opsError('QUERY_ERROR') }
    render(<OpsModule active />)
    openLink(linkTo(T1), 'ai')
    const gone = await screen.findByTestId('sls-target-gone')
    expect(gone.getAttribute('role')).toBe('status')
    expect(screen.queryByTestId('sls-target')).toBeNull()
    await waitFor(() => expect(argsOf('sls_logs').at(-1)!.query).toBe('level: ERROR'))
    fireEvent.click(within(gone).getByTestId('sls-target-close'))
    expect(screen.queryByTestId('sls-target-gone')).toBeNull()
  })

  it('a second link into the tab on screen shows the new log, in the same tab', async () => {
    render(<OpsModule active />)
    openLink(linkTo(T1), 'ai')
    await waitFor(() => expect(argsOf('sls_logs').at(-1)!.query).toBe('"trace-demo-0001"'))
    openLink(linkTo(T2), 'ai')
    await waitFor(() => expect(screen.getByTestId('sls-target-time').textContent).toBe(mytTime(T2.time!)))
    expect(screen.getAllByTestId('sls-tab')).toHaveLength(1)
    expect(tabNow().log).toBe(`${T2.time}|PACK-T2|${T2.packMeta}`)
    // Its own query again (T2 has no related id).
    await waitFor(() => expect((screen.getByTestId('sls-query') as HTMLTextAreaElement).value).toBe('level: ERROR'))
  })

  it('closing the card forgets it: it does not come back when the tab is shown again', async () => {
    render(<OpsModule active />)
    openLink(linkTo(T1), 'ai')
    const card = await screen.findByTestId('sls-target')
    await waitFor(() => expect(tabNow().logRan).toBe(true))
    fireEvent.click(within(card).getByTestId('sls-target-close'))
    await waitFor(() => expect(screen.queryByTestId('sls-target')).toBeNull())
    expect(tabNow().log).toBeUndefined()
    const contexts = argsOf('sls_context').length
    fireEvent.click((await screen.findAllByTestId('sls-logstore')).find((one) => one.textContent === 'risk-engine-prod')!)
    await waitFor(() => expect(screen.getAllByTestId('sls-tab')).toHaveLength(2))
    fireEvent.click(screen.getAllByTestId('sls-tab').find((one) => one.textContent?.includes('payment-service-prod'))!)
    await waitFor(() => expect(screen.getAllByTestId('sls-log').length).toBeGreaterThan(0))
    expect(screen.queryByTestId('sls-target')).toBeNull()
    expect(argsOf('sls_context')).toHaveLength(contexts)
  })
})
