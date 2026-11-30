// Ops › 日志's 切换 (2026-11-28 redesign): a centred project picker whose env tabs come from the name's words, picking a
// project switches the side list at once, tabs kept across projects and regions (another region's greyed), ⌘K finds
// projects, and a narrow window reaches the logstores through 「Logstore」. Made-up project names only.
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
import { openTarget, resetOpenTargets } from '../../openLink'
import { OpsModule } from '../OpsModule'
import type { OpsError } from '../opsApi'
import { OPS_LOCAL_KEY, readLocal, type SlsLocal } from '../opsLocal'
import { resetOpsCache } from '../opsCache'
import { openTab, stampTabs } from './slsCases'
import { envOf, envTabs } from './SlsTabs'

const A = 'ap-southeast-1.log.aliyuncs.com'
const B = 'cn-hongkong.log.aliyuncs.com'
const PROJECTS_A = ['pay-prod-logs', 'pay-production', 'uat-to-prod-sync', 'gateway-uat-logs', 'gateway-uat2', 'ai-qat-logs', 'risk-preprod', 'shared-logs']
const PROJECTS_B = ['hk-prod-logs', 'hk-uat-logs']
const STORES: Record<string, string[]> = {
  'pay-prod-logs': ['app-log', 'nginx-access', 'audit-log'],
  'gateway-uat-logs': ['gw-access', 'gw-error'],
  'ai-qat-logs': ['ai-a-qat', 'ai-b-qat', 'ai-c-qat', 'ai-d-qat'],
  'shared-logs': [],
  'hk-prod-logs': ['hk-app'],
  'hk-uat-logs': ['hk-uat-app'],
}
const opsError = (code: string): OpsError => ({ code, message_zh: code, message_en: code, retryable: false })

