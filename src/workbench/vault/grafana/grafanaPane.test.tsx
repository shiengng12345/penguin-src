import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { keep as keepInCache, resetOpsCache } from '../opsCache'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))

import { en as EN } from '../../lib/i18n/en'
import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { ArgoNodeDrawer } from '../ArgoNodeDrawer'
import { OpenGrafana, type GrafanaIntent } from '../fixHere'
import { OpsModule } from '../OpsModule'
import { OPS_LOCAL_KEY, readLocal } from '../opsLocal'
import type { ArgoTreeNode, CertInfo, GrafanaAlert, GrafanaSource, OpsError } from '../opsApi'
import { GrafanaArgoLinkCard } from './GrafanaArgoLink'
import { GrafanaCa, rootOf } from './GrafanaCa'
import { GrafanaPane } from './GrafanaPane'
import { makeLimiter, planPanel, resolveVariables, severityOf, sortAlerts } from './grafanaPlan'
import { readVariables } from './grafanaVars'
import { openLink, resetOpenTargets } from '../../openLink'

const URL = 'https://grafana.example.invalid'
const argsOf = (cmd: string) => tauri.calls.filter((c) => c.cmd === cmd).map((c) => c.args.args as Record<string, unknown>)
const plainOf = (cmd: string) => tauri.calls.filter((c) => c.cmd === cmd).map((c) => c.args)
const opsError = (code: string): OpsError => ({ code, message_zh: code, message_en: code, retryable: false })

const SOURCES: GrafanaSource[] = [
  { uid: 'p1', name: 'prom-sg', type: 'prometheus', isDefault: true },
  { uid: 'p2', name: 'prom-us', type: 'prometheus', isDefault: false },
  { uid: 'influx1', name: 'influx', type: 'influxdb', isDefault: false },
]
const DASHBOARD = {
  uid: 'db1', title: 'MongoDB',
  templating: { list: [
    // Saved by the source's name (older dashboards): its value is the uid.
    { name: 'datasource', type: 'datasource', query: 'prometheus', regex: '/^prom-sg/', current: { value: 'prom-sg' } },
    { name: 'env', type: 'query', label: 'Env', datasource: { uid: '${datasource}' }, query: 'label_values(info, Env)', current: { value: 'PROD' } },
    { name: 'cluster', type: 'query', label: 'Which database', datasource: { uid: '${datasource}' }, query: 'label_values(info{Env="$env"}, instance)', current: { value: 'db-1' } },
  ] },
  panels: [
    { id: 1, type: 'timeseries', title: 'CPU', datasource: { uid: '${datasource}' }, fieldConfig: { defaults: { unit: 'percent' } }, targets: [{ refId: 'A', expr: 'cpu{instance="$cluster"}' }, { refId: 'B', expr: 'hidden', hide: true }], gridPos: { x: 0, y: 0 } },
    { id: 2, type: 'timeseries', title: 'IOPS', datasource: { uid: '${datasource}' }, targets: [{ refId: 'A', expr: 'iops{instance="$cluster"}' }], gridPos: { x: 12, y: 0 } },
    { id: 3, type: 'heatmap', title: 'Heat', gridPos: { x: 0, y: 8 } },
    { id: 4, type: 'timeseries', title: 'Influx', datasource: { uid: 'influx1' }, targets: [{ refId: 'A', query: 'select 1' }], gridPos: { x: 12, y: 8 } },
  ],
}
const frame = (values: number[]) => ({ schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'v', type: 'number', labels: { role: 'primary' } }] }, data: { values: [values.map((_, i) => 1_700_000_000_000 + i * 60_000), values] } })
const flat = (base: number) => Array.from({ length: 30 }, (_, i) => base + (i % 2))
const spiky = () => { const v = flat(25); v[20] = 48; return v }

const alert = (fingerprint: string, startsAt: number, patch: Partial<GrafanaAlert> = {}): GrafanaAlert => ({
  fingerprint, name: `Rule ${fingerprint}`, alertname: fingerprint, folder: 'DB', severity: 'critical', summary: `summary ${fingerprint}`, description: null, error: null,
  startsAt: new Date(startsAt).toISOString(), updatedAt: new Date().toISOString(), silenced: false, dashboardUid: null, panelId: null, ruleUid: `rule-${fingerprint}`, ...patch,
})
const DAY = 86_400_000

