// Linkage item 2 (owner-approved mock M2, 2026-11-28): logs by site · environment. Every time the page shows is
// Malaysia time and says so (「MYT (UTC+8)」), whatever the computer's zone; a tab opened for a place carries it in its
// header (`CP · QAT · <logstore> · 11-15 06:13 – 07:13 MYT (UTC+8)`); 查不到 (blue, complete), 范围不完整 (amber, with
// 再查一次) above the list and 查询失败 (red, place · logstore first) under the query box are three different notes; ⌘K
// says a missing environment in one row with 去设置 › 站点与环境 and stays a centred popup. Made-up names only.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))

import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { openLinkFor, openTarget, parseOpenLink, resetOpenTargets } from '../../openLink'
import { resetSitesForTests, type Site, type SiteSlsLogstore } from '../../sites/sitesApi'
import { setLanguage } from '../../lib/i18n'
import { OpsModule } from '../OpsModule'
import { OPS_LOCAL_KEY } from '../opsLocal'
import { resetOpsCache } from '../opsCache'
import { logTime } from './SlsLogs'
import { mytRange, stamp } from './SlsTimePicker'
import { parseStamp, resolveTime } from './slsState'

describe('every time the page shows is MYT, on a computer in any zone', () => {
  const zone = process.env.TZ
  beforeAll(() => { process.env.TZ = 'UTC' })
  afterAll(() => { process.env.TZ = zone })

  it('formats and reads MYT on a UTC computer: 2023-11-14 22:13:20Z is 2023-11-15 06:13:20', () => {
    expect(new Date(0).getTimezoneOffset()).toBe(0)
    expect(stamp(1_700_000_000)).toBe('2023-11-15 06:13:20')
    expect(parseStamp('2023-11-15 06:13:20')).toBe(1_700_000_000)
    expect(logTime(1_700_000_000, 'full')).toBe('2023-11-15 06:13:20')
    expect(logTime(1_700_000_000, 'iso')).toBe('2023-11-15T06:13:20+08:00')
    expect(logTime(1_700_000_000, 'short')).toContain('06:13:20')
    expect(mytRange(1_700_000_000, 1_700_003_600)).toBe('11-15 06:13 – 07:13 MYT (UTC+8)')
    expect(mytRange(1_700_000_000, 1_700_086_400)).toBe('11-15 06:13 – 11-16 06:13 MYT (UTC+8)')
  })

  it('“today”, “yesterday” and an aligned day are MYT days', () => {
    const now = Date.UTC(2023, 10, 14, 22, 13, 20) // 2023-11-15 06:13:20 MYT
    const midnight = Date.UTC(2023, 10, 14, 16, 0, 0) / 1000 // 2023-11-15 00:00 MYT
    expect(resolveTime({ preset: 'today' }, now)).toEqual({ from: midnight, to: now / 1000 })
    expect(resolveTime({ preset: 'yesterday' }, now)).toEqual({ from: midnight - 86_400, to: midnight })
    expect(resolveTime({ preset: '1d', align: true }, now).from).toBe(midnight - 86_400)
    expect(resolveTime({ preset: 'this-month' }, now).from).toBe(Date.UTC(2023, 9, 31, 16, 0, 0) / 1000)
  })
})

describe('a link carries the place a logstore was read for', () => {
  it('round-trips site and env; half a place or a bad code is refused', () => {
    const parsed = parseOpenLink('penguin://open/sls?logstore=api-qat&site=CP&env=QAT&from=1700000000&to=1700003600')
    expect(parsed.ok && parsed.target).toEqual({ module: 'sls', logstore: 'api-qat', site: 'CP', env: 'QAT', from: 1_700_000_000, to: 1_700_003_600 })
    if (parsed.ok) expect(parseOpenLink(openLinkFor(parsed.target))).toEqual(parsed)
    expect(parseOpenLink('penguin://open/sls?logstore=a&site=CP').ok).toBe(false)
    expect(parseOpenLink('penguin://open/sls?logstore=a&site=C%20P&env=QAT').ok).toBe(false)
  })
})

