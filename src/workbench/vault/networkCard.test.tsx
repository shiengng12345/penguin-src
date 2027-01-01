import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetOpsCache } from './opsCache'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}))
// Penguin's app storage and store read their values, saved requests and history at start: none here.
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? (cmd === 'ops_capabilities' ? PLACES.direct : storageAtStart(cmd)) }),
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => { tauri.listeners.set(name, handler); return () => tauri.listeners.delete(name) }),
}))

// What Rust answers for a place reached directly (every operation direct), unless a test says otherwise.
import { PLACES } from '@/test/capability-fixtures'
import { deletePersistedValue } from '@/lib/app-persistence'
import type { NetCheck, NetworkStatus } from '../ai/aiApi'
import { setLanguage } from '../lib/i18n'
import { openTarget, resetOpenTargets } from '../openLink'
import { listSites, type Site } from '../sites/sitesApi'
import { OpsModule } from './OpsModule'
import { OPS_LOCAL_KEY, writeLocal } from './opsLocal'

const env = (name: string, vault: string | null, argo: string | null) => ({ env: name, vaultUrl: vault, argoUrl: argo, pulsars: [], vaultStatus: null, argoStatus: null })
const SITES: Site[] = [{ key: 'CP', environments: [env('QAT', 'http://cp-vault-qat.example.invalid', null), env('UAT', 'http://cp-vault-uat.example.invalid', null)] }]
const HELD = { set: true, username: null, kind: 'token', secret: 'kept-token' }

const check = (patch: Partial<NetCheck>): NetCheck => ({
  module: 'vault', site: 'CP', env: 'UAT', extra: null, target: 'cp-vault-uat.example.invalid:80', state: 'up', ok: true, latencyMs: 100,
  reason: null, fails: 0, downSince: null, checkedAt: 1, openedAnyway: false, ...patch,
})
const down = (patch: Partial<NetCheck>): NetCheck => check({ state: 'down', ok: false, latencyMs: null, reason: { kind: 'timeout', seconds: 2.5 }, fails: 3, downSince: 100, ...patch })
const net = (checks: NetCheck[]): NetworkStatus => ({ lastRoundAt: 1, roundEverySeconds: 5, failsToDown: 3, up: checks.filter((one) => one.state === 'up').length, total: checks.length, checks, timeline: [] })
const vaultUat = check({})
const vaultQat = (patch: Partial<NetCheck> = {}): NetCheck => down({ env: 'QAT', target: 'cp-vault-qat.example.invalid:80', ...patch })
const jenkins = (patch: Partial<NetCheck> = {}): NetCheck => down({ module: 'jenkins', site: null, env: null, target: 'jenkins.example.invalid:80', ...patch })

let status: NetworkStatus
const heard = (next: NetworkStatus): void => { status = next; act(() => tauri.listeners.get('network-check')!({ payload: next })) }

beforeEach(async () => {
  resetOpsCache()
  resetOpenTargets()
  deletePersistedValue(OPS_LOCAL_KEY)
  tauri.calls = []
  tauri.listeners.clear()
  setLanguage('zh')
  status = net([vaultUat, vaultQat(), jenkins()])
  tauri.answer = (cmd) => {
    if (cmd === 'sites_list') return SITES
    if (cmd === 'jenkins_url_get') return 'http://jenkins.example.invalid'
    if (cmd === 'ops_credential_status') return HELD
    if (cmd === 'sase_gate_status') return status
    if (cmd === 'sase_gate_recheck') return status
    if (cmd === 'vault_mounts' || cmd === 'vault_list' || cmd === 'jenkins_list_jobs') return []
    return undefined
  }
  await listSites() // the shared list may hold an earlier test's answer
})
afterEach(() => { cleanup(); setLanguage('en') })

