// Settings › 站点与环境 › an environment's 「SLS 日志」 card (approved 2026-11-28): the place's logstores across projects
// in the owner's order (↑ ↓, 移除 through the page's own command; the AI's command only adds), a region tag only for a
// project elsewhere, 打开日志 to that place in Ops › 日志, and the centred picker (the environment's own env tab, ticks
// across projects, ones already there greyed). No card while SLS is not set up and nothing is set. Made-up names only.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Args = Record<string, unknown>
const ipc = vi.hoisted(() => ({ calls: [] as Array<[string, Args]>, handlers: new Map<string, (args: Args) => unknown>() }))
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
  invoke: vi.fn(async (cmd: string, args: Args = {}) => {
    ipc.calls.push([cmd, args])
    const handler = ipc.handlers.get(cmd)
    if (handler) return handler(args)
    if (cmd === 'db_list_app_values') return {}
    if (cmd.startsWith('db_list_')) return []
    if (cmd.startsWith('db_count_')) return 0
    if (cmd.startsWith('db_')) return null
    throw new Error(`no stand-in for ${cmd}`)
  }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))

import { resetSitesForTests, type Site, type SiteEnv, type SiteSlsLogstore } from '../../sites/sitesApi'
import { resetOpenTargets, takeOpenTarget } from '../../openLink'
import { setLanguage } from '../../lib/i18n'
import { SiteSlsCard } from './SiteSlsCard'

const PROJECTS = ['demo-qat-logs', 'gw-qat-logs', 'demo-uat-logs', 'demo-prod-logs', 'shared-logs']
const STORES: Record<string, string[]> = { 'demo-qat-logs': ['api-qat', 'worker-qat', 'audit-qat'], 'gw-qat-logs': ['edge-qat'], 'demo-uat-logs': ['api-uat'] }
const qat = (list: SiteSlsLogstore[]): SiteEnv => ({ env: 'QAT', vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null, slsLogstores: list })
const site: Site = { key: 'CP', environments: [] }
const API: SiteSlsLogstore = { project: 'demo-qat-logs', logstore: 'api-qat', region: 'ap-southeast-1' }
const EDGE: SiteSlsLogstore = { project: 'gw-qat-logs', logstore: 'edge-qat', region: 'cn-hongkong' }
const calls = (cmd: string): Args[] => ipc.calls.filter(([name]) => name === cmd).map(([, args]) => args)

beforeEach(() => {
  ipc.calls.length = 0
  ipc.handlers.clear()
  resetSitesForTests()
  resetOpenTargets()
  setLanguage('zh', { remember: false })
  ipc.handlers.set('sls_settings_get', () => ({ endpoint: 'ap-southeast-1.log.aliyuncs.com', region: 'ap-southeast-1', defaultProject: null }))
  ipc.handlers.set('sls_projects', () => ({ total: PROJECTS.length, projects: PROJECTS.map((name) => ({ name, description: '', region: name.startsWith('gw') ? 'cn-hongkong' : 'ap-southeast-1', status: 'Normal' })) }))
  ipc.handlers.set('sls_logstores', ({ args }) => { const list = STORES[(args as Args).project as string] ?? []; return { total: list.length, logstores: list } })
  ipc.handlers.set('site_env_sls_set', () => [])
  ipc.handlers.set('site_env_sls_add', () => [])
  ipc.handlers.set('sites_list', () => [])
})

