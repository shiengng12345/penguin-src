// Settings › 站点与环境 › an environment's 「Grafana」 card (P4, approved 2026-11-29): empty by default (no preset, no
// hint text), 填写 opens a centred popup of label = value rows, 检查一下 asks each data source (read only), 保存 goes
// through the owner's own command and checks once by itself, the result left on the card. And the Jenkins time zone
// row (owner #5). Made-up names only.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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

import { setLanguage } from '../../lib/i18n'
import { resetSitesForTests, type GrafanaLabel, type Site, type SiteEnv } from '../../sites/sitesApi'
import { JenkinsClock } from '../../vault/JenkinsClock'
import { SiteGrafanaCard } from './SiteGrafanaCard'

const env = (labels: GrafanaLabel[]): SiteEnv => ({ env: 'PROD', vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null, grafanaLabels: labels })
const site = (labels: GrafanaLabel[]): Site => ({ key: 'CP', environments: [env(labels)] })
const CHECK = { place: { site: 'CP', env: 'PROD' }, checkedAt: Date.UTC(2026, 10, 25, 11, 30), datasources: [
  { uid: 'prom-sg', name: 'prom-sg', type: 'prometheus', state: 'covered', reason: null, zh: '', en: '' },
  { uid: 'prom-us', name: 'prom-us', type: 'prometheus', state: 'not_covered', reason: null, zh: '', en: '' },
  { uid: 'sls-orders', name: 'sls-orders', type: 'aliyun-log-service-datasource', state: 'by_logstore', reason: null, zh: '', en: '' },
  { uid: 'logs', name: 'logs', type: 'prometheus', state: 'down', reason: 'connection refused', zh: '', en: '' },
] }

beforeEach(() => {
  setLanguage('zh', { remember: false })
  resetSitesForTests()
  ipc.calls = []
  ipc.handlers = new Map()
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})

const named = (cmd: string): Args[] => ipc.calls.filter(([c]) => c === cmd).map(([, a]) => a)

describe('the 「Grafana」 card of an environment', () => {
  it('is empty until filled, says why to fill it, and the popup opens with empty inputs and no hint text', () => {
    const one = site([])
    render(<SiteGrafanaCard site={one} env={one.environments[0]!} />)
    expect(screen.getByTestId('site-grafana-empty').textContent).toContain('CP · PROD')
    fireEvent.click(screen.getByTestId('site-grafana-edit'))
    const popup = screen.getByTestId('site-grafana-popup')
    expect(popup.getAttribute('role')).toBe('dialog')
    // Centred, not a side drawer: the kit's popup frame.
    expect(popup.parentElement!.className).toContain('place-items-center')
    const inputs = within(popup).getAllByRole('textbox') as HTMLInputElement[]
    expect(inputs).toHaveLength(2)
    for (const input of inputs) {
      expect(input.value).toBe('')
      expect(input.getAttribute('placeholder')).toBeNull()
    }
    expect((screen.getByTestId('site-grafana-save') as HTMLButtonElement).disabled).toBe(true)
  })

  it('saves through the owner command, then checks once by itself and leaves the result on the card', async () => {
    const one = site([])
    ipc.handlers.set('site_env_grafana_set', (a) => [{ ...site(a.labels as GrafanaLabel[]) }])
    ipc.handlers.set('grafana_coverage', () => CHECK)
    const view = render(<SiteGrafanaCard site={one} env={one.environments[0]!} />)
    fireEvent.click(screen.getByTestId('site-grafana-edit'))
    fireEvent.change(screen.getAllByTestId('site-grafana-name')[0]!, { target: { value: 'Env' } })
    // A half-filled row stops 保存.
    expect((screen.getByTestId('site-grafana-save') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getAllByTestId('site-grafana-value')[0]!, { target: { value: 'PROD' } })
    fireEvent.click(screen.getByTestId('site-grafana-add-row'))
    fireEvent.change(screen.getAllByTestId('site-grafana-name')[1]!, { target: { value: 'Project' } })
    fireEvent.change(screen.getAllByTestId('site-grafana-value')[1]!, { target: { value: 'ORDERS' } })
    fireEvent.click(screen.getByTestId('site-grafana-save'))
    await waitFor(() => expect(named('site_env_grafana_set')).toEqual([{ site: 'CP', env: 'PROD', labels: [{ name: 'Env', value: 'PROD' }, { name: 'Project', value: 'ORDERS' }] }]))
    await waitFor(() => expect(named('grafana_coverage')).toEqual([{ args: { site: 'CP', env: 'PROD' } }]))
    // The page's list comes back with them (the sites store), shown as label = value rows with the check under them.
    const saved = site([{ name: 'Env', value: 'PROD' }, { name: 'Project', value: 'ORDERS' }])
    view.rerender(<SiteGrafanaCard site={saved} env={saved.environments[0]!} />)
    expect(screen.getAllByTestId('site-grafana-row').map((r) => r.textContent)).toEqual(['Env=PROD', 'Project=ORDERS'])
    const rows = await screen.findAllByTestId('site-grafana-check-row')
    expect(rows.map((r) => r.dataset.state)).toEqual(['covered', 'not_covered', 'by_logstore', 'down'])
    expect(rows[0]!.textContent).toContain('管')
    expect(rows[3]!.textContent).toContain('connection refused')
  })

  it('检查一下 checks the rows as typed, before saving, without saving', async () => {
    const one = site([{ name: 'Env', value: 'PROD' }])
    ipc.handlers.set('grafana_coverage', () => CHECK)
    render(<SiteGrafanaCard site={one} env={one.environments[0]!} />)
    fireEvent.click(screen.getByTestId('site-grafana-edit'))
    fireEvent.change(screen.getAllByTestId('site-grafana-value')[0]!, { target: { value: 'LIVE' } })
    fireEvent.click(screen.getByTestId('site-grafana-check-now'))
    await waitFor(() => expect(named('grafana_coverage')).toEqual([{ args: { site: 'CP', env: 'PROD', labels: [{ name: 'Env', value: 'LIVE' }] } }]))
    expect(await within(screen.getByTestId('site-grafana-popup')).findAllByTestId('site-grafana-check-row')).toHaveLength(4)
    expect(named('site_env_grafana_set')).toHaveLength(0)
  })
})

describe('the Jenkins time zone row', () => {
  it('shows UTC+8 by default and saves another', async () => {
    ipc.handlers.set('jenkins_tag_offset_get', () => 480)
    ipc.handlers.set('jenkins_tag_offset_set', (a) => a.minutes)
    render(<JenkinsClock />)
    expect((await screen.findByTestId('jenkins-clock-value')).textContent).toBe('UTC+8:00')
    fireEvent.click(screen.getByTestId('jenkins-clock-edit'))
    fireEvent.change(screen.getByTestId('jenkins-clock-pick'), { target: { value: '330' } })
    await waitFor(() => expect(screen.getByTestId('jenkins-clock-value').textContent).toBe('UTC+5:30'))
    expect(named('jenkins_tag_offset_set')).toEqual([{ minutes: 330 }])
  })
})