/** Grafana as the page reads it; `alerts` may throw. */
function answerGrafana(alerts: () => GrafanaAlert[] = () => []) {
  return (cmd: string, args: Record<string, unknown>): unknown => {
    const a = (args.args ?? {}) as Record<string, unknown>
    switch (cmd) {
      case 'grafana_alerts': return alerts()
      case 'grafana_search': return [{ uid: 'db1', title: 'MongoDB', folderTitle: 'DB', tags: [], url: '/d/db1/mongodb' }, { uid: 'db2', title: 'Gateway', folderTitle: 'Edge', tags: [], url: '/d/db2/gateway' }]
      case 'grafana_datasources': return SOURCES
      case 'grafana_dashboard': return { dashboard: DASHBOARD, folderTitle: 'DB', folderUid: 'f1' }
      case 'grafana_label_values': return a.label === 'Env' ? ['UAT', 'PROD'] : ['db-1', 'db-2']
      case 'grafana_query': {
        const expr = String((a.queries as Array<Record<string, unknown>>)[0]!.expr)
        return { results: { A: { status: 200, frames: [frame(expr.startsWith('cpu') ? spiky() : flat(20))] } } }
      }
      default: return undefined
    }
  }
}

beforeEach(() => {
  resetOpsCache()
  tauri.calls = []
  tauri.answer = () => undefined
  deletePersistedValue(OPS_LOCAL_KEY)
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})