const A = 'ap-southeast-1.log.aliyuncs.com'
const PROJECTS = ['demo-qat-logs', 'demo-uat-logs']
const STORES: Record<string, string[]> = { 'demo-qat-logs': ['api-qat'], 'demo-uat-logs': ['api-uat'] }
const one = (project: string, logstore: string): SiteSlsLogstore => ({ project, logstore, region: 'ap-southeast-1' })
const place = (env: string, list: SiteSlsLogstore[] = []): Site['environments'][number] => ({ env, vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null, slsLogstores: list })
let logs: () => unknown = () => ({ logs: [], count: 0, complete: true, processedRows: 0, elapsedMs: 1 })
const answer = (cmd: string, args: Record<string, unknown>): unknown => {
  const a = (args.args ?? {}) as Record<string, unknown>
  switch (cmd) {
    case 'sites_list': return [{ key: 'CP', environments: [place('QAT', [one('demo-qat-logs', 'api-qat')]), place('UAT')] }]
    case 'sls_settings_get': return { endpoint: A, region: 'ap-southeast-1', defaultProject: 'demo-uat-logs' }
    case 'grafana_url_get': return null
    case 'jenkins_url_get': return null
    case 'ops_credential_status': return { set: true, username: 'id', kind: 'token', secret: 's', securityToken: null }
    case 'sls_projects': return { total: PROJECTS.length, projects: PROJECTS.map((name) => ({ name, description: '', region: 'ap-southeast-1', status: 'Normal' })) }
    case 'sls_logstores': { const list = STORES[a.project as string] ?? []; return { total: list.length, logstores: list } }
    case 'sls_index': return { fullText: true, fields: [], hints: [] }
    case 'sls_histogram': return { buckets: [], total: 0, complete: true }
    case 'sls_logs': return logs()
    default: return undefined
  }
}
const start = async (): Promise<void> => {
  render(<OpsModule active />)
  await waitFor(() => expect(screen.getByTestId('sls-project-name').textContent).toBe('demo-uat-logs'))
}
const openFromTree = async (): Promise<void> => {
  await start()
  fireEvent.click(within(await screen.findByTestId('sls-env-tree')).getAllByTestId('sls-env-logstore')[0]!)
  await screen.findByTestId('sls-view')
}
const palette = async (query: string): Promise<HTMLElement[]> => {
  fireEvent.keyDown(document, { key: 'k', metaKey: true })
  fireEvent.change(await screen.findByLabelText('搜索全部 project 的 logstore'), { target: { value: query } })
  return within(screen.getByRole('dialog')).queryAllByRole('option')
}

beforeEach(() => {
  resetOpsCache()
  resetOpenTargets()
  resetSitesForTests()
  setLanguage('zh', { remember: false })
  tauri.calls = []
  tauri.answer = answer
  logs = () => ({ logs: [], count: 0, complete: true, processedRows: 0, elapsedMs: 1 })
  deletePersistedValue(OPS_LOCAL_KEY)
  setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls', place: { site: 'CP', env: 'QAT' } }))
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})