let stored: { endpoint: string; region: string; defaultProject: string | null }
/** Per project: an answer held back until the test lets it go, or a failure. */
let held: Record<string, Promise<unknown>> = {}
let failing = new Set<string>()
const deferred = (): { promise: Promise<unknown>; resolve(value: unknown): void } => {
  let resolve!: (value: unknown) => void
  const promise = new Promise<unknown>((done) => { resolve = done })
  return { promise, resolve }
}
const answer = (cmd: string, args: Record<string, unknown>): unknown => {
  const a = (args.args ?? {}) as Record<string, unknown>
  switch (cmd) {
    case 'sites_list': return []
    case 'sls_settings_get': return stored
    case 'sls_settings_set': stored = args.settings as typeof stored; return stored
    case 'sls_default_project_set': stored = { ...stored, defaultProject: (args.project as string | null) ?? null }; return stored
    case 'grafana_url_get': return null
    case 'jenkins_url_get': return null
    case 'ops_credential_status': return { set: true, username: 'id', kind: 'token', secret: 's', securityToken: null }
    case 'sls_regions': return [{ region: 'ap-southeast-1', endpoint: A, projects: 8 }, { region: 'cn-hongkong', endpoint: B, projects: 2 }]
    case 'sls_projects': {
      const names = stored.endpoint === B ? PROJECTS_B : PROJECTS_A
      return { total: names.length, projects: names.map((name) => ({ name, description: '', region: stored.region, status: 'Normal' })) }
    }
    case 'sls_logstores': {
      const project = a.project as string
      if (project in held) return held[project]
      if (failing.has(project)) throw opsError('SLS_FAILED')
      const logstores = STORES[project] ?? ['default-log']
      return { total: logstores.length, logstores }
    }
    case 'sls_index': return { fullText: true, fields: [], hints: [] }
    case 'sls_histogram': return { buckets: [], total: 0, complete: true }
    case 'sls_logs': return { logs: [], count: 0, complete: true, processedRows: 0, elapsedMs: 1 }
    default: return undefined
  }
}
const calls = (cmd: string): Array<Record<string, unknown>> => tauri.calls.filter((call) => call.cmd === cmd).map((call) => (call.args.args ?? call.args) as Record<string, unknown>)
const header = (): string => screen.getByTestId('sls-project-name').textContent ?? ''
const sideStores = (): string[] => within(screen.getByTestId('sls-logstores')).queryAllByTestId('sls-logstore').map((row) => row.textContent ?? '')
const picker = (): HTMLElement => { fireEvent.click(screen.getByTestId('sls-switch')); return screen.getByTestId('sls-switch-panel') }
const pickerRows = (box: HTMLElement): string[] => within(box).queryAllByTestId('sls-switch-project').map((row) => row.getAttribute('title') ?? '')
const pickProject = (box: HTMLElement, name: string): void => { fireEvent.click(within(box).getAllByTestId('sls-switch-project').find((row) => row.getAttribute('title') === name)!) }
const envTab = (box: HTMLElement): string => within(within(box).getByTestId('sls-switch-env')).getAllByRole('radio').find((one) => one.getAttribute('aria-checked') === 'true')!.textContent ?? ''
const start = async (): Promise<void> => {
  render(<OpsModule active />)
  await waitFor(() => expect(header()).toBe('pay-prod-logs'))
  await waitFor(() => expect(sideStores()).toEqual(STORES['pay-prod-logs']))
}
const openStore = async (name: string): Promise<void> => {
  fireEvent.click(within(screen.getByTestId('sls-logstores')).getAllByTestId('sls-logstore').find((row) => row.textContent === name)!)
  await waitFor(() => expect(screen.getAllByTestId('sls-tab').some((tab) => tab.getAttribute('aria-selected') === 'true' && tab.textContent?.endsWith(name))).toBe(true))
}
/** A narrow window (under 768 px): no side list. */
const narrowWindow = (): void => {
  window.matchMedia = ((query: string) => ({ matches: query.includes('max-width: 767px'), media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia
}
const realMatchMedia = window.matchMedia

beforeEach(() => {
  resetOpsCache()
  resetOpenTargets()
  tauri.calls = []
  tauri.answer = answer
  held = {}
  failing = new Set()
  stored = { endpoint: A, region: 'ap-southeast-1', defaultProject: 'pay-prod-logs' }
  deletePersistedValue(OPS_LOCAL_KEY)
  setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls' }))
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { window.matchMedia = realMatchMedia })

describe('the env a project name says', () => {
  it('whole words split on - _ . (a number after one counts), production is PROD, preprod is not, PROD wins over another', () => {
    expect(envOf('pay-prod-logs')).toBe('PROD')
    expect(envOf('pay-production')).toBe('PROD')
    expect(envOf('PAY_PROD.logs')).toBe('PROD')
    expect(envOf('gateway-uat-logs')).toBe('UAT')
    expect(envOf('gateway-uat2')).toBe('UAT')
    expect(envOf('core-prod2')).toBe('PROD')
    expect(envOf('ai-qat-logs')).toBe('QAT')
    expect(envOf('risk-preprod')).toBeNull()
    expect(envOf('shared-logs')).toBeNull()
    expect(envOf('product-data')).toBeNull()
    expect(envOf('preview-logs')).toBeNull()
    expect(envOf('app-test-logs')).toBeNull()
    expect(envOf('app-dev')).toBeNull()
    expect(envOf('uat-to-prod-sync')).toBe('PROD')
    expect(envOf('qat-uat-bridge')).toBe('UAT')
  })

  it('tabs: 全部 first, only PROD / UAT / QAT that have projects, 其他 last when it has any; every project counted once', () => {
    expect(envTabs(PROJECTS_A)).toEqual([{ value: 'all', n: 8 }, { value: 'PROD', n: 3 }, { value: 'UAT', n: 2 }, { value: 'QAT', n: 1 }, { value: 'other', n: 2 }])
    expect(envTabs(['a-uat', 'b-uat'])).toEqual([{ value: 'all', n: 2 }, { value: 'UAT', n: 2 }])
    expect(envTabs(['plain'])).toEqual([{ value: 'all', n: 1 }, { value: 'other', n: 1 }])
  })
})

describe('切换', () => {
  it('a centred picker on 全部; a click on a project switches the side list to it at once (no tab opened); a logstore opens or shows its tab', async () => {
    await start()
    const box = picker()
    expect(box.getAttribute('role')).toBe('dialog')
    expect(envTab(box)).toBe('All8')
    expect(within(within(box).getByTestId('sls-switch-env')).getAllByRole('radio').map((one) => one.textContent)).toEqual(['All8', 'PROD3', 'UAT2', 'QAT1', 'Other2'])
    expect(pickerRows(box)).toEqual(PROJECTS_A)
    pickProject(box, 'gateway-uat-logs')
    await waitFor(() => expect(screen.queryByTestId('sls-switch-panel')).toBeNull())
    expect(header()).toBe('gateway-uat-logs')
    await waitFor(() => expect(sideStores()).toEqual(['gw-access', 'gw-error']))
    expect(screen.getByTestId('sls-logstores-count').textContent).toBe('· 2')
    expect(screen.queryAllByTestId('sls-tab')).toHaveLength(0)
    expect(calls('sls_logs')).toEqual([])
    expect(readLocal().sls?.projectBy).toEqual({ [A]: 'gateway-uat-logs' })
    await openStore('gw-error')
    await waitFor(() => expect(calls('sls_logs').at(-1)).toMatchObject({ project: 'gateway-uat-logs', logstore: 'gw-error' }))
    // Opened again: its tab is shown, not a second one.
    await openStore('gw-error')
    expect(screen.getAllByTestId('sls-tab')).toHaveLength(1)
    expect(readLocal().sls?.cases?.[0]?.tabs[0]).toMatchObject({ project: 'gateway-uat-logs', logstore: 'gw-error', endpoint: A, region: 'ap-southeast-1' })
  })

  it('env tabs filter; it opens on 全部 again every time; Enter picks the first; a search hidden by the tab says how many 全部 has', async () => {
    await start()
    let box = picker()
    fireEvent.click(within(within(box).getByTestId('sls-switch-env')).getByRole('radio', { name: /^PROD/ }))
    expect(pickerRows(box)).toEqual(['pay-prod-logs', 'pay-production', 'uat-to-prod-sync'])
    fireEvent.change(within(box).getByTestId('sls-switch-find'), { target: { value: 'gateway' } })
    expect(pickerRows(box)).toEqual([])
    expect(within(box).getByText('No project matches')).toBeTruthy()
    expect(within(box).getByTestId('sls-switch-elsewhere').textContent).toBe('More matches in All: 2')
    fireEvent.click(within(box).getByTestId('sls-switch-elsewhere'))
    expect(envTab(box)).toBe('All8')
    // A clicked hint shows 全部: its rows are the matches.
    await waitFor(() => expect(pickerRows(box)).toEqual(['gateway-uat-logs', 'gateway-uat2']))
    fireEvent.click(within(box).getByTestId('sls-switch-close'))
    await waitFor(() => expect(screen.queryByTestId('sls-switch-panel')).toBeNull())
    box = picker()
    expect(envTab(box)).toBe('All8')
    fireEvent.click(within(within(box).getByTestId('sls-switch-env')).getByRole('radio', { name: /^QAT/ }))
    fireEvent.change(within(box).getByTestId('sls-switch-find'), { target: { value: 'qat' } })
    fireEvent.keyDown(within(box).getByTestId('sls-switch-find'), { key: 'Enter' })
    await waitFor(() => expect(header()).toBe('ai-qat-logs'))
    box = picker()
    expect(envTab(box)).toBe('All8')
  })

  it('the default: 「默认」 on its row, 设为默认 / 取消默认 per row', async () => {
    await start()
    const box = picker()
    const row = (name: string): HTMLElement => within(box).getAllByTestId('sls-switch-row').find((one) => within(one).getByTestId('sls-switch-project').getAttribute('title') === name)!
    expect(within(row('pay-prod-logs')).getByText('Default')).toBeTruthy()
    expect(within(row('pay-prod-logs')).getByTestId('sls-switch-default').textContent).toBe('Remove default')
    fireEvent.click(within(row('ai-qat-logs')).getByTestId('sls-switch-default'))
    await waitFor(() => expect(calls('sls_default_project_set')).toEqual([{ project: 'ai-qat-logs' }]))
    // A second press while the first is saving sends nothing more.
    let release!: () => void
    tauri.answer = (cmd, args) => (cmd === 'sls_default_project_set' ? new Promise((done) => { release = () => done(answer(cmd, args)) }) : answer(cmd, args))
    fireEvent.click(within(row('gateway-uat-logs')).getByTestId('sls-switch-default'))
    fireEvent.click(within(row('gateway-uat-logs')).getByTestId('sls-switch-default'))
    await act(async () => { release() })
    await waitFor(() => expect(within(row('gateway-uat-logs')).getByText('Default')).toBeTruthy())
    expect(calls('sls_default_project_set')).toEqual([{ project: 'ai-qat-logs' }, { project: 'gateway-uat-logs' }])
    // Setting the default switches nothing.
    expect(header()).toBe('pay-prod-logs')
  })

  it('the browsed project is not the shown tab\'s: switching keeps the tab, marked with its project; clicking it follows it', async () => {
    await start()
    await openStore('app-log')
    expect(screen.queryByTestId('sls-tab-project')).toBeNull()
    pickProject(picker(), 'gateway-uat-logs')
    await waitFor(() => expect(header()).toBe('gateway-uat-logs'))
    await waitFor(() => expect(sideStores()).toEqual(['gw-access', 'gw-error']))
    const tab = screen.getAllByTestId('sls-tab')[0]!
    expect(tab.getAttribute('aria-selected')).toBe('true')
    expect(within(tab).getByTestId('sls-tab-project').textContent).toBe('pay-prod-logs')
    expect(tab.getAttribute('aria-label')).toBe('pay-prod-logs / app-log')
    // A tab of the project browsed has no project line.
    await openStore('gw-access')
    expect(screen.getAllByTestId('sls-tab').map((one) => within(one).queryByTestId('sls-tab-project')?.textContent ?? '')).toEqual(['pay-prod-logs', ''])
    // Closing the shown tab moves focus passively: the browsed project stays.
    fireEvent.keyDown(document, { key: 'w', metaKey: true })
    await waitFor(() => expect(screen.getAllByTestId('sls-tab')).toHaveLength(1))
    expect(header()).toBe('gateway-uat-logs')
    fireEvent.click(screen.getAllByTestId('sls-tab')[0]!)
    await waitFor(() => expect(header()).toBe('pay-prod-logs'))
    expect(screen.queryByTestId('sls-tab-project')).toBeNull()
  })
})

describe('the side list', () => {
  it('says it is reading, why it failed (重试 reads again), and when a project has no logstore; a project read before shows at once', async () => {
    const slow = deferred()
    held['gateway-uat-logs'] = slow.promise
    failing.add('risk-preprod')
    await start()
    pickProject(picker(), 'gateway-uat-logs')
    expect((await screen.findByTestId('sls-logstores-loading')).textContent).toBe('Reading the logstores of gateway-uat-logs…')
    await act(async () => { slow.resolve({ total: 1, logstores: ['gw-only'] }) })
    await waitFor(() => expect(sideStores()).toEqual(['gw-only']))
    pickProject(picker(), 'risk-preprod')
    const problem = await screen.findByTestId('sls-logstores-problem')
    failing.delete('risk-preprod')
    fireEvent.click(within(problem).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(sideStores()).toEqual(['default-log']))
    pickProject(picker(), 'shared-logs')
    expect((await screen.findByTestId('sls-logstores-empty')).textContent).toBe('This project has no logstore')
    // Back to one read before: there at once, while it is read again behind.
    held['gateway-uat-logs'] = deferred().promise
    pickProject(picker(), 'pay-prod-logs')
    await waitFor(() => expect(sideStores()).toEqual(STORES['pay-prod-logs']))
    pickProject(picker(), 'gateway-uat-logs')
    expect(sideStores()).toEqual(['gw-only'])
  })

  it('a late answer for a project left behind never replaces the one picked last', async () => {
    const slow = deferred()
    held['gateway-uat-logs'] = slow.promise
    await start()
    pickProject(picker(), 'gateway-uat-logs')
    await screen.findByTestId('sls-logstores-loading')
    pickProject(picker(), 'ai-qat-logs')
    await waitFor(() => expect(sideStores()).toEqual(STORES['ai-qat-logs']))
    await act(async () => { slow.resolve({ total: 1, logstores: ['late-gw'] }) })
    expect(header()).toBe('ai-qat-logs')
    expect(sideStores()).toEqual(STORES['ai-qat-logs'])
  })
})

describe('regions', () => {
  it('another region\'s tabs are greyed and never queried; one shown offers 切回; each region comes back on the project browsed last there', async () => {
    await start()
    pickProject(picker(), 'gateway-uat-logs')
    await waitFor(() => expect(sideStores()).toEqual(['gw-access', 'gw-error']))
    await openStore('gw-access')
    const box = picker()
    const select = await within(box).findByTestId('sls-region')
    // Every logstore list asked from here on names a project of the region in use, never one left behind.
    const storesSince = (from: number): string[] => tauri.calls.slice(from).filter((call) => call.cmd === 'sls_logstores').map((call) => (call.args.args as { project: string }).project)
    let since = tauri.calls.length
    fireEvent.change(select, { target: { value: B } })
    await waitFor(() => expect(calls('sls_settings_set')).toEqual([{ settings: { endpoint: B, region: 'cn-hongkong', defaultProject: 'pay-prod-logs' } }]))
    // No last project in this region, and the default is not here: the first one.
    await waitFor(() => expect(header()).toBe('hk-prod-logs'))
    await waitFor(() => expect(sideStores()).toEqual(['hk-app']))
    expect(storesSince(since).every((name) => PROJECTS_B.includes(name))).toBe(true)
    const tab = screen.getAllByTestId('sls-tab')[0]!
    expect(tab.getAttribute('data-away')).toBe('true')
    expect(within(tab).getByTestId('sls-tab-project').textContent).toBe('Another region · ap-southeast-1')
    const asked = calls('sls_logs').length
    // The greyed tab is still the one shown: it says where it is instead of searching.
    expect(screen.getByTestId('sls-tab-away')).toBeTruthy()
    fireEvent.click(tab)
    expect(screen.getByTestId('sls-tab-away').textContent).toContain('This tab is in ap-southeast-1')
    expect(screen.queryByTestId('sls-view')).toBeNull()
    pickProject(picker(), 'hk-uat-logs')
    await waitFor(() => expect(header()).toBe('hk-uat-logs'))
    expect(calls('sls_logs').length).toBe(asked)
    fireEvent.click(screen.getAllByTestId('sls-tab')[0]!)
    since = tauri.calls.length
    fireEvent.click(screen.getByTestId('sls-tab-away-back'))
    await waitFor(() => expect(calls('sls_settings_set').at(-1)).toEqual({ settings: { endpoint: A, region: 'ap-southeast-1', defaultProject: 'pay-prod-logs' } }))
    await waitFor(() => expect(header()).toBe('gateway-uat-logs'))
    await waitFor(() => expect(sideStores()).toEqual(['gw-access', 'gw-error']))
    expect(storesSince(since)).toEqual(['gateway-uat-logs'])
    await waitFor(() => expect(calls('sls_logs').at(-1)).toMatchObject({ project: 'gateway-uat-logs', logstore: 'gw-access' }))
    expect(screen.getAllByTestId('sls-tab')[0]!.getAttribute('data-away')).toBeNull()
    expect(readLocal().sls?.projectBy).toEqual({ [A]: 'gateway-uat-logs', [B]: 'hk-uat-logs' })
  })

  it('切回 a tab kept without a region name saves no region, not its address as one', async () => {
    stored = { endpoint: B, region: 'cn-hongkong', defaultProject: null }
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls', sls: { cases: [{ id: 'c1', name: 'x', active: 'ta', tabs: [{ id: 'ta', project: 'pay-prod-logs', logstore: 'app-log', endpoint: A }] }] } satisfies SlsLocal }))
    render(<OpsModule active />)
    fireEvent.click(await screen.findByTestId('sls-tab-away-back'))
    await waitFor(() => expect(calls('sls_settings_set')).toEqual([{ settings: { endpoint: A, region: null, defaultProject: null } }]))
  })

  it('a late logstore list asked under the old region is dropped', async () => {
    const slow = deferred()
    held['ai-qat-logs'] = slow.promise
    await start()
    pickProject(picker(), 'ai-qat-logs')
    await screen.findByTestId('sls-logstores-loading')
    fireEvent.change(await within(picker()).findByTestId('sls-region'), { target: { value: B } })
    await waitFor(() => expect(sideStores()).toEqual(['hk-app']))
    await act(async () => { slow.resolve({ total: 1, logstores: ['late-a'] }) })
    // Back in the first region: ai-qat-logs is read afresh, the late answer was never kept.
    held['ai-qat-logs'] = deferred().promise
    fireEvent.change(await within(picker()).findByTestId('sls-region'), { target: { value: A } })
    await waitFor(() => expect(header()).toBe('ai-qat-logs'))
    expect(await screen.findByTestId('sls-logstores-loading')).toBeTruthy()
    expect(sideStores()).toEqual([])
  })
})

describe('⌘K', () => {
  it('finds projects first (before any logstore list is back); picking one switches to it', async () => {
    await start()
    held['gateway-uat-logs'] = deferred().promise
    held['gateway-uat2'] = deferred().promise
    fireEvent.keyDown(document, { key: 'k', metaKey: true })
    const input = await screen.findByLabelText('Search the logstores of every project')
    fireEvent.change(input, { target: { value: 'gateway-uat-logs' } })
    await waitFor(() => expect(screen.getAllByTestId('sls-palette-title')[0]!.textContent).toBe('gateway-uat-logs'))
    expect(screen.getAllByTestId('sls-palette-package')[0]!.textContent).toBe('Switch to this project')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(header()).toBe('gateway-uat-logs'))
    expect(screen.queryAllByTestId('sls-tab')).toHaveLength(0)
  })
})

describe('a narrow window (728)', () => {
  it('「Logstore」 shows the browsed project\'s logstores in the picker; a project picked there goes on to its logstores', async () => {
    narrowWindow()
    await start()
    fireEvent.click(screen.getByTestId('sls-stores-open'))
    let box = await screen.findByTestId('sls-switch-panel')
    expect(within(box).getByText('Logstores of pay-prod-logs')).toBeTruthy()
    await waitFor(() => expect(within(box).getAllByTestId('sls-switch-store').map((row) => row.textContent)).toEqual(STORES['pay-prod-logs']))
    fireEvent.click(within(box).getByTestId('sls-switch-back'))
    pickProject(box, 'ai-qat-logs')
    // Still open: its logstores now.
    await waitFor(() => expect(within(box).getAllByTestId('sls-switch-store').map((row) => row.textContent)).toEqual(STORES['ai-qat-logs']))
    expect(header()).toBe('ai-qat-logs')
    fireEvent.click(within(box).getAllByTestId('sls-switch-store')[2]!)
    await waitFor(() => expect(screen.queryByTestId('sls-switch-panel')).toBeNull())
    await waitFor(() => expect(calls('sls_logs').at(-1)).toMatchObject({ project: 'ai-qat-logs', logstore: 'ai-c-qat' }))
    // ⌘K's project goes on to its logstores too.
    fireEvent.keyDown(document, { key: 'k', metaKey: true })
    fireEvent.change(await screen.findByLabelText('Search the logstores of every project'), { target: { value: 'gateway-uat-logs' } })
    await waitFor(() => expect(screen.getAllByTestId('sls-palette-title')[0]!.textContent).toBe('gateway-uat-logs'))
    fireEvent.keyDown(screen.getByLabelText('Search the logstores of every project'), { key: 'Enter' })
    box = await screen.findByTestId('sls-switch-panel')
    await waitFor(() => expect(within(box).getAllByTestId('sls-switch-store').map((row) => row.textContent)).toEqual(['gw-access', 'gw-error']))
    expect(header()).toBe('gateway-uat-logs')
  })

  it('the tab shown is scrolled into the tab row', async () => {
    narrowWindow()
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.dataset.testid === 'sls-tab-cell' ? 150 : 0 })
    const left = vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
      const cells = [...(this.parentElement?.querySelectorAll(':scope > [data-testid="sls-tab-cell"]') ?? [])]
      return Math.max(0, cells.indexOf(this)) * 150
    })
    const client = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.dataset.testid === 'sls-tabs' ? 300 : 0 })
    await start()
    const strip = screen.getByTestId('sls-tabs')
    let scroll = 0
    Object.defineProperty(strip, 'scrollLeft', { get: () => scroll, set: (value: number) => { scroll = value }, configurable: true })
    for (const name of STORES['pay-prod-logs']!) {
      fireEvent.click(screen.getByTestId('sls-stores-open'))
      const box = await screen.findByTestId('sls-switch-panel')
      fireEvent.click((await within(box).findAllByTestId('sls-switch-store')).find((row) => row.textContent === name)!)
      await waitFor(() => expect(screen.queryByTestId('sls-switch-panel')).toBeNull())
    }
    // Three tabs of 150 in a row of 300: the third (shown) ends at 450.
    await waitFor(() => expect(scroll).toBe(150))
    fireEvent.click(screen.getAllByTestId('sls-tab')[0]!)
    await waitFor(() => expect(scroll).toBe(0))
    width.mockRestore(); left.mockRestore(); client.mockRestore()
  })
})