describe('severity, new and old alerts', () => {
  it('maps the severity words rules use onto four', () => {
    expect(['Disaster', 'critical', 'P1', 'High', 'warning', 'Average', 'P3', 'info', 'Information', 'whatever', null].map(severityOf))
      .toEqual(['critical', 'critical', 'critical', 'critical', 'warning', 'warning', 'warning', 'info', 'info', 'other', 'other'])
  })

  it('old: silenced, or over a day old and already firing at the first look; everything else firing is new', () => {
    const now = Date.now()
    const list = [alert('old', now - 72 * DAY), alert('late', now - 3 * DAY), alert('hush', now - 60_000, { silenced: true }), alert('warn', now - 120_000, { severity: 'warning' }), alert('crit', now - 60_000)]
    // `late` began days ago but was not firing at the first look: it is new to the owner.
    const { fresh, old } = sortAlerts(list, new Set(['old', 'hush', 'warn']), now)
    expect(fresh.map((a) => a.fingerprint)).toEqual(['crit', 'late', 'warn'])
    expect(old.map((a) => a.fingerprint)).toEqual(['old', 'hush'])
  })

  it('folds old ones into one muted line when nothing is new', async () => {
    tauri.answer = answerGrafana(() => [alert('old', Date.now() - 72 * DAY - 3_600_000), alert('hush', Date.now() - 60_000, { silenced: true })])
    render(<GrafanaPane grafanaUrl={URL} />)
    const line = await screen.findByTestId('grafana-alerts-calm')
    expect(line.textContent).toContain('No new problems right now')
    expect(line.textContent).toContain('2 old problems are still open, the oldest for 72 days')
    fireEvent.click(within(line).getByTestId('grafana-alerts-see'))
    const listed = screen.getByTestId('grafana-alert-list')
    expect(within(listed).getAllByTestId('grafana-alert-row')).toHaveLength(2)
    expect(within(listed).getByTestId('grafana-alert-silenced').textContent).toBe('Silenced')
    expect(screen.queryByTestId('grafana-alert-cards')).toBeNull()
  })

  it('a new problem gets a red line and a card (with the hint beside it); a card opens its dashboard', async () => {
    tauri.answer = answerGrafana(() => [alert('old', Date.now() - 72 * DAY), alert('new', Date.now() - 3 * 60_000, { severity: 'Disaster', dashboardUid: 'db1' })])
    render(<GrafanaPane grafanaUrl={URL} />)
    const line = await screen.findByTestId('grafana-alerts-new')
    expect(line.textContent).toContain('1 new problems')
    expect(line.textContent).toContain('Also 1 long-running old problems')
    const cards = screen.getAllByTestId('grafana-alert-card')
    expect(cards).toHaveLength(1)
    expect(cards[0]!.textContent).toContain('Critical · started 3 min')
    expect(screen.getByTestId('grafana-alert-cards').textContent).toContain('Click a card to open its chart')
    fireEvent.click(cards[0]!)
    await waitFor(() => expect(argsOf('grafana_dashboard')).toEqual([{ uid: 'db1' }]))
    expect(readLocal().grafana?.[URL]?.dashboard).toBe('db1')
  })

  it('cannot reach Grafana: a grey line, the last success, and the way to fix it; it tries again every 30 seconds', async () => {
    let fail = true
    tauri.answer = answerGrafana(() => { if (fail) throw opsError('UNREACHABLE'); return [] })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      render(<GrafanaPane grafanaUrl={URL} />)
      expect((await screen.findByTestId('grafana-alerts-down')).textContent).toContain('Never connected yet')
      expect(screen.getByTestId('grafana-down-panels')).toBeTruthy()
      fail = false
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      await screen.findByTestId('grafana-alerts-calm')
      fail = true
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect((await screen.findByTestId('grafana-alerts-down')).textContent).toMatch(/Last success at \d/)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the dashboard, its variables and its panels', () => {
  it('resolves the variable chain, asking Grafana with the source and the match interpolated', async () => {
    const vars = readVariables(DASHBOARD)
    const asked: unknown[][] = []
    const { values, readOnly } = await resolveVariables(vars, {}, SOURCES, { from: 0, to: 3_600_000 }, async (...args) => { asked.push(args); return args[1] === 'Env' ? ['UAT', 'PROD'] : ['db-1'] })
    expect(asked).toEqual([['p1', 'Env', ['info'], 0, 3600], ['p1', 'instance', ['info{Env="PROD"}'], 0, 3600]])
    expect(values.datasource!.values).toEqual(['p1'])
    expect(values.cluster!.values).toEqual(['db-1'])
    expect(readOnly).toEqual([])
    // A failing query keeps its saved value, read only; a value an Argo CD app brings is kept though not listed.
    const failed = await resolveVariables(vars, { cluster: ['db-9'] }, SOURCES, { from: 0, to: 1 }, async (_ds, label) => { if (label === 'Env') throw new Error('x'); return ['db-1'] }, new Set(['cluster']))
    expect(failed.readOnly).toEqual(['env'])
    expect(failed.values.cluster!.values).toEqual(['db-9'])
  })

  it('plans each panel: interpolated source and query, hidden targets left out, unsupported kinds and sources not sent', () => {
    const values = { datasource: { values: ['p1'], options: [], allValue: null }, cluster: { values: ['db-1', 'db-2'], options: [], allValue: null } }
    const span = { from: 0, to: 600_000 }
    expect(planPanel(DASHBOARD.panels[0]!, values, SOURCES, span)).toEqual({ kind: 'query', queries: [{ refId: 'A', expr: 'cpu{instance="(db-1|db-2)"}', datasource: { uid: 'p1', type: 'prometheus' }, intervalMs: 1000, maxDataPoints: 600 }] })
    expect(planPanel(DASHBOARD.panels[2]!, values, SOURCES, span)).toEqual({ kind: 'unsupported' })
    expect(planPanel(DASHBOARD.panels[3]!, values, SOURCES, span)).toEqual({ kind: 'source', name: 'influxdb' })
    // A Mixed panel's targets keep their own source; none at all is the default one.
    const mixed = { type: 'timeseries', datasource: { uid: '-- Mixed --' }, targets: [{ refId: 'A', datasource: { uid: 'p2' }, expr: 'a' }, { refId: 'B', expr: 'b' }] }
    const plan = planPanel(mixed, values, SOURCES, span)
    expect(plan.kind === 'query' && plan.queries.map((q) => q.datasource)).toEqual([{ uid: 'p2', type: 'prometheus' }, { uid: 'p1', type: 'prometheus' }])
  })

  it('runs at most N tasks at once and drops one cancelled while it waits', async () => {
    const run = makeLimiter(2)
    const started: number[] = []
    const gates: Array<() => void> = []
    const task = (n: number) => () => { started.push(n); return new Promise<void>((resolve) => gates.push(resolve)) }
    run(task(1)); run(task(2)); const cancel = run(task(3)); run(task(4))
    expect(started).toEqual([1, 2])
    cancel()
    gates[0]!()
    await waitFor(() => expect(started).toEqual([1, 2, 4]))
  })

  it('opens the remembered dashboard, queries each drawable panel and says what the page shows', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ grafana: { [URL]: { dashboard: 'db1' } } }))
    tauri.answer = answerGrafana()
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(argsOf('grafana_query')).toHaveLength(2))
    expect(argsOf('grafana_label_values').map((a) => [a.datasource_uid, a.label, a.match])).toEqual([['p1', 'Env', ['info']], ['p1', 'instance', ['info{Env="PROD"}']]])
    const sent = argsOf('grafana_query').map((a) => (a.queries as Array<Record<string, unknown>>)[0]!)
    expect(sent.map((q) => [q.expr, q.datasource])).toEqual([['cpu{instance="db-1"}', { uid: 'p1', type: 'prometheus' }], ['iops{instance="db-1"}', { uid: 'p1', type: 'prometheus' }]])
    expect(argsOf('grafana_query').every((a) => (a.queries as unknown[]).length === 1 && /^\d+$/.test(String(a.from)))).toBe(true)
    // Every card the same: the drawn ones say what they read, the others why not, with the way to the browser.
    await waitFor(() => expect(screen.getByTestId('grafana-panel-0').dataset.kind).toBe('spike'))
    expect(screen.getByTestId('grafana-panel-0-what').textContent).toContain('How busy the machine is')
    expect(screen.getByTestId('grafana-panel-0-sentence').textContent).toMatch(/48%/)
    expect(screen.getByTestId('grafana-panel-0-chart').querySelector('[role=img]')!.getAttribute('aria-label')).toContain('CPU')
    expect(screen.getByTestId('grafana-panel-1').dataset.kind).toBe('steady')
    expect(screen.getByTestId('grafana-panel-2').dataset.kind).toBe('unsupported')
    expect(screen.getByTestId('grafana-panel-2-sentence').textContent).toBe('Penguin cannot draw this kind of chart yet')
    expect(screen.getByTestId('grafana-panel-3').dataset.kind).toBe('error')
    expect(screen.getByTestId('grafana-panel-3-sentence').textContent).toContain('influxdb')
    expect(screen.getByTestId('grafana-panel-3-open')).toBeTruthy()
    const verdict = screen.getByTestId('grafana-verdict')
    expect(verdict.dataset.tone).toBe('warn')
    // The coverage check settles after the panels; under load the verdict reads "unsure" until it does.
    await waitFor(() => expect(screen.getByTestId('grafana-verdict-big').textContent).toBe('1 charts need a look'))
    expect(screen.getByTestId('grafana-verdict-counts').textContent).toBe('3 charts: 1 steady, 1 to watch, 1 without data')
    // The variable chips carry the variables' labels.
    expect(screen.getByTestId('grafana-var-cluster').textContent).toContain('Which database')
    expect(screen.queryByTestId('grafana-var-datasource')).toBeTruthy()
  })

  // CP UAT 2026-11-29 r6 / r11: Ready=1 was "over its limit", Ready=0 "steady". A state panel says its state.
  it('a Ready panel says ready or not ready through its value mappings, never over a limit', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ grafana: { [URL]: { dashboard: 'db1' } } }))
    const ready = { id: 43, type: 'stat', title: 'Status', datasource: { uid: '${datasource}' }, gridPos: { x: 0, y: 0 }, targets: [{ refId: 'A', expr: 'ready{instance="$cluster"}', instant: true }],
      fieldConfig: { defaults: { mappings: [{ type: 'value', options: { 0: { text: 'Not Ready', color: 'red' }, 1: { text: 'Ready', color: 'green' } } }], thresholds: { mode: 'absolute', steps: [{ color: 'red', value: null }, { color: 'green', value: 1 }] } } } }
    const mem = { id: 105, type: 'timeseries', title: 'Mem Usage (GB)', datasource: { uid: '${datasource}' }, gridPos: { x: 12, y: 0 }, targets: [{ refId: 'A', expr: 'mem{instance="$cluster"}' }],
      fieldConfig: { defaults: { unit: 'bytes', thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'red', value: 0.8 }] } } } }
    const base = answerGrafana()
    let value = 0
    tauri.answer = (cmd, args) => {
      if (cmd === 'grafana_dashboard') return { dashboard: { ...DASHBOARD, panels: [ready, mem] }, folderTitle: 'DB', folderUid: 'f1' }
      if (cmd === 'grafana_query') {
        const expr = String(((args.args as Record<string, unknown>).queries as Array<Record<string, unknown>>)[0]!.expr)
        return { results: { A: { status: 200, frames: [frame(expr.startsWith('ready') ? [value] : flat(481_000_000))] } } }
      }
      return base(cmd, args)
    }
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(screen.getByTestId('grafana-panel-0').dataset.kind).toBe('state_bad'))
    expect(screen.getByTestId('grafana-panel-0-sentence').textContent).toMatch(/^At the end of the range: not ready \(Not Ready, value 0/)
    expect(screen.getByTestId('grafana-panel-1').dataset.kind).toBe('steady')
    expect(screen.getByTestId('grafana-panel-1-what').textContent).not.toContain('0.8')
    await waitFor(() => expect(screen.getByTestId('grafana-verdict').dataset.tone).toBe('bad'))
    cleanup()
    value = 1
    resetOpsCache()
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(screen.getByTestId('grafana-panel-0').dataset.kind).toBe('state_ok'))
    expect(screen.getByTestId('grafana-panel-0-sentence').textContent).toMatch(/^At the end of the range: ready \(Ready, value 1/)
    await waitFor(() => expect(screen.getByTestId('grafana-verdict').dataset.tone).toBe('ok'))
  })

  it('a changed variable runs the chain and the panels again and is remembered for next time', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ grafana: { [URL]: { dashboard: 'db1' } } }))
    tauri.answer = answerGrafana()
    const first = render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(argsOf('grafana_query')).toHaveLength(2))
    fireEvent.click(screen.getByTestId('grafana-var-env'))
    fireEvent.click(within(screen.getByTestId('grafana-var-env-panel')).getByText('UAT'))
    await waitFor(() => expect(argsOf('grafana_label_values').at(-1)!.match).toEqual(['info{Env="UAT"}']))
    expect(readLocal().grafana?.[URL]?.vars?.db1).toEqual({ env: ['UAT'] })
    first.unmount()
    tauri.calls = []
    render(<GrafanaPane grafanaUrl={URL} />)
    await waitFor(() => expect(argsOf('grafana_dashboard')).toEqual([{ uid: 'db1' }]))
    await waitFor(() => expect(argsOf('grafana_label_values').at(-1)!.match).toEqual(['info{Env="UAT"}']))
  })

  it('with nothing remembered, asks for a dashboard; the one picked opens next time', async () => {
    tauri.answer = answerGrafana()
    const first = render(<GrafanaPane grafanaUrl={URL} />)
    const empty = await screen.findByTestId('grafana-empty')
    // Right there, no button to press first: the title says none is chosen, the steps say how, the list is in the page.
    expect(screen.getByTestId('grafana-dashboard-title').textContent).toContain(EN['ops.grafana.pick.no_board'])
    expect(within(within(empty).getByTestId('empty-steps')).getAllByRole('listitem').map((li) => li.querySelector('b')!.textContent)).toEqual([EN['ops.grafana.empty.step_find'], EN['ops.grafana.empty.step_open']])
    const find = within(empty).getByTestId('grafana-empty-find')
    fireEvent.change(find, { target: { value: 'mongo' } })
    const options = within(screen.getByTestId('grafana-empty-panel')).getAllByTestId('grafana-dashboard-option')
    expect(options.map((o) => o.textContent)).toEqual(['MongoDB'])
    fireEvent.keyDown(find, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(options[0])
    fireEvent.click(options[0]!)
    await waitFor(() => expect(argsOf('grafana_dashboard')).toEqual([{ uid: 'db1' }]))
    expect(readLocal().grafana?.[URL]).toMatchObject({ dashboard: 'db1', recent: ['db1'] })
    first.unmount()
    render(<GrafanaPane grafanaUrl={URL} />)
    expect(await screen.findByTestId('grafana-panels')).toBeTruthy()
  })
})