describe('a module whose own address cannot be reached', () => {
  it('Jenkins down: the card instead of its page, with the reason and its buttons; it goes once Jenkins answers', async () => {
    writeLocal((local) => ({ ...local, system: 'jenkins' }))
    render(<OpsModule active />)
    const card = await screen.findByTestId('network-down-card')
    expect(card.textContent).toContain('Jenkins 现在连不上')
    expect(card.textContent).toContain('等了 2.5 秒没有回应。网络恢复后这里会自动打开，其他功能不受影响。')
    expect(screen.getByTestId('network-card-retry').textContent).toBe('再试一次')
    expect(screen.getByTestId('network-card-copy').textContent).toBe('复制诊断')
    expect(screen.getByTestId('network-card-open-anyway').textContent).toBe('仍然打开（检查可能有误）')
    expect(screen.queryByTestId('jenkins-list')).toBeNull()
    // Centred and flat: an error is not an empty page, so no penguin, no card, no shadow (RULES.md).
    expect(card.querySelector('img, image')).toBeNull()
    expect(card.outerHTML).not.toMatch(/shadow-|pg-ly-canvas|rounded-card/)
    expect(within(card).getByRole('heading').textContent).toBe('Jenkins 现在连不上')
    // The tabs' lights: Jenkins red, the logs not checked (grey), Vault at the place it opens on (CP · QAT, the first) red.
    expect(screen.getByTestId('ops-system-jenkins-net').dataset.state).toBe('down')
    expect(screen.getByTestId('ops-system-sls-net').dataset.state).toBe('not_checked')
    expect(screen.getByTestId('ops-system-vault-net').dataset.state).toBe('down')
    expect(screen.queryByTestId('ops-system-agents-net')).toBeNull()
    fireEvent.click(screen.getByTestId('network-card-retry'))
    await waitFor(() => expect(tauri.calls.some((c) => c.cmd === 'sase_gate_recheck')).toBe(true))
    heard(net([vaultUat, vaultQat(), jenkins({ state: 'up', ok: true, reason: null, fails: 0, downSince: null })]))
    await waitFor(() => expect(screen.queryByTestId('network-down-card')).toBeNull())
    expect(await screen.findByTestId('jenkins-list')).toBeInTheDocument()
    expect(screen.getByTestId('ops-system-jenkins-net').dataset.state).toBe('up')
  })

  it('Vault: only the place that is down shows the card; 仍然打开 lets this outage through, a new one brings it back', async () => {
    writeLocal((local) => ({ ...local, system: 'vault', place: { site: 'CP', env: 'UAT' } }))
    render(<OpsModule active />)
    expect(await screen.findByTestId('vault-list')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('ops-system-vault-net').dataset.state).toBe('up'))
    expect(screen.queryByTestId('network-down-card')).toBeNull()
    act(() => openTarget({ module: 'vault', site: 'CP', env: 'QAT' }))
    const card = await screen.findByTestId('network-down-card')
    expect(card.textContent).toContain('Vault（CP · QAT）现在连不上')
    expect(screen.getByTestId('ops-system-vault-net').dataset.state).toBe('down')
    // The sites list says it on that place's row, in the error colour; the place that answers says nothing.
    const row = (env: string): HTMLElement => screen.getAllByTestId('sites-env').find((one) => one.dataset.site === 'CP' && one.dataset.env === env)!
    expect(within(row('QAT')).getByTestId('sites-env-state').dataset.kind).toBe('bad')
    expect(within(row('UAT')).queryByTestId('sites-env-state')).toBeNull()
    fireEvent.click(screen.getByTestId('network-card-open-anyway'))
    await waitFor(() => expect(screen.queryByTestId('network-down-card')).toBeNull())
    // Rust is told too, so the AI is let through for this place and this outage.
    expect(tauri.calls.filter((call) => call.cmd === 'sase_gate_open_anyway').map((call) => call.args)).toEqual([{ module: 'vault', site: 'CP', env: 'QAT', downSince: 100 }])
    expect(screen.getAllByTestId('ops-pane').some((pane) => pane.dataset.pane === 'vault:CP/QAT' && pane.dataset.shown === 'true')).toBe(true)
    // Still the same outage: the card stays away.
    heard(net([vaultUat, vaultQat({ fails: 5 }), jenkins()]))
    expect(screen.queryByTestId('network-down-card')).toBeNull()
    // It came back up, then went down again: a new outage, the card is back.
    heard(net([vaultUat, vaultQat({ state: 'up', ok: true, reason: null, downSince: null, fails: 0 }), jenkins()]))
    heard(net([vaultUat, vaultQat({ downSince: 200 }), jenkins()]))
    expect(await screen.findByTestId('network-down-card')).toBeInTheDocument()
  })

  it('no data, or a check still running, never stands in the way', async () => {
    status = net([vaultUat, vaultQat({ state: 'checking', downSince: null }), jenkins({ state: 'checking', downSince: null })])
    writeLocal((local) => ({ ...local, system: 'jenkins' }))
    render(<OpsModule active />)
    expect(await screen.findByTestId('jenkins-list')).toBeInTheDocument()
    expect(screen.queryByTestId('network-down-card')).toBeNull()
    expect(screen.getByTestId('ops-system-jenkins-net').dataset.state).toBe('checking')
  })

  it('a place whose Vault goes through the platform reads the platform\'s row, not its own: down there, the card stands in the page\'s place', async () => {
    const routed = { ...env('UAT', 'http://cp-vault-uat.example.invalid', null), platform: { site: 'alpha', project: 'alpha-shop', env: 'uat' }, vaultRoute: 'platform' as const }
    const answer = tauri.answer
    tauri.answer = (cmd, args) => (cmd === 'sites_list' ? [{ key: 'CP', environments: [routed] }] : answer(cmd, args))
    await listSites()
    // Vault's own address at CP · UAT answers; the platform does not.
    status = net([vaultUat, down({ module: 'platform', site: null, env: null, target: 'platform.example.invalid:443' })])
    writeLocal((local) => ({ ...local, system: 'vault', place: { site: 'CP', env: 'UAT' } }))
    render(<OpsModule active />)
    expect(await screen.findByTestId('network-down-card')).toBeInTheDocument()
    expect(screen.getByTestId('ops-system-vault-net').dataset.state).toBe('down')
    expect(screen.queryByTestId('vault-list')).toBeNull()
    // Argo CD there is still reached directly: its own row (none here), not the platform's.
    expect(screen.getByTestId('ops-system-argocd-net').dataset.state).toBe('unknown')
    heard(net([vaultUat, check({ module: 'platform', site: null, env: null, target: 'platform.example.invalid:443' })]))
    expect(await screen.findByTestId('vault-list')).toBeInTheDocument()
    expect(screen.getByTestId('ops-system-vault-net').dataset.state).toBe('up')
  })
})