describe('kept on this computer', () => {
  it('tabs from before get the region in use as the page opens; the project browsed per region is kept', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls', sls: { project: 'ai-qat-logs', cases: [{ id: 'c1', name: 'x', tabs: [{ id: 'ta', project: 'pay-prod-logs', logstore: 'app-log' }], active: 'ta' }] } satisfies SlsLocal }))
    render(<OpsModule active />)
    // The browsed project from before (kept without a region) is still the one shown, not the tab's.
    await waitFor(() => expect(header()).toBe('ai-qat-logs'))
    await waitFor(() => expect(readLocal().sls?.cases?.[0]?.tabs[0]).toMatchObject({ id: 'ta', endpoint: A, region: 'ap-southeast-1' }))
    await waitFor(() => expect(calls('sls_logs').at(-1)).toMatchObject({ project: 'pay-prod-logs', logstore: 'app-log' }))
    expect(screen.getAllByTestId('sls-tab')[0]!.getAttribute('data-away')).toBeNull()
  })

  it('stampTabs: only tabs without an address, in cases and the tabs from before cases; nothing to do is null', () => {
    const local: SlsLocal = { tabs: [{ id: 'a', project: 'p', logstore: 'l' }], cases: [{ id: 'c1', name: 'x', tabs: [{ id: 'b', project: 'p', logstore: 'l', endpoint: B, region: 'cn-hongkong' }, { id: 'c', project: 'p', logstore: 'm' }] }] }
    const stamped = stampTabs(local, A, 'ap-southeast-1')!
    expect(stamped.tabs).toEqual([{ id: 'a', project: 'p', logstore: 'l', endpoint: A, region: 'ap-southeast-1' }])
    expect(stamped.cases![0]!.tabs.map((tab) => [tab.id, tab.endpoint])).toEqual([['b', B], ['c', A]])
    expect(stampTabs(stamped, A, 'ap-southeast-1')).toBeNull()
    expect(stampTabs(local, '', undefined)).toBeNull()
  })

  it('a logstore open in another region is a new tab, not that one', () => {
    const one = { id: 'c1', name: 'x', tabs: [{ id: 'a', project: 'p', logstore: 'l', endpoint: B }], active: 'a' }
    expect(openTab(one, { id: 'n', project: 'p', logstore: 'l', endpoint: A }, true).tabs.map((tab) => tab.id)).toEqual(['a', 'n'])
    expect(openTab(one, { id: 'n', project: 'p', logstore: 'l', endpoint: B }, true).active).toBe('a')
  })
})

describe('a penguin://open/sls link', () => {
  it('opens its tab in this region and the side list follows its project', async () => {
    await start()
    openTarget({ module: 'sls', project: 'ai-qat-logs', logstore: 'ai-b-qat', preset: '1h' }, 'ai')
    await waitFor(() => expect(header()).toBe('ai-qat-logs'))
    await waitFor(() => expect(calls('sls_logs').at(-1)).toMatchObject({ project: 'ai-qat-logs', logstore: 'ai-b-qat' }))
    expect(readLocal().sls?.cases?.[0]?.tabs[0]).toMatchObject({ project: 'ai-qat-logs', logstore: 'ai-b-qat', endpoint: A })
    expect(readLocal().sls?.projectBy?.[A]).toBe('ai-qat-logs')
    // Without a project: the default one, as before.
    openTarget({ module: 'sls', logstore: 'nginx-access' }, 'ai')
    await waitFor(() => expect(header()).toBe('pay-prod-logs'))
    await waitFor(() => expect(calls('sls_logs').at(-1)).toMatchObject({ project: 'pay-prod-logs', logstore: 'nginx-access' }))
  })
})
