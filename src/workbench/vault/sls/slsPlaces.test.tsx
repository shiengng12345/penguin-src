// Ops › 日志's 「站点与环境」 (approved 2026-11-28, V1 rows): Settings' sites and environments in its order with each
// environment's SLS 日志; only the Ops place used last unfolded (not remembered), an environment with none greyed with
// 去设置, 全部打开 on hover, one-line rows with ★ at the right and the project in the tooltip, the find box narrowing
// it (site · environment names too), Settings' 打开日志 unfolding its place, ⌘K listing them first. Nothing opens by
// itself. Made-up names only.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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
import { resetSitesForTests, type Site, type SiteSlsLogstore } from '../../sites/sitesApi'
import { setLanguage } from '../../lib/i18n'
import { OpsModule } from '../OpsModule'
import { OPS_LOCAL_KEY } from '../opsLocal'
import { resetOpsCache } from '../opsCache'

const A = 'ap-southeast-1.log.aliyuncs.com'
const PROJECTS = ['demo-qat-logs', 'gw-qat-logs', 'demo-uat-logs']
const STORES: Record<string, string[]> = { 'demo-qat-logs': ['api-qat', 'worker-qat'], 'gw-qat-logs': ['edge-qat'], 'demo-uat-logs': ['api-uat'] }
const one = (project: string, logstore: string): SiteSlsLogstore => ({ project, logstore, region: 'ap-southeast-1' })
const place = (env: string, list: SiteSlsLogstore[] = []): Site['environments'][number] => ({ env, vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null, slsLogstores: list })
let sites: Site[] = []
const answer = (cmd: string, args: Record<string, unknown>): unknown => {
  const a = (args.args ?? {}) as Record<string, unknown>
  switch (cmd) {
    case 'sites_list': return structuredClone(sites)
    case 'sls_settings_get': return { endpoint: A, region: 'ap-southeast-1', defaultProject: 'demo-uat-logs' }
    case 'grafana_url_get': return null
    case 'jenkins_url_get': return null
    case 'ops_credential_status': return { set: true, username: 'id', kind: 'token', secret: 's', securityToken: null }
    case 'sls_regions': return [{ region: 'ap-southeast-1', endpoint: A, projects: 3 }]
    case 'sls_projects': return { total: PROJECTS.length, projects: PROJECTS.map((name) => ({ name, description: '', region: 'ap-southeast-1', status: 'Normal' })) }
    case 'sls_logstores': { const list = STORES[a.project as string] ?? []; return { total: list.length, logstores: list } }
    case 'sls_index': return { fullText: true, fields: [], hints: [] }
    case 'sls_histogram': return { buckets: [], total: 0, complete: true }
    case 'sls_logs': return { logs: [], count: 0, complete: true, processedRows: 0, elapsedMs: 1 }
    default: return undefined
  }
}
const tree = (): HTMLElement => screen.getByTestId('sls-env-tree')
const envRow = (id: string): HTMLElement => screen.getByTestId(`sls-tree-env-${id}`)
const shown = (): string[] => within(tree()).queryAllByTestId('sls-env-logstore').map((row) => row.textContent ?? '')
const tabs = (): string[] => screen.queryAllByTestId('sls-tab').map((tab) => tab.textContent ?? '')
const start = async (): Promise<void> => {
  render(<OpsModule active />)
  await waitFor(() => expect(screen.getByTestId('sls-project-name').textContent).toBe('demo-uat-logs'))
}

beforeEach(() => {
  resetOpsCache()
  resetOpenTargets()
  resetSitesForTests()
  setLanguage('zh', { remember: false })
  tauri.calls = []
  tauri.answer = answer
  sites = [
    { key: 'CP', environments: [place('QAT', [one('demo-qat-logs', 'api-qat'), one('gw-qat-logs', 'edge-qat'), one('demo-qat-logs', 'worker-qat')]), place('UAT')] },
    { key: 'NP', environments: [place('QAT'), place('UAT', [one('demo-uat-logs', 'api-uat')])] },
    { key: 'BP', environments: [place('UAT', [one('demo-uat-logs', 'api-uat')])] },
  ]
  deletePersistedValue(OPS_LOCAL_KEY)
  // The Ops place used last (Vault / Argo CD): CP · QAT; one favourite.
  setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls', place: { site: 'CP', env: 'QAT' }, sls: { favourites: ['gw-qat-logs/edge-qat'] } }))
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})