describe('the SLS 日志 card', () => {
  it('is not there while SLS is not set up and nothing is set; one already set stays, to be removed', async () => {
    ipc.handlers.set('sls_settings_get', () => null)
    const { container, rerender } = render(<SiteSlsCard site={site} env={qat([])} />)
    await waitFor(() => expect(calls('sls_settings_get')).toHaveLength(1))
    await act(async () => undefined)
    expect(container.textContent).toBe('')
    rerender(<SiteSlsCard site={site} env={qat([API])} />)
    expect(screen.getByTestId('sls-block')).toBeTruthy()
    expect(screen.queryByTestId('sls-block-add')).toBeNull()
    expect(screen.getAllByTestId('sls-block-remove')).toHaveLength(1)
  })

  it('empty: one sentence on what it is for, and 添加 logstore as a plain button', async () => {
    render(<SiteSlsCard site={site} env={qat([])} />)
    const empty = await screen.findByTestId('sls-block-empty')
    expect(empty.textContent).toBe('还没有 logstore。加了以后，日志页和 AI 先看这里。')
    expect(screen.getByRole('button', { name: '添加 logstore' }).textContent).toBe('添加')
    expect(screen.queryByTestId('sls-block-open')).toBeNull()
    expect(screen.getByTestId('sls-block-add').className).not.toContain('bg-primary')
  })

  it('lists the logstores numbered in order with their project; a region tag only for a project elsewhere', async () => {
    render(<SiteSlsCard site={site} env={qat([API, EDGE])} />)
    await screen.findByTestId('sls-block-region')
    const rows = screen.getAllByTestId('sls-block-row')
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining('1api-qatdemo-qat-logs'), expect.stringContaining('2edge-qatgw-qat-logs')])
    expect(screen.getAllByTestId('sls-block-region')).toHaveLength(1)
    expect(within(rows[1]!).getByTestId('sls-block-region').textContent).toBe('cn-hongkong')
    expect(screen.getByTestId('sls-block').textContent).toContain('2 个 logstore · 来自 2 个 project')
  })

  it('↑ ↓ and 移除 save the whole list through the page-only command; 打开日志 opens the log page at this place', async () => {
    render(<SiteSlsCard site={site} env={qat([API, EDGE])} />)
    await screen.findByTestId('sls-block-region')
    const [first, second] = screen.getAllByTestId('sls-block-row')
    expect((within(first!).getByTestId('sls-block-up') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(second!).getByTestId('sls-block-up'))
    await waitFor(() => expect(calls('site_env_sls_set')).toHaveLength(1))
    expect(calls('site_env_sls_set')[0]).toEqual({ site: 'CP', env: 'QAT', logstores: [EDGE, API] })
    fireEvent.click(within(first!).getByTestId('sls-block-remove'))
    await waitFor(() => expect(calls('site_env_sls_set')).toHaveLength(2))
    expect(calls('site_env_sls_set')[1]).toEqual({ site: 'CP', env: 'QAT', logstores: [EDGE] })
    fireEvent.click(screen.getByTestId('sls-block-open'))
    expect(takeOpenTarget(['sls'])).toEqual({ module: 'sls', site: 'CP', env: 'QAT' })
    expect(calls('site_env_sls_add')).toHaveLength(0)
  })
})

describe('the picker', () => {
  it('is centred, opens on the environment’s own env tab, and ticks logstores across projects; ones already there are greyed', async () => {
    render(<SiteSlsCard site={site} env={qat([API])} />)
    fireEvent.click(await screen.findByTestId('sls-block-add'))
    const box = await screen.findByTestId('site-sls-picker')
    expect(box.getAttribute('role')).toBe('dialog')
    expect(box.parentElement!.className).toContain('place-items-center')
    // QAT here: the QAT tab, its projects only.
    await waitFor(() => expect(within(box).getAllByTestId('site-sls-project').map((row) => row.getAttribute('title'))).toEqual(['demo-qat-logs', 'gw-qat-logs']))
    const checked = within(within(box).getByTestId('site-sls-env')).getAllByRole('radio').find((one) => one.getAttribute('aria-checked') === 'true')
    expect(checked?.textContent).toContain('QAT')
    // The first project is open on the right: the one already here greyed and ticked.
    await waitFor(() => expect(within(box).getAllByTestId('site-sls-store')).toHaveLength(3))
    const store = (name: string): HTMLInputElement => within(within(box).getAllByTestId('site-sls-store').find((row) => row.textContent?.startsWith(name))!).getByRole('checkbox')
    expect(store('api-qat').disabled && store('api-qat').checked).toBe(true)
    expect(within(box).getAllByTestId('site-sls-store')[0]!.textContent).toContain('已在这个环境')
    fireEvent.click(store('worker-qat'))
    fireEvent.click(within(box).getAllByTestId('site-sls-project').find((row) => row.getAttribute('title') === 'gw-qat-logs')!)
    await waitFor(() => expect(within(box).getAllByTestId('site-sls-store')).toHaveLength(1))
    fireEvent.click(store('edge-qat'))
    expect(within(box).getByTestId('site-sls-picked').textContent).toContain('已选 2 个')
    expect(within(box).getAllByTestId('site-sls-chip').map((chip) => chip.title)).toEqual(['demo-qat-logs/worker-qat', 'gw-qat-logs/edge-qat'])
    // The search boxes hold no hint text.
    for (const input of within(box).getAllByRole('searchbox')) expect(input.getAttribute('placeholder')).toBeNull()
    fireEvent.click(within(box).getByTestId('site-sls-add'))
    await waitFor(() => expect(calls('site_env_sls_add')).toHaveLength(1))
    // Each with its project's own region.
    expect(calls('site_env_sls_add')[0]).toEqual({ site: 'CP', env: 'QAT', logstores: [{ project: 'demo-qat-logs', logstore: 'worker-qat', region: 'ap-southeast-1' }, { project: 'gw-qat-logs', logstore: 'edge-qat', region: 'cn-hongkong' }] })
    expect(calls('site_env_sls_set')).toHaveLength(0)
  })

  it('an environment no env tab is named like opens on 全部', async () => {
    render(<SiteSlsCard site={site} env={{ ...qat([]), env: 'SIT' }} />)
    fireEvent.click(await screen.findByTestId('sls-block-add'))
    const box = await screen.findByTestId('site-sls-picker')
    await waitFor(() => expect(within(box).getAllByTestId('site-sls-project')).toHaveLength(PROJECTS.length))
  })
})