describe('Grafana in the Vault module', () => {
  const NONE = { set: false, username: null, kind: null, secret: null }
  it('a fourth tab; set up right here like Jenkins: an address and a token, no user name', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'grafana' }))
    let url: string | null = null
    tauri.answer = (cmd, args) => {
      if (cmd === 'sites_list') return []
      if (cmd === 'grafana_url_get') return url
      if (cmd === 'grafana_url_set') { url = args.url as string; return url }
      if (cmd === 'ops_credential_status') return NONE
      if (cmd === 'ops_credential_set') return { set: true, username: null, kind: 'token', secret: args.secret }
      if (cmd === 'grafana_ca_get') return null
      return undefined
    }
    render(<OpsModule active />)
    expect((await screen.findByTestId('ops-system-grafana')).getAttribute('aria-selected')).toBe('true')
    const form = await screen.findByTestId('ops-connect-panel-form')
    expect(within(form).queryByText('User name')).toBeNull()
    const [address, token] = within(form).getAllByRole('textbox')
    fireEvent.change(address!, { target: { value: URL } })
    fireEvent.change(token!, { target: { value: 'glsa_fixture' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(plainOf('ops_credential_set')).toHaveLength(1))
    expect(plainOf('grafana_url_set')).toEqual([{ url: URL }])
    expect(plainOf('ops_credential_set')[0]).toMatchObject({ system: 'grafana', site: null, env: null, username: null, secret: 'glsa_fixture', kind: 'token', expectedAddress: URL })
    expect(screen.getByTestId('grafana-ca')).toBeTruthy()
  })

  it('a certificate Penguin does not trust leads straight to the company certificate', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'grafana' }))
    tauri.answer = (cmd, args) => {
      if (cmd === 'sites_list') return []
      if (cmd === 'grafana_url_get') return URL
      if (cmd === 'ops_credential_status') return { set: true, username: null, kind: 'token', secret: 'glsa_fixture' }
      if (cmd === 'grafana_alerts') throw opsError('CERTIFICATE_UNTRUSTED')
      if (cmd === 'grafana_ca_get') return null
      return answerGrafana()(cmd, args)
    }
    render(<OpsModule active />)
    fireEvent.click(await screen.findByTestId('grafana-alerts-fix'))
    expect((await screen.findByTestId('ops-connect')).dataset.reason).toBe('certificate')
    expect(screen.getByTestId('grafana-ca-untrusted')).toBeTruthy()
  })
})