describe('站点与环境 in the side list', () => {
  it('follows Settings’ order; only the Ops place used last is unfolded; one with none is greyed with 去设置; nothing opens', async () => {
    await start()
    await screen.findByTestId('sls-env-tree')
    expect(within(tree()).getAllByRole('group').map((group) => group.getAttribute('aria-label'))).toEqual(['CP', 'NP', 'BP'])
    expect(within(tree()).getAllByRole('button').filter((b) => b.getAttribute('aria-expanded') === 'true' && b.dataset.testid === 'sls-tree-env')).toHaveLength(1)
    expect(within(envRow('CP/QAT')).getByTestId('sls-tree-env').getAttribute('aria-expanded')).toBe('true')
    expect(within(envRow('NP/UAT')).getByTestId('sls-tree-env').getAttribute('aria-expanded')).toBe('false')
    expect(shown()).toEqual(['api-qat', 'edge-qat', 'worker-qat'])
    // Empty: greyed, no fold, 去设置 to that environment's settings.
    expect(within(envRow('CP/UAT')).queryByTestId('sls-tree-env')).toBeNull()
    expect(within(envRow('CP/UAT')).getByTestId('sls-tree-env-setup').getAttribute('href')).toBe('#settings/sites/CP/UAT')
    // Wider while the tree is there; the top bar's cell follows; no tab opened by itself.
    expect(screen.getByTestId('sls-logstores').className).toContain('w-[228px]')
    expect(screen.getByTestId('sls-project').className).toContain('w-[228px]')
    expect(tabs()).toEqual([])
    expect(screen.getByTestId('sls-logstores').textContent).toContain('这个 project')
  })

  it('V1 rows: one line in the tree’s type, ★ at the right for a favourite, the project in the tooltip; a click opens it', async () => {
    await start()
    await screen.findByTestId('sls-env-tree')
    const rows = within(tree()).getAllByTestId('sls-env-logstore')
    expect(rows[0]!.className).toContain('h-7')
    expect(rows[0]!.className).toContain('text-[12.5px]')
    expect(rows[0]!.className).not.toContain('font-mono')
    expect(rows[0]!.title).toBe('demo-qat-logs / api-qat')
    expect(rows[0]!.getAttribute('aria-label')).toBe('api-qat · demo-qat-logs')
    expect(within(rows[1]!).getByTestId('sls-env-logstore-star')).toBeTruthy()
    expect(within(rows[0]!).queryByTestId('sls-env-logstore-star')).toBeNull()
    expect(rows[1]!.lastElementChild?.getAttribute('data-testid')).toBe('sls-env-logstore-star')
    fireEvent.click(rows[1]!)
    await waitFor(() => expect(tabs().some((tab) => tab.endsWith('edge-qat'))).toBe(true))
    expect(within(tree()).getAllByTestId('sls-env-logstore')[1]!.getAttribute('aria-current')).toBe('true')
    // 这个 project's rows are V1 too.
    const side = within(screen.getByTestId('sls-logstores')).getAllByTestId('sls-logstore')[0]!
    expect(side.className).toContain('h-7')
    expect(side.className).not.toContain('font-mono')
  })

  it('folds and unfolds; 全部打开 opens every logstore of the environment', async () => {
    await start()
    await screen.findByTestId('sls-env-tree')
    fireEvent.click(within(envRow('NP/UAT')).getByTestId('sls-tree-env'))
    expect(shown()).toEqual(['api-qat', 'edge-qat', 'worker-qat', 'api-uat'])
    fireEvent.click(screen.getByTestId('sls-tree-site-CP'))
    expect(shown()).toEqual(['api-uat'])
    fireEvent.click(screen.getByTestId('sls-tree-site-CP'))
    fireEvent.click(within(envRow('CP/QAT')).getByTestId('sls-env-open-all'))
    await waitFor(() => expect(tabs()).toHaveLength(3))
  })

  it('the find box narrows it by logstore, and by site · environment name', async () => {
    await start()
    await screen.findByTestId('sls-env-tree')
    fireEvent.change(screen.getByTestId('sls-logstores-find'), { target: { value: 'edge' } })
    expect(shown()).toEqual(['edge-qat'])
    expect(within(tree()).getAllByRole('group').map((group) => group.getAttribute('aria-label'))).toEqual(['CP'])
    fireEvent.change(screen.getByTestId('sls-logstores-find'), { target: { value: 'np uat' } })
    expect(shown()).toEqual(['api-uat'])
    expect(within(tree()).getAllByRole('group').map((group) => group.getAttribute('aria-label'))).toEqual(['NP'])
  })

  it('Settings’ 打开日志 unfolds that site · environment only, and opens no tab', async () => {
    await start()
    await screen.findByTestId('sls-env-tree')
    act(() => openTarget({ module: 'sls', site: 'BP', env: 'UAT' }))
    await waitFor(() => expect(within(envRow('BP/UAT')).getByTestId('sls-tree-env').getAttribute('aria-expanded')).toBe('true'))
    expect(within(envRow('CP/QAT')).getByTestId('sls-tree-env').getAttribute('aria-expanded')).toBe('false')
    expect(tabs()).toEqual([])
  })

  it('⌘K lists every site · environment’s logstores first, one row each, found by the place too', async () => {
    await start()
    await screen.findByTestId('sls-env-tree')
    fireEvent.keyDown(document, { key: 'k', metaKey: true })
    const input = await screen.findByLabelText('搜索全部 project 的 logstore')
    fireEvent.change(input, { target: { value: 'bp uat' } })
    const titles = await screen.findAllByTestId('sls-palette-title')
    expect(titles[0]!.textContent).toBe('api-uat')
    expect(titles[0]!.closest('li')!.textContent).toContain('BP · UAT')
    fireEvent.click(titles[0]!.closest('li')!)
    await waitFor(() => expect(tabs().some((tab) => tab.endsWith('api-uat'))).toBe(true))
  })

  it('a logstore kept in another region opens as a tab and is read there (tree and ⌘K): Penguin reads each in its own region, no 切换', async () => {
    sites = [{ key: 'CP', environments: [place('QAT', [one('demo-qat-logs', 'api-qat'), { project: 'us-qat-logs', logstore: 'us-api', region: 'us-west-1' }])] }]
    await start()
    await screen.findByTestId('sls-env-tree')
    // ⌘K first, then the tree: the same tab, read (Rust sends it to the project's own region).
    fireEvent.keyDown(document, { key: 'k', metaKey: true })
    fireEvent.change(await screen.findByLabelText('搜索全部 project 的 logstore'), { target: { value: 'us-api' } })
    fireEvent.click((await screen.findAllByTestId('sls-palette-title'))[0]!.closest('li')!)
    await waitFor(() => expect(tabs().some((tab) => tab.endsWith('us-api'))).toBe(true))
    fireEvent.click(within(tree()).getAllByTestId('sls-env-logstore')[1]!)
    expect(tabs()).toHaveLength(1)
    expect(screen.queryByTestId('sls-tab-away')).toBeNull()
    await waitFor(() => expect(tauri.calls.some((call) => (call.cmd === 'sls_histogram' || call.cmd === 'sls_logs' || call.cmd === 'sls_index') && JSON.stringify(call.args).includes('us-qat-logs'))).toBe(true))
    // The region SLS is connected to stays as it is.
    expect(tauri.calls.some((call) => call.cmd === 'sls_settings_set')).toBe(false)
  })

  it('no SLS 日志 anywhere: no tree, the side list as before', async () => {
    sites = [{ key: 'CP', environments: [place('QAT')] }]
    await start()
    await waitFor(() => expect(within(screen.getByTestId('sls-logstores')).getAllByTestId('sls-logstore').length).toBeGreaterThan(0))
    expect(screen.queryByTestId('sls-env-tree')).toBeNull()
    expect(screen.getByTestId('sls-logstores').className).toContain('w-[200px]')
  })
})