describe('a tab for a site · environment', () => {
  it('says the place beside the query, names the logstore for a screen reader, and gives the range read in MYT on the time button', async () => {
    await openFromTree()
    expect((await screen.findByTestId('sls-view-place')).textContent).toBe('CP · QAT')
    expect(screen.getByTestId('sls-view-title').textContent).toBe('api-qat')
    await waitFor(() => expect(screen.getByTestId('sls-time').title).toMatch(/^\d\d-\d\d \d\d:\d\d – (\d\d-\d\d )?\d\d:\d\d MYT \(UTC\+8\)$/))
  })

  it('a link with site and env opens its tab with the place', async () => {
    await start()
    act(() => openTarget({ module: 'sls', project: 'demo-qat-logs', logstore: 'api-qat', site: 'CP', env: 'QAT', from: 1_700_000_000, to: 1_700_003_600 }))
    expect((await screen.findByTestId('sls-view-place')).textContent).toBe('CP · QAT')
    await waitFor(() => expect(screen.getByTestId('sls-time').title).toBe('11-15 06:13 – 07:13 MYT (UTC+8)'))
  })

  it('查不到: read in full and nothing matched, a blue note above the list naming the place and the range', async () => {
    await openFromTree()
    const note = await screen.findByTestId('sls-note-none')
    expect(note.textContent).toContain('查不到')
    expect(note.textContent).toContain('CP · QAT · api-qat')
    expect(note.textContent).toContain('MYT (UTC+8)')
    expect(note.textContent).toContain('已经查完整，不是出错')
    expect(screen.queryByTestId('sls-note-incomplete')).toBeNull()
    expect(screen.queryByTestId('sls-problem')).toBeNull()
  })

  it('查不到 on an empty `_name_` field (CP UAT r5, m42556-7): says how many its tag finds, and 改用 runs that search', async () => {
    const hinted = { fields: ['_container_name_'], query: '__tag__:_container_name_: demo-svc', count: 14006, zh: 'x', en: 'x' }
    logs = () => ({ logs: [], count: 0, complete: true, processedRows: 0, elapsedMs: 1, emptyHint: hinted })
    await openFromTree()
    const note = await screen.findByTestId('sls-note-tag')
    expect(note.textContent).toContain('_container_name_ 在这段时间查不到日志（0 条），改用 __tag__:_container_name_ 有 14006 条')
    expect(screen.getByTestId('sls-note-none')).toBeTruthy()
    fireEvent.click(within(note).getByRole('button', { name: '改用这个查询' }))
    await waitFor(() => expect(tauri.calls.filter((call) => call.cmd === 'sls_logs').at(-1)?.args.args).toMatchObject({ query: hinted.query }))
  })

  it('范围不完整: an amber note above the list with 再查一次, which reads again', async () => {
    logs = () => ({ logs: [{ time: 1_700_000_000, source: 's', topic: '', tags: {}, fields: { level: 'INFO' }, packId: 'P-1', packMeta: '0|a|1|0' }], count: 1, complete: false, processedRows: 1, elapsedMs: 1 })
    await openFromTree()
    const note = await screen.findByTestId('sls-note-incomplete')
    expect(note.textContent).toContain('范围不完整')
    expect(note.textContent).toContain('CP · QAT · api-qat')
    expect(note.textContent).toContain('MYT (UTC+8)')
    expect(screen.queryByTestId('sls-note-none')).toBeNull()
    const before = tauri.calls.filter((call) => call.cmd === 'sls_logs').length
    fireEvent.click(within(note).getByRole('button', { name: '再查一次' }))
    await waitFor(() => expect(tauri.calls.filter((call) => call.cmd === 'sls_logs').length).toBeGreaterThan(before))
  })

  it('查询失败: the red note under the query box starts with place · logstore and keeps SLS’s reason', async () => {
    logs = () => { throw { code: 'QUERY_ERROR', message_zh: '查询语句写错了：key (content) is not config as key value config', message_en: 'The query is not valid', retryable: false } }
    await openFromTree()
    const problem = await screen.findByTestId('sls-problem')
    expect(problem.textContent).toMatch(/^CP · QAT · api-qat 查询失败：查询语句写错了：key \(content\)/)
    expect(screen.queryByTestId('sls-note-none')).toBeNull()
  })
})

describe('⌘K and a place that is not there', () => {
  it('“cp prod” when CP has no PROD: one row saying so, listing what CP has, with 去设置 › 站点与环境 that goes there', async () => {
    await start()
    await screen.findByTestId('sls-env-tree')
    const rows = await palette('cp prod')
    expect(rows[0]!.textContent).toContain('CP 没有 PROD 环境。CP 现有：QAT、UAT')
    expect(within(rows[0]!).getByTestId('sls-palette-setup').textContent).toBe('去设置 › 站点与环境')
    expect(screen.getByRole('dialog').hasAttribute('data-pg-popup')).toBe(true)
    fireEvent.click(rows[0]!)
    await waitFor(() => expect(window.location.hash).toBe('#settings/sites/CP'))
  })

  it('every separator works (space, ·, /, -); a place that is there gets no such row', async () => {
    await start()
    await screen.findByTestId('sls-env-tree')
    for (const query of ['cp·prod', 'CP/PROD', 'cp-prod']) {
      const rows = await palette(query)
      expect(rows[0]!.textContent, query).toContain('CP 没有 PROD 环境')
      fireEvent.keyDown(screen.getByLabelText('搜索全部 project 的 logstore'), { key: 'Escape' })
      await waitFor(() => expect(screen.queryByLabelText('搜索全部 project 的 logstore')).toBeNull())
    }
    const rows = await palette('cp qat')
    expect(screen.queryByTestId('sls-palette-setup')).toBeNull()
    expect(rows[0]!.textContent).toContain('CP · QAT')
  })
})