const cert = (name: string, selfSigned: boolean): CertInfo => ({ subject: `CN=${name}`, issuer: selfSigned ? `CN=${name}` : 'CN=Example Root CA', sha256: `${name}-sha`.padEnd(64, '0'), selfSigned, pem: `-----BEGIN CERTIFICATE-----\n${name}\n-----END CERTIFICATE-----` })

describe('the company certificate', () => {
  it('reads the chain, offers the root, and trusts the one confirmed; removing asks first', async () => {
    const chain = [cert('grafana.example.invalid', false), cert('Example Issuing CA', false), cert('Example Root CA', true)]
    let saved: CertInfo[] | null = null
    tauri.answer = (cmd, args) => {
      if (cmd === 'grafana_ca_get') return saved
      if (cmd === 'grafana_ca_read') return chain
      if (cmd === 'grafana_ca_set') { saved = args.pem ? chain.filter((c) => c.pem === args.pem) : null; return saved }
      return undefined
    }
    render(<GrafanaCa url={URL} />)
    fireEvent.click(await screen.findByTestId('grafana-ca-read'))
    const options = await screen.findAllByTestId('grafana-ca-option')
    expect(options.map((o) => o.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true'])
    expect(plainOf('grafana_ca_read')).toEqual([{ url: URL }])
    fireEvent.click(screen.getByTestId('grafana-ca-trust'))
    await screen.findByTestId('grafana-ca-trusted')
    expect(plainOf('grafana_ca_set')).toEqual([{ pem: chain[2]!.pem }])
    expect(screen.getByTestId('grafana-ca-trusted').textContent).toContain('CN=Example Root CA')
    fireEvent.click(screen.getByTestId('grafana-ca-remove'))
    fireEvent.click(screen.getByTestId('grafana-ca-remove-confirm'))
    await waitFor(() => expect(plainOf('grafana_ca_set').at(-1)).toEqual({ pem: null }))
  })

  it('without a root it offers the last one; a pasted PEM is trusted as pasted', async () => {
    expect(rootOf([cert('a', false), cert('b', false)])).toBe(1)
    tauri.answer = (cmd, args) => (cmd === 'grafana_ca_get' ? null : cmd === 'grafana_ca_set' ? [cert('Pasted', true)] : args && undefined)
    render(<GrafanaCa url={null} />)
    expect((await screen.findByTestId('grafana-ca-read')).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByTestId('grafana-ca-import-open'))
    fireEvent.change(screen.getByTestId('grafana-ca-pem'), { target: { value: '  -----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n' } })
    fireEvent.click(screen.getByTestId('grafana-ca-save'))
    await screen.findByTestId('grafana-ca-trusted')
    expect(plainOf('grafana_ca_set')).toEqual([{ pem: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----' }])
  })
})

describe('logs → Grafana', () => {
  it('the mapping card offers the picked dashboard\'s variables, nothing preset', async () => {
    tauri.answer = (cmd, args) => {
      if (cmd === 'grafana_argo_link_get') return null
      if (cmd === 'grafana_argo_link_set') return args.link
      return answerGrafana()(cmd, args)
    }
    render(<GrafanaArgoLinkCard ready />)
    expect((await screen.findByTestId('grafana-link-none'))).toBeTruthy()
    fireEvent.click(screen.getByTestId('grafana-link-edit'))
    await waitFor(() => expect(screen.getByTestId('grafana-link-dashboard').querySelectorAll('option')).toHaveLength(3))
    expect((screen.getByTestId('grafana-link-dashboard') as HTMLSelectElement).value).toBe('')
    fireEvent.change(screen.getByTestId('grafana-link-dashboard'), { target: { value: 'db1' } })
    await waitFor(() => expect([...screen.getByTestId('grafana-link-namespaceVar').querySelectorAll('option')].map((o) => o.getAttribute('value'))).toEqual(['', 'env', 'cluster']))
    fireEvent.change(screen.getByTestId('grafana-link-namespaceVar'), { target: { value: 'env' } })
    fireEvent.change(screen.getByTestId('grafana-link-nameVar'), { target: { value: 'cluster' } })
    fireEvent.click(screen.getByTestId('grafana-link-save'))
    await waitFor(() => expect(plainOf('grafana_argo_link_set')).toEqual([{ link: { dashboardUid: 'db1', namespaceVar: 'env', nameVar: 'cluster' } }]))
  })

  const node = (uid: string, kind: string, patch: Partial<ArgoTreeNode> = {}): ArgoTreeNode => ({
    uid, group: 'apps', kind, namespace: 'payments', name: `${kind.toLowerCase()}-${uid}`, health: 'Healthy', message: '', reason: null, parents: [], createdAt: null,
    revision: null, version: 'v1', images: [], nodeName: null, containers: null, ...patch,
  })
  const drawer = (open: (intent: GrafanaIntent) => void) => {
    const workload = node('w', 'Deployment', { name: 'payment-service', createdAt: '2026-01-01T00:00:00Z' })
    const pod = node('p', 'Pod', { group: '', createdAt: new Date(Date.now() - 30 * 60_000).toISOString() })
    return render(
      <OpenGrafana.Provider value={open}>
        <ArgoNodeDrawer place={{ site: 'CP', env: 'QAT' }} app="payment" node={workload} owner={null} workload={workload} pods={[pod]} trouble={false} onAct={() => undefined} onClose={() => undefined} />
      </OpenGrafana.Provider>,
    )
  }

  it('Argo CD has no Grafana button, even with a mapping: its Argo CD is not the production Grafana watches', async () => {
    tauri.answer = (cmd) => (cmd === 'grafana_argo_link_get' ? { dashboardUid: 'db1', namespaceVar: 'env', nameVar: 'cluster' } : cmd === 'grafana_url_get' ? URL : cmd === 'argocd_events' ? [] : undefined)
    drawer(vi.fn())
    await waitFor(() => expect(plainOf('argocd_events')).toHaveLength(1))
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByTestId('argo-node-grafana')).toBeNull()
    expect(plainOf('grafana_argo_link_get')).toEqual([])
  })
})

describe('opened from a penguin://open/grafana link', () => {
  it('switches to Grafana on the dashboard, its variables and window, and rings the panel named; nothing is changed', async () => {
    resetOpenTargets()
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'vault' }))
    const answer = answerGrafana()
    tauri.answer = (cmd, args) => {
      if (cmd === 'sites_list') return []
      if (cmd === 'grafana_url_get') return URL
      if (cmd === 'ops_credential_status') return { set: true, username: null, kind: 'token', secret: 'glsa_fixture', securityToken: null }
      return answer(cmd, args)
    }
    render(<OpsModule active />)
    const before = Date.now()
    expect(openLink('penguin://open/grafana?uid=db1&var=cluster%3Ddb-2&from=now-6h&panel=2', 'ai')).toBe(true)
    await waitFor(() => expect(screen.getByTestId('ops-system-grafana').getAttribute('aria-selected')).toBe('true'))
    const ringed = await screen.findByTestId('grafana-panel-1')
    await waitFor(() => expect(ringed.getAttribute('data-focused')).toBe('true'))
    expect(screen.getByTestId('grafana-panel-0').getAttribute('data-focused')).toBeNull()
    await waitFor(() => expect(argsOf('grafana_query').length).toBeGreaterThan(0))
    const query = argsOf('grafana_query').at(-1)!
    expect(Number(query.from)).toBeGreaterThanOrEqual(before - 6 * 3_600_000 - 1000)
    expect(Number(query.from)).toBeLessThanOrEqual(Date.now() - 6 * 3_600_000 + 1000)
    expect(argsOf('grafana_query').some((one) => JSON.stringify(one.queries).includes('db-2'))).toBe(true)
    expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalled()
    expect(tauri.calls.map((c) => c.cmd).filter((cmd) => !cmd.startsWith('db_') && /_(set|write|trigger|abort|sync|restart|rollback|delete|destroy|send)(_|$)/.test(cmd))).toEqual([])
  })
})

describe('opened from a pushed alert card (penguin://open/grafana?alert=…)', () => {
  it('opens Grafana at that alert and asks; 告警初诊 starts only on the owner\'s 开始初诊, read-only; nothing else', async () => {
    resetOpenTargets()
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'vault', place: { site: 'CP', env: 'UAT' } }))
    const answer = answerGrafana(() => [alert('fpA', Date.now() - 600_000), alert('fpB', Date.now() - 300_000)])
    tauri.answer = (cmd, args) => {
      if (cmd === 'sites_list') return []
      if (cmd === 'grafana_url_get') return URL
      if (cmd === 'ops_credential_status') return { set: true, username: null, kind: 'token', secret: 'glsa_fixture', securityToken: null }
      if (cmd === 'agent_task_runs') return []
      if (cmd === 'agent_task_start') return { id: 'run1', status: 'running', site: 'CP', env: 'UAT', agent: 'claude', usage: { ms: 0, toolCalls: 0 }, maxMinutes: 3, maxToolCalls: 30 }
      return answer(cmd, args)
    }
    render(<OpsModule active />)
    expect(openLink('penguin://open/grafana?alert=fpA')).toBe(true)
    await waitFor(() => expect(screen.getByTestId('ops-system-grafana').getAttribute('aria-selected')).toBe('true'))
    // A click in Lark only asks: the notice names the alert, nothing runs (no quota spent) until the owner starts it.
    const asked = await screen.findByTestId('grafana-triage-asked')
    expect(asked.textContent).toContain('Rule fpA')
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    expect(plainOf('agent_task_start')).toHaveLength(0)
    fireEvent.click(screen.getByTestId('grafana-triage-asked-start'))
    await waitFor(() => expect(plainOf('agent_task_start')).toHaveLength(1))
    const request = plainOf('agent_task_start')[0]!.request as Record<string, unknown>
    expect(request).toMatchObject({ templateId: 'builtin-alert', site: 'CP', env: 'UAT', target: { kind: 'alert', name: 'Rule fpA' } })
    // The link is taken once: the page read again does not start another.
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    expect(plainOf('agent_task_start')).toHaveLength(1)
    expect(tauri.calls.map((c) => c.cmd).filter((cmd) => !cmd.startsWith('db_') && cmd !== 'agent_task_start' && /_(set|write|trigger|abort|sync|restart|rollback|delete|destroy|send|start)(_|$)/.test(cmd))).toEqual([])
  })

  it('waits for the fresh read when the remembered alerts do not have it yet (the card came first)', async () => {
    resetOpenTargets()
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'vault', place: { site: 'CP', env: 'UAT' } }))
    keepInCache(`grafana:alerts:${URL}`, [alert('fpOld', Date.now() - DAY)])
    const answer = answerGrafana(() => [alert('fpOld', Date.now() - DAY), alert('fpNew', Date.now() - 60_000)])
    tauri.answer = (cmd, args) => {
      if (cmd === 'sites_list') return []
      if (cmd === 'grafana_url_get') return URL
      if (cmd === 'ops_credential_status') return { set: true, username: null, kind: 'token', secret: 'glsa_fixture', securityToken: null }
      if (cmd === 'agent_task_runs') return []
      if (cmd === 'agent_task_start') return { id: 'run2', status: 'running', site: 'CP', env: 'UAT', agent: 'claude', usage: { ms: 0, toolCalls: 0 }, maxMinutes: 3, maxToolCalls: 30 }
      return answer(cmd, args)
    }
    render(<OpsModule active />)
    expect(openLink('penguin://open/grafana?alert=fpNew')).toBe(true)
    fireEvent.click(await screen.findByTestId('grafana-triage-asked-start'))
    await waitFor(() => expect(plainOf('agent_task_start')).toHaveLength(1))
    expect((plainOf('agent_task_start')[0]!.request as { target: { name: string } }).target.name).toBe('Rule fpNew')
  })

  it('refuses a link with neither a dashboard nor an alert', () => {
    expect(openLink('penguin://open/grafana?from=now-6h')).toBe(false)
  })
})
