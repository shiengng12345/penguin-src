// The Settings page on a stand-in of Rust's sites commands: problems first, one sentence on top, every write through
// the same commands the MCP tools call, and a refusal said in one sentence.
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
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn(async () => '9.9.9') }))

import { useAppStore } from '@/lib/store'
import { hydrateRestStore } from '@/components/rest/rest-store'
import { expectPinnedIn, pinLook } from '@/test/pinned'
import { pinnedIn } from '../components/page'
import { resetSitesForTests, useStaleRecheck, type Site, type SiteEnv } from '../sites/sitesApi'
import { listedEnvironments } from '../client/penguinEnvironments'
import { environmentLists } from '../client/penguinClientApi'
import { SettingsPage } from './SettingsPage'
import { registerSettingsPanels } from './settingsPanels'
import { OpsCredentials } from '../vault/OpsCredentials'
import { setLanguage } from '../lib/i18n'

registerSettingsPanels({ opsCredentials: OpsCredentials })

const env = (name: string, patch: Partial<SiteEnv> = {}): SiteEnv => ({ env: name, vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null, ...patch })
let sites: Site[] = []
const answer = () => structuredClone(sites)

beforeEach(async () => {
  ipc.handlers.clear()
  // REST's copy is module state: every test starts from an empty store.
  ipc.handlers.set('rest_store_load', () => ({}))
  await hydrateRestStore()
  ipc.calls.length = 0
  resetSitesForTests()
  sites = [
    { key: 'HOME', environments: [env('QAT')] },
    { key: 'NP', environments: [env('QAT'), env('UAT')] },
    { key: 'CP', environments: [env('QAT', { vaultUrl: 'http://vault.cp-qat', argoUrl: 'http://argo.cp-qat', vaultStatus: { status: 'ok', checkedAt: 1 }, argoStatus: { status: 'credentials_rejected', checkedAt: 1 }, pulsars: ['p1'] }), env('UAT')] },
  ]
  ipc.handlers.set('sites_list', answer)
  ipc.handlers.set('broker_list_connections', () => [{ id: 'p1', name: 'FPMS main', brokerUrl: 'pulsar+ssl://pulsar.cp-qat:6651', lastStatus: 'ok', readOnly: false, secretHandleId: 'h', produceSecretHandleId: null }])
  ipc.handlers.set('site_env_upsert', ({ input }) => {
    const { site, env: name, previousEnv, vaultUrl, argoUrl } = input as { site: string; env: string; previousEnv: string | null; vaultUrl: string | null; argoUrl: string | null }
    if (vaultUrl?.includes('@')) throw new Error('Vault address must not contain a user name or password')
    const target = sites.find((one) => one.key === site)!
    const existing = target.environments.find((one) => one.env.toLowerCase() === (previousEnv ?? name).toLowerCase())
    if (existing) Object.assign(existing, { env: name, vaultUrl, argoUrl })
    else target.environments.push(env(name, { vaultUrl, argoUrl }))
    return answer()
  })
  // A credential is saved where an address is (as Rust keeps them): a test that wants one left without an address sets it.
  ipc.handlers.set('ops_credential_status', ({ system, site, env: name }) => {
    if (system === 'jenkins') return { set: true, username: 'ci', kind: 'token', secret: 'jenkins-token' }
    const place = sites.find((one) => one.key === site)?.environments.find((one) => one.env === name)
    const set = (system === 'vault' ? place?.vaultUrl : place?.argoUrl) != null
    return { set, username: set && system === 'argocd' ? 'admin' : null, kind: set ? (system === 'vault' ? 'token' : 'password') : null, secret: set ? `${system}-secret-${site}-${name}` : null }
  })
  ipc.handlers.set('jenkins_url_get', () => null)
  ipc.handlers.set('sites_upsert', ({ key, previousKey }) => {
    const existing = previousKey ? sites.find((one) => one.key === previousKey) : undefined
    if (existing) existing.key = String(key)
    else sites.push({ key: String(key), environments: [] })
    return answer()
  })
  ipc.handlers.set('sites_delete', ({ key }) => { sites = sites.filter((one) => one.key !== key); return answer() })
  ipc.handlers.set('site_env_delete', ({ site, env: name }) => {
    const target = sites.find((one) => one.key === site)!
    target.environments = target.environments.filter((one) => one.env !== name)
    return answer()
  })
  ipc.handlers.set('sites_pulsar_bind', ({ connectionId, site, env: name }) => {
    for (const one of sites) for (const place of one.environments) place.pulsars = place.pulsars.filter((id) => id !== connectionId)
    if (site) sites.find((one) => one.key === site)!.environments.find((one) => one.env === name)!.pulsars.push(String(connectionId))
    return answer()
  })
  ipc.handlers.set('rest_store_apply', () => null)
  ipc.handlers.set('signing_write_identity', () => null)
  useAppStore.setState({
    grpcWebEnvironments: [{ id: 'w', name: 'QAT', color: 'green', variables: [{ key: 'URL', value: 'https://local-qat' }] }, { id: 'w2', name: 'QAT', color: 'green', variables: [{ key: 'URL', value: 'https://cp-qat' }, { key: 'TENANT', value: 'cp' }], site: 'CP' } as never],
    grpcEnvironments: [], sdkEnvironments: [],
  })
  window.location.hash = '#settings/sites'
})

const openConnections = async (): Promise<void> => {
  await act(async () => { window.location.hash = '#settings/connections'; window.dispatchEvent(new HashChangeEvent('hashchange')) })
}
/** A connection's panel (`vault-CP-QAT`, `jenkins`), once what is stored for it has been read: its buttons wait for that. */
const panelOf = async (id: string): Promise<HTMLElement> => {
  const panel = await screen.findByTestId(`creds-${id}`)
  await waitFor(() => expect(screen.getByTestId(`creds-${id}-state`).textContent).not.toBe('…'))
  return panel
}
const stateOf = (id: string): string | null => screen.getByTestId(`creds-${id}-state`).textContent
/** 修改: the form opens in place. */
const edit = async (id: string): Promise<HTMLElement> => {
  fireEvent.click(within(await panelOf(id)).getByRole('button', { name: 'Edit' }))
  return screen.getByTestId(`creds-${id}-form`)
}
/** Nothing set up there yet: the one button that opens the form. */
const add = async (id: string): Promise<HTMLElement> => {
  const button = await screen.findByTestId(`creds-${id}-add`) as HTMLButtonElement
  await waitFor(() => expect(button.disabled).toBe(false))
  fireEvent.click(button)
  return screen.getByTestId(`creds-${id}-form`)
}
const type = (form: HTMLElement, label: string, value: string): void => { fireEvent.change(within(form).getByLabelText(label), { target: { value } }) }
const save = async (form: HTMLElement): Promise<void> => { await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })) }) }
const sent = (command: string): Args[] => ipc.calls.filter(([cmd]) => cmd === command).map(([, args]) => args)

describe('Settings › 连接与凭据', () => {
  it('shows Jenkins once and a Vault and an Argo CD panel for every site × environment, every stored value in full', async () => {
    render(<SettingsPage />)
    await openConnections()
    expect(await screen.findByTestId('creds-jenkins-card')).toBeTruthy()
    const grid = await screen.findByTestId('creds-grid')
    expect(grid.querySelectorAll('[data-testid^="creds-row-"]')).toHaveLength(5)
    await panelOf('vault-CP-QAT')
    expect(stateOf('vault-CP-QAT')).toBe('Connected')
    expect(stateOf('argocd-CP-QAT')).toBe('Credential rejected')
    // Nothing set up there: one button that says what it adds, and no field to read a made-up value from.
    expect(screen.getByTestId('creds-vault-NP-UAT-add').textContent).toBe('Add Vault')
    expect(screen.queryByTestId('creds-vault-NP-UAT-address')).toBeNull()
    // Stored values are shown as stored (the owner's decision): the address, the user name, the token or password.
    expect(screen.getByTestId('creds-vault-CP-QAT-address').textContent).toContain('http://vault.cp-qat')
    expect(screen.getByTestId('creds-vault-CP-QAT-secret').textContent).toContain('vault-secret-CP-QAT')
    expect(screen.getByTestId('creds-argocd-CP-QAT-username').textContent).toContain('admin')
    expect(screen.getByTestId('creds-argocd-CP-QAT-secret').textContent).toContain('argocd-secret-CP-QAT')
    for (const [field, name] of [['creds-vault-CP-QAT-address', 'Copy Address'], ['creds-vault-CP-QAT-secret', 'Copy Token'], ['creds-argocd-CP-QAT-username', 'Copy User name'], ['creds-argocd-CP-QAT-secret', 'Copy Password']] as const) {
      expect(within(screen.getByTestId(field)).getByRole('button', { name })).toBeTruthy()
    }
    // An address stays text: it is the owner's own, shown once, not a link with its host said again.
    expect(screen.getByTestId('creds-vault-CP-QAT-address').querySelector('.pg-outbound')).toBeNull()
    // The page says where they are kept and what writes them out, and claims nothing it does not keep.
    const page = screen.getByTestId('ops-credentials').textContent!
    expect(page).toContain('not encrypted')
    expect(page).toContain('Export all settings writes them into the file in plain text')
    expect(page).not.toMatch(/keychain|neither the UI nor the AI can read them/i)
  })

  it('the scene says in a few words how each system stands, and whether the network check reaches them', async () => {
    const row = (module: string, site: string | null, state: string) => ({ module, site, env: site ? 'QAT' : null, extra: null, target: `${module}.example:443`, state, ok: state === 'up', latencyMs: 10, reason: null, fails: 0, downSince: null, checkedAt: 1, openedAnyway: false })
    const status = (states: string[]) => {
      const checks = [row('vault', 'CP', states[0]!), row('jenkins', null, states[1]!)]
      return { lastRoundAt: 1, roundEverySeconds: 5, failsToDown: 3, up: checks.filter((one) => one.state === 'up').length, total: checks.length, checks, timeline: [] }
    }
    ipc.handlers.set('jenkins_url_get', () => 'https://jenkins.example')
    ipc.handlers.set('sase_gate_status', () => status(['up', 'up']))
    const view = render(<SettingsPage />)
    await openConnections()
    await panelOf('vault-CP-QAT')
    await waitFor(() => expect(screen.getByTestId('creds-scene').getAttribute('data-link')).toBe('open'))
    expect(screen.getByTestId('creds-scene-sase').textContent).toBe('All reachable')
    expect(screen.getByTestId('creds-scene').textContent).toContain('Network')
    expect(screen.getByTestId('creds-scene-jenkins').textContent).toBe('Jenkins1 saved, not tested')
    // Vault and Argo CD are the ones of the environment looked at: the first until another is pointed at.
    expect(screen.getByTestId('creds-scene-place').textContent).toContain('HOME / QAT')
    expect(screen.getByTestId('creds-scene-vault').textContent).toBe('VaultNot set up')
    fireEvent.click(screen.getByTestId('creds-row-CP-QAT'))
    expect(screen.getByTestId('creds-scene-place').textContent).toContain('CP / QAT')
    expect(screen.getByTestId('creds-scene-vault').textContent).toBe('VaultConnected')
    expect(screen.getByTestId('creds-scene-argocd').textContent).toBe('Argo CDCredential rejected')
    expect(screen.getByTestId('creds-connected').textContent).toBe('1 of 2 connected')
    // The lines flow, each in the colour of how its system stands.
    const line = (name: string): Element => screen.getByTestId('creds-scene').querySelector(`[data-line="${name}"]`)!
    expect(screen.getByTestId('creds-scene').querySelectorAll('.pg-ly-wire[data-state="off"]')).toHaveLength(0)
    expect([line('trunk').getAttribute('data-tone'), line('trunk').hasAttribute('data-live')]).toEqual(['ok', true])
    expect([line('vault').getAttribute('data-tone'), line('vault').hasAttribute('data-live')]).toEqual(['ok', true])
    expect([line('argocd').getAttribute('data-tone'), line('argocd').hasAttribute('data-live')]).toEqual(['bad', false])
    view.unmount()
    // Some answer, some do not: the count, and the wires still flow.
    resetSitesForTests()
    ipc.handlers.set('sase_gate_status', () => status(['up', 'down']))
    const partial = render(<SettingsPage />)
    await panelOf('vault-CP-QAT')
    await waitFor(() => expect(screen.getByTestId('creds-scene-sase').textContent).toBe('1/2 up'))
    expect(screen.getByTestId('creds-scene').querySelectorAll('.pg-ly-wire[data-state="off"]')).toHaveLength(0)
    expect(line('trunk').hasAttribute('data-live')).toBe(true)
    partial.unmount()
    // Nothing answers: nothing is reachable, whatever the last check said, and the wires stop.
    resetSitesForTests()
    ipc.handlers.set('sase_gate_status', () => status(['down', 'down']))
    ipc.handlers.set('sls_settings_get', () => ({ endpoint: 'ap-southeast-1.log.aliyuncs.com', region: 'ap-southeast-1', defaultProject: null }))
    render(<SettingsPage />)
    await panelOf('vault-CP-QAT')
    await waitFor(() => expect(screen.getByTestId('creds-scene-sase').textContent).toBe('Nothing reachable'))
    fireEvent.click(screen.getByTestId('creds-row-CP-QAT'))
    for (const system of ['jenkins', 'vault', 'argocd']) expect(screen.getByTestId(`creds-scene-${system}`).textContent).toContain('Unreachable')
    // SLS is not checked by the network check: it never reads as unreachable because of it.
    await waitFor(() => expect(screen.getByTestId('creds-scene-sls').textContent).not.toContain('Not set up'))
    expect(screen.getByTestId('creds-scene-sls').textContent).not.toContain('Unreachable')
    expect(screen.getByTestId('creds-scene').querySelectorAll('.pg-ly-wire[data-state="off"]')).toHaveLength(1)
    expect(screen.getByTestId('creds-scene').querySelectorAll('[data-live]')).toHaveLength(0)
    expect(line('trunk').hasAttribute('data-tone')).toBe(false)
  })

  it('a system with nothing set up says so in the scene', async () => {
    ipc.handlers.set('ops_credential_status', () => ({ set: false, username: null, kind: null, secret: null }))
    sites = [{ key: 'NP', environments: [env('QAT')] }]
    render(<SettingsPage />)
    await openConnections()
    await screen.findByTestId('creds-grid')
    for (const system of ['jenkins', 'vault', 'argocd']) await waitFor(() => expect(screen.getByTestId(`creds-scene-${system}`).textContent).toContain('Not set up'))
    expect(screen.queryByTestId('creds-connected')).toBeNull()
    expect(screen.queryByTestId('creds-filter')).toBeNull()
    // With no filter in it, the card's head scrolls away with the page.
    expect(pinnedIn(screen.getByTestId('creds-places').querySelector('header')!)).toBeNull()
  })

  it('the new look: no penguin on the page, the computer as a plain icon, each site a plain heading and each environment its colour dot, grey system marks', async () => {
    sites = [{ key: 'NP', environments: [env('QAT'), env('UAT')] }]
    render(<SettingsPage />)
    await openConnections()
    await screen.findByTestId('creds-grid')
    const page = screen.getByTestId('ops-credentials')
    // Mascot only twice in the app (the app icon, one empty state): none on this page, which has data.
    expect(page.querySelectorAll('img')).toHaveLength(0)
    expect(screen.getByTestId('creds-scene-computer').querySelector('svg')).not.toBeNull()
    // Pinned or not, the scene casts no shadow; nothing on the page glows.
    expect(page.innerHTML).not.toMatch(/shadow-lg|shadow-\[0_6px|shadow-\[0_0_0_4px/)
    const row = screen.getByTestId('creds-row-NP-QAT')
    const dot = row.querySelector('span[aria-hidden="true"][style]') as HTMLElement
    expect(dot.style.backgroundColor).toBe('var(--pg-env-qat)')
    expect((screen.getByTestId('creds-row-NP-UAT').querySelector('span[aria-hidden="true"][style]') as HTMLElement).style.backgroundColor).toBe('var(--pg-env-uat)')
    // The site's heading: its code on the side surface, no coloured badge.
    const head = row.previousElementSibling as HTMLElement
    expect(head.textContent).toContain('NP')
    expect(head.className).toContain('bg-[var(--pg-side)]')
    expect(head.querySelector('[style*="background"]')).toBeNull()
    // 正在看 is a grey word, not a colour.
    fireEvent.click(row)
    await waitFor(() => expect(row.textContent).toContain('Looking at'))
    expect(row.innerHTML).not.toContain('accent-soft')
    // Every system's mark is grey: its icon tells them apart.
    for (const mark of page.querySelectorAll('header > span[aria-hidden="true"]')) expect(mark.className).not.toMatch(/accent-soft|violet-soft|info-soft|warn-soft/)
  })

  it('with no site yet, the page says where environments come from instead of an empty list', async () => {
    sites = []
    render(<SettingsPage />)
    await openConnections()
    const empty = await screen.findByTestId('creds-grid-empty')
    expect(empty.textContent).toContain('No environments yet')
    expect(within(empty).getByRole('link').getAttribute('href')).toBe('#settings/sites')
    expect(screen.queryByTestId('creds-grid')).toBeNull()
  })

  it('the filter keeps only the environments that need a look', async () => {
    // The head pins under the scene, by a rule of the page's own stylesheet.
    pinLook({ css: ['workbench/vault/platform.css'] })
    render(<SettingsPage />)
    await openConnections()
    await panelOf('argocd-CP-QAT')
    // The head that holds it stays at the page's top while the places scroll (owner 2026-12-06).
    const head = screen.getByTestId('creds-places').querySelector('header')!
    await waitFor(() => expectPinnedIn(head, head.closest('main')))
    const rows = (): string[] => [...screen.getByTestId('creds-grid').querySelectorAll('[data-testid^="creds-row-"]')].map((row) => row.getAttribute('data-testid')!)
    expect(rows()).toHaveLength(5)
    const filter = within(screen.getByTestId('creds-filter'))
    expect(filter.getByRole('radio', { name: '1 to look at' }).getAttribute('aria-checked')).toBe('false')
    fireEvent.click(filter.getByRole('radio', { name: '1 to look at' }))
    expect(rows()).toEqual(['creds-row-CP-QAT'])
    fireEvent.click(filter.getByRole('radio', { name: 'All' }))
    expect(rows()).toHaveLength(5)
  })

  it('an address Rust refuses is said in one sentence, and nothing changes', async () => {
    render(<SettingsPage />)
    await openConnections()
    const form = await edit('vault-CP-QAT')
    type(form, 'Address', 'http://user:pw@vault.cp-qat')
    await save(form)
    const error = await screen.findByTestId('creds-vault-CP-QAT-error')
    expect(error.textContent).toContain('Vault address must not contain a user name or password')
    expect(error.textContent).not.toContain('pw@')
    expect(sites.find((one) => one.key === 'CP')!.environments[0]!.vaultUrl).toBe('http://vault.cp-qat')
    // The form stays open on what was typed, and no credential went anywhere.
    expect(screen.getByTestId('creds-vault-CP-QAT-form')).toBeTruthy()
    expect(sent('ops_credential_set')).toEqual([])
  })

  it('a new address is typed straight away, saved through site_env_upsert, and shows at once', async () => {
    render(<SettingsPage />)
    await openConnections()
    const form = await add('argocd-NP-QAT')
    expect(document.activeElement).toBe(within(form).getByLabelText('Address'))
    // Nothing is filled in for the owner: every field starts empty.
    for (const input of within(form).getAllByRole('textbox') as HTMLInputElement[]) { expect(input.value).toBe(''); expect(input.placeholder).toBe('') }
    type(form, 'Address', 'http://argo.np-qat')
    // Plain http is allowed and said.
    expect(form.textContent).toContain('not encrypted')
    await save(form)
    await waitFor(() => expect(screen.getByTestId('creds-argocd-NP-QAT-address').textContent).toContain('http://argo.np-qat'))
    expect(sent('site_env_upsert').at(-1)).toEqual({
      input: { site: 'NP', env: 'QAT', previousEnv: null, vaultUrl: null, argoUrl: 'http://argo.np-qat' },
      confirmed: ['argocd'],
    })
    expect(sent('ops_credential_set')).toEqual([])
  })

  it('address and credential are saved in one go: the address first, then the credential for that address', async () => {
    ipc.handlers.set('ops_credential_set', ({ username, secret }) => ({ set: true, username, kind: 'password', secret }))
    render(<SettingsPage />)
    await openConnections()
    const form = await add('argocd-NP-QAT')
    type(form, 'Address', 'https://argo.np-qat')
    type(form, 'Password', 'pw-1')
    // A password without its user name cannot be saved.
    expect((within(form).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    type(form, 'User name', 'dev')
    await save(form)
    const order = ipc.calls.map(([cmd]) => cmd).filter((cmd) => cmd === 'site_env_upsert' || cmd === 'ops_credential_set')
    expect(order).toEqual(['site_env_upsert', 'ops_credential_set'])
    expect(sent('ops_credential_set')).toEqual([{ system: 'argocd', site: 'NP', env: 'QAT', username: 'dev', secret: 'pw-1', kind: 'password', expectedAddress: 'https://argo.np-qat' }])
    await waitFor(() => expect(screen.queryByTestId('creds-argocd-NP-QAT-form')).toBeNull())
  })

  it('修改 starts from what is stored, and saving it unchanged sends no credential again', async () => {
    render(<SettingsPage />)
    await openConnections()
    const form = await edit('argocd-CP-QAT')
    expect((within(form).getByLabelText('Address') as HTMLInputElement).value).toBe('http://argo.cp-qat')
    expect((within(form).getByLabelText('User name') as HTMLInputElement).value).toBe('admin')
    // Shown as typed: nothing on this page is masked.
    const password = within(form).getByLabelText('Password') as HTMLInputElement
    expect([password.value, password.type]).toEqual(['argocd-secret-CP-QAT', 'text'])
    await save(form)
    expect(sent('site_env_upsert')).toHaveLength(1)
    expect(sent('ops_credential_set')).toEqual([])
  })
})

describe('Settings › 连接与凭据: safe edits', () => {
  it('清除凭据 asks first and says it cannot be recovered; cancel keeps it', async () => {
    ipc.handlers.set('ops_credential_clear', () => null)
    render(<SettingsPage />)
    await openConnections()
    const form = await edit('vault-CP-QAT')
    fireEvent.click(within(form).getByRole('button', { name: 'Clear credential' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('cannot be recovered')
    expect(dialog.textContent).toContain('backup is deleted too')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(sent('ops_credential_clear')).toEqual([])
    fireEvent.click(within(form).getByRole('button', { name: 'Clear credential' }))
    await act(async () => { fireEvent.click(screen.getByTestId('creds-clear-confirm')) })
    expect(sent('ops_credential_clear')).toEqual([{ system: 'vault', site: 'CP', env: 'QAT' }])
  })

  it('a token emptied in the form is a removal: asked first, like 清除凭据, never done silently', async () => {
    ipc.handlers.set('ops_credential_clear', () => null)
    render(<SettingsPage />)
    await openConnections()
    const form = await edit('vault-CP-QAT')
    type(form, 'Token', '')
    await save(form)
    expect(sent('ops_credential_clear')).toEqual([])
    expect(sent('ops_credential_set')).toEqual([])
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('Clear the Vault credential?')
    await act(async () => { fireEvent.click(screen.getByTestId('creds-clear-confirm')) })
    expect(sent('ops_credential_clear')).toEqual([{ system: 'vault', site: 'CP', env: 'QAT' }])
  })

  it('a test result describes only the credential that was tested: saving another or clearing takes it away', async () => {
    ipc.handlers.set('jenkins_url_get', () => 'https://jenkins.example')
    ipc.handlers.set('jenkins_url_set', ({ url }) => url)
    ipc.handlers.set('ops_check', () => ({ status: 'ok', error: null }))
    ipc.handlers.set('ops_credential_set', ({ username, secret }) => ({ set: true, username, kind: 'token', secret }))
    ipc.handlers.set('ops_credential_clear', () => null)
    render(<SettingsPage />)
    await openConnections()
    const jenkins = await panelOf('jenkins')
    expect(stateOf('jenkins')).toBe('Saved, not tested')
    const tested = async (): Promise<void> => {
      await act(async () => { fireEvent.click(within(jenkins).getByRole('button', { name: 'Test connection' })) })
      await waitFor(() => expect(stateOf('jenkins')).toBe('Connected'))
      // The scene says the same as the panel.
      expect(screen.getByTestId('creds-scene-jenkins').textContent).toContain('1 connected')
    }
    await tested()
    // A new credential saved: the old result goes, here and in the scene.
    const form = await edit('jenkins')
    type(form, 'API token', 'another-token')
    await save(form)
    await waitFor(() => expect(screen.queryByTestId('creds-jenkins-form')).toBeNull())
    expect(sent('ops_credential_set').at(-1)).toMatchObject({ system: 'jenkins', secret: 'another-token', expectedAddress: 'https://jenkins.example' })
    expect(stateOf('jenkins')).toBe('Saved, not tested')
    expect(screen.getByTestId('creds-scene-jenkins').textContent).toContain('1 saved, not tested')
    // Cleared: the same.
    await tested()
    fireEvent.click(within(await edit('jenkins')).getByRole('button', { name: 'Clear credential' }))
    await act(async () => { fireEvent.click(screen.getByTestId('creds-clear-confirm')) })
    await waitFor(() => expect(sent('ops_credential_clear')).toHaveLength(1))
    expect(stateOf('jenkins')).not.toBe('Connected')
  })

  it('a check that fails says why under the panel, in the sentence Rust gives', async () => {
    ipc.handlers.set('ops_check', () => ({ status: 'credentials_rejected', error: { code: 'UPSTREAM_AUTH', message_zh: 'Vault 拒绝了这个令牌。', message_en: 'Vault refused this token.', retryable: false } }))
    render(<SettingsPage />)
    await openConnections()
    const vault = await panelOf('vault-CP-QAT')
    await act(async () => { fireEvent.click(within(vault).getByRole('button', { name: 'Test' })) })
    await waitFor(() => expect(stateOf('vault-CP-QAT')).toBe('Credential rejected'))
    expect(screen.getByTestId('creds-vault-CP-QAT-check').textContent).toBe('Vault refused this token.')
    expect(sent('ops_check')).toEqual([{ system: 'vault', site: 'CP', env: 'QAT' }])
    // Nothing to test where there is no credential or no address.
    expect(within(await panelOf('jenkins')).queryByRole('button', { name: 'Test connection' })).toBeNull()
  })

  it('修改 moves focus into the form; Esc or 保存 closes it and hands focus back to 修改', async () => {
    ipc.handlers.set('ops_credential_set', ({ username, secret }) => ({ set: true, username, kind: 'password', secret }))
    render(<SettingsPage />)
    await openConnections()
    const panel = await panelOf('argocd-CP-QAT')
    let form = await edit('argocd-CP-QAT')
    expect(document.activeElement).toBe(within(form).getByLabelText('Address'))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByTestId('creds-argocd-CP-QAT-form')).toBeNull()
    expect(document.activeElement).toBe(within(panel).getByRole('button', { name: 'Edit' }))
    form = await edit('argocd-CP-QAT')
    type(form, 'Password', 'pw-2')
    await save(form)
    await waitFor(() => expect(screen.queryByTestId('creds-argocd-CP-QAT-form')).toBeNull())
    expect(document.activeElement).toBe(within(panel).getByRole('button', { name: 'Edit' }))
  })

  it('a credential goes only to the address the form shows; one moved in between is refused and read again', async () => {
    // As Rust (ops::commands::address_seen): the address now must be the one the form showed.
    let moved: string | null = null
    ipc.handlers.set('ops_credential_set', (args) => {
      const now = moved ?? sites.find((one) => one.key === args.site)!.environments.find((one) => one.env === args.env)!.vaultUrl
      if (args.expectedAddress !== now) throw { code: 'ADDRESS_CHANGED', message_zh: '地址刚刚变了，凭据没有保存。请看一下现在的地址，再保存一次。', message_en: 'The address just changed; the credential was not saved. Check the address and save again.', retryable: false }
      return { set: true, username: null, kind: 'token', secret: args.secret }
    })
    render(<SettingsPage />)
    await openConnections()
    const form = await edit('vault-CP-QAT')
    type(form, 'Token', 'hvs.new')
    await save(form)
    expect(sent('ops_credential_set').at(-1)).toEqual({ system: 'vault', site: 'CP', env: 'QAT', username: null, secret: 'hvs.new', kind: 'token', expectedAddress: 'http://vault.cp-qat' })
    await waitFor(() => expect(screen.queryByTestId('creds-vault-CP-QAT-form')).toBeNull())
    // Moved between the two saves (the AI can move an address): refused, said, and the lists are read again.
    const again = await edit('vault-CP-QAT')
    type(again, 'Token', 'hvs.newer')
    moved = 'http://vault.elsewhere'
    const reads = sent('sites_list').length
    await save(again)
    expect((await screen.findByTestId('creds-vault-CP-QAT-error')).textContent).toContain('The address just changed')
    expect(screen.getByTestId('creds-vault-CP-QAT-form')).toBeTruthy()
    await waitFor(() => expect(sent('sites_list').length).toBeGreaterThan(reads))
  })

  it('a credential the store will not give says so, with 重试, and is never asked for as if it were missing', async () => {
    let locked = true
    ipc.handlers.set('ops_credential_status', () => { if (locked) throw new Error('database is locked'); return { set: true, username: null, kind: 'token', secret: 'hvs.kept' } })
    render(<SettingsPage />)
    await openConnections()
    const vault = await panelOf('vault-CP-QAT')
    expect(stateOf('vault-CP-QAT')).toBe('Credential unreadable')
    expect(vault.textContent).not.toContain('Token missing')
    expect(screen.getByTestId('creds-vault-CP-QAT-secret').textContent).toContain('The credential could not be read')
    locked = false
    await act(async () => { fireEvent.click(within(vault).getByRole('button', { name: 'Retry' })) })
    await waitFor(() => expect(screen.getByTestId('creds-vault-CP-QAT-secret').textContent).toContain('hvs.kept'))
    expect(within(vault).queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('what is typed for one connection never follows into another', async () => {
    render(<SettingsPage />)
    await openConnections()
    type(await add('vault-NP-QAT'), 'Address', 'https://vault-qat')
    const other = await add('vault-NP-UAT')
    expect((within(other).getByLabelText('Address') as HTMLInputElement).value).toBe('')
    expect((within(screen.getByTestId('creds-vault-NP-QAT-form')).getByLabelText('Address') as HTMLInputElement).value).toBe('https://vault-qat')
    expect(sent('site_env_upsert')).toEqual([])
  })

  it('the two panels of an environment are the same size side by side, and stack at phone width', async () => {
    render(<SettingsPage />)
    await openConnections()
    const row = (await screen.findByTestId('creds-row-CP-QAT')).querySelector('.grid')!
    expect(row.className).toMatch(/grid-cols-2.*max-md:grid-cols-1/)
    // Each fills its cell, and Vault's token has the room Argo CD's user name and password take.
    for (const id of ['vault-CP-QAT', 'argocd-CP-QAT']) expect((await panelOf(id)).className).toContain('h-full')
    expect(screen.getByTestId('creds-vault-CP-QAT-secret').className).toContain('min-h-[60px]')
    expect(screen.getByTestId('creds-argocd-CP-QAT-secret').className).toContain('min-h-[30px]')
    expect(screen.getByTestId('creds-vault-NP-UAT-add').className).toContain('h-full')
  })

  it('while the store has not answered, a panel never says its credential is saved, and cannot be edited yet', async () => {
    ipc.handlers.set('ops_credential_status', () => new Promise(() => undefined))
    render(<SettingsPage />)
    await openConnections()
    await screen.findByTestId('creds-grid')
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const id of ['vault-CP-QAT', 'argocd-CP-QAT']) {
      expect(stateOf(id)).toBe('…')
      // A form opened before the stored token is known would start empty, and saving it would read as "remove it".
      expect((within(screen.getByTestId(`creds-${id}`)).getByRole('button', { name: 'Edit' }) as HTMLButtonElement).disabled).toBe(true)
    }
    expect((screen.getByTestId('creds-vault-NP-UAT-add') as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('Settings › 站点与环境', () => {
  it('reorders sites, and a site\'s environments within it, by dragging the grip or with ↑ ↓', async () => {
    render(<SettingsPage />)
    await screen.findByTestId('site-list')
    const dt = { effectAllowed: '', setData: () => undefined }
    fireEvent.dragStart(screen.getByTestId('site-grip-CP'), { dataTransfer: dt })
    const home = screen.getByTestId('site-group-HOME')
    fireEvent.dragOver(home, { clientY: -100, dataTransfer: dt })
    expect(screen.getByTestId('site-drop-line')).toBeInTheDocument()
    fireEvent.drop(home, { clientY: -100, dataTransfer: dt })
    await waitFor(() => expect(sent('sites_reorder')).toEqual([{ keys: ['CP', 'HOME', 'NP'] }]))
    // An environment moves within its site only: a drop on another site's row does nothing.
    fireEvent.dragStart(screen.getByTestId('env-grip-NP-UAT'), { dataTransfer: dt })
    fireEvent.drop(screen.getByTestId('env-CP-QAT').parentElement!, { clientY: -100, dataTransfer: dt })
    expect(sent('site_envs_reorder')).toEqual([])
    fireEvent.keyDown(screen.getByTestId('env-grip-NP-UAT'), { key: 'ArrowUp' })
    await waitFor(() => expect(sent('site_envs_reorder')).toEqual([{ site: 'NP', envs: ['UAT', 'QAT'] }]))
  })


  it('an environment with SLS 日志 says how many on its summary line and shows them on their card, after Pulsar', async () => {
    sites[2]!.environments[0]!.slsLogstores = [{ project: 'demo-qat-logs', logstore: 'api-qat', region: null }, { project: 'gw-qat-logs', logstore: 'edge-qat', region: null }]
    ipc.handlers.set('sls_settings_get', () => ({ endpoint: 'ap-southeast-1.log.aliyuncs.com', region: 'ap-southeast-1', defaultProject: null }))
    render(<SettingsPage />)
    await waitFor(() => expect(screen.getByTestId('env-summary').textContent).toBe('2 Client variables · No REST variables · Pulsar bound · 2 SLS logstores'))
    const card = await screen.findByTestId('sls-block')
    expect(card.textContent).toContain('SLS logs')
    expect(screen.getAllByTestId('sls-block-row').map((row) => row.textContent)).toEqual([expect.stringContaining('api-qat'), expect.stringContaining('edge-qat')])
    // After the Pulsar card.
    expect(screen.getByTestId('pulsar-block').compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Another environment with none: no word on its summary line.
    fireEvent.click(screen.getByTestId('env-CP-UAT'))
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('UAT'))
    expect(screen.getByTestId('env-summary').textContent).not.toContain('SLS')
  })

  it('opens on the site with a problem, says it in one sentence, and shows that site × environment\'s whole configuration', async () => {
    render(<SettingsPage />)
    const list = await screen.findByTestId('site-list')
    // One column: sites are group headers in the owner's own order (dragged here, never re-sorted); environments under them, as stored.
    await waitFor(() => expect([...list.querySelectorAll('[data-testid^="site-group-"]')].map((group) => (group as HTMLElement).dataset.testid)).toEqual(['site-group-HOME', 'site-group-NP', 'site-group-CP']))
    const header = within(screen.getByTestId('site-group-CP')).getByTestId('site-CP')
    expect(within(header).getByTestId('site-count').textContent).toBe('2 environments')
    expect(header.textContent).toContain('CP: 1 to fix')
    expect([...screen.getByTestId('site-group-CP').querySelectorAll('[data-testid^="env-CP-"]')].map((button) => button.firstElementChild!.textContent)).toEqual(['QAT', 'UAT'])
    expect(screen.getByTestId('env-CP-QAT').getAttribute('aria-current')).toBe('true')
    // The dots are said in words to a screen reader, not hidden in a title.
    expect(within(screen.getByTestId('env-CP-QAT')).getByTestId('env-problem-dot').getAttribute('aria-hidden')).toBe('true')
    expect(screen.getByTestId('env-CP-QAT').textContent).toBe('QATQAT: 1 to fix')
    expect(screen.getByTestId('env-CP-UAT').textContent).toBe('UAT')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('QAT')
    expect(screen.getByTestId('site-env-view').textContent).toContain('Site CP')
    expect(screen.getByTestId('env-summary').textContent).toBe('2 Client variables · No REST variables · Pulsar bound')
    expect(screen.getByTestId('env-pill').textContent).toBe('1 to fix')
    expect(screen.getByTestId('site-env-alert').textContent).toContain('Argo CD rejected the login. Update the CP / QAT credentials.')
    // A standing status line, not an interruption each time the environment is shown again.
    expect(screen.getByTestId('site-env-alert').getAttribute('role')).toBe('status')
    // The Client values of CP's QAT, not those of an environment without a site.
    expect(screen.getByTestId('client-address-URL').textContent).toContain('https://cp-qat')
    expect(screen.getByTestId('site-env-view').textContent).not.toContain('https://local-qat')
    expect(screen.getByTestId('client-value-TENANT').textContent).toBe('TENANTcp')
    expect(screen.getByTestId('pulsar-block').textContent).toContain('FPMS main')
    // Nothing is missing here, so nothing is orange.
    expect(within(screen.getByTestId('pulsar-block')).getByRole('button', { name: 'Bind connection' }).className).not.toContain('bg-primary')
    expect(screen.queryByRole('button', { name: 'Fill in' })?.className ?? '').not.toContain('bg-primary')
    // Vault, Argo CD and Jenkins live in 连接与凭据, not here.
    expect(screen.queryByText('Vault')).toBeNull()
  })

  describe('a stale 连不上 (the address was checked while the network was off)', () => {
    /** As the app mounts it, above every page. */
    function StaleRecheck(): null { useStaleRecheck(); return null }
    const stale = (): Site[] => [
      { key: 'HOME', environments: [env('DEV', { vaultUrl: 'https://vault.home.example', vaultStatus: { status: 'ok', checkedAt: 1 } })] },
      { key: 'AP', environments: [env('DEV'), env('QAT', { vaultUrl: 'https://vault.ap.example', vaultStatus: { status: 'unreachable', checkedAt: 1 } })] },
    ]
    let checked: (list: Site[]) => void = () => undefined
    beforeEach(() => {
      sites = stale()
      ipc.handlers.set('sites_recheck', () => new Promise<Site[]>((resolve) => { checked = (list) => { sites = list; resolve(answer()) } }))
    })

    it('goes by itself once the address answers again, and the page stays on that place', async () => {
      render(<><StaleRecheck /><SettingsPage /></>)
      expect((await screen.findByTestId('site-env-alert')).textContent).toContain('Vault for AP / QAT cannot be reached.')
      expect(screen.getByTestId('env-AP-QAT').getAttribute('aria-current')).toBe('true')
      const heading = screen.getByRole('heading', { level: 1 })
      // Rust checked it again (the network is back) and answers the list.
      const back = stale()
      back[1]!.environments[1]!.vaultStatus = { status: 'ok', checkedAt: 2 }
      await act(async () => { checked(back) })
      await waitFor(() => expect(screen.queryByTestId('site-env-alert')).toBeNull())
      expect(sent('sites_recheck')).toHaveLength(1)
      // No problem is left anywhere, and the page did not move to the first site: the same place, the same page.
      expect(screen.getByTestId('env-AP-QAT').getAttribute('aria-current')).toBe('true')
      expect(screen.queryByTestId('env-problem-dot')).toBeNull()
      expect(document.contains(heading)).toBe(true)
      expect(heading.textContent).toBe('QAT')
    })

    it('stays while the address is still down', async () => {
      render(<><StaleRecheck /><SettingsPage /></>)
      await screen.findByTestId('site-env-alert')
      await act(async () => { checked(stale()) })
      expect(screen.getByTestId('site-env-alert').textContent).toContain('Vault for AP / QAT cannot be reached.')
      expect(screen.getByTestId('env-AP-QAT').getAttribute('aria-current')).toBe('true')
    })
  })

  it('adds a site from the bottom of the list; a key that is not one plain word cannot be sent', async () => {
    render(<SettingsPage />)
    fireEvent.click(await screen.findByTestId('site-add'))
    const input = screen.getByLabelText('Site code')
    fireEvent.change(input, { target: { value: 'C P' } })
    const form = screen.getByTestId('site-add-form')
    expect((within(form).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(input, { target: { value: 'ZP' } })
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })) })
    expect(ipc.calls.filter(([cmd]) => cmd === 'sites_upsert')).toEqual([['sites_upsert', { key: 'ZP', previousKey: null }]])
    await waitFor(() => expect(window.location.hash).toBe('#settings/sites/ZP'))
  })

  it('with no site yet, shows only the penguin, one sentence and one button, which turns into the site code field in place', async () => {
    sites = []
    render(<SettingsPage />)
    const empty = await screen.findByTestId('sites-empty')
    expect(screen.queryByTestId('site-list')).toBeNull()
    expect(empty.querySelector('img')!.getAttribute('src')).toBe('/mascots/wave.png')
    expect(empty.textContent).toContain('No sites yet')
    expect(within(empty).getAllByRole('button')).toHaveLength(1)
    fireEvent.click(within(empty).getByRole('button', { name: 'Add the first site' }))
    const code = within(empty).getByLabelText('Site code') as HTMLInputElement
    // Nothing is filled in and nothing is hinted inside the field: the site's code is the owner's.
    expect([code.value, code.placeholder]).toEqual(['', ''])
    expect(empty.querySelector('img')).toBeNull()
    fireEvent.click(within(empty).getByRole('button', { name: 'Cancel' }))
    expect(within(empty).getByRole('button', { name: 'Add the first site' })).toBeTruthy()
  })

  it('a site with no environment says so in the middle, with 添加环境; no name is suggested or filled in', async () => {
    sites = [{ key: 'ZP', environments: [] }]
    render(<SettingsPage />)
    const middle = await screen.findByTestId('site-no-envs')
    expect(middle.textContent).toContain('ZP has no environments yet')
    expect(within(middle).getAllByRole('button')).toHaveLength(1)
    expect(within(screen.getByTestId('site-group-ZP')).getByText('No environments yet')).toBeTruthy()
    fireEvent.click(within(middle).getByTestId('env-add'))
    const form = screen.getByTestId('env-form')
    // The product names no environment for its owner: an empty field, no hint text in it, no names to pick from.
    const name = within(form).getByRole('textbox') as HTMLInputElement
    expect([name.value, name.placeholder]).toEqual(['', ''])
    expect(within(form).getAllByRole('button').map((button) => button.textContent)).toEqual(['Cancel', 'Save'])
    fireEvent.change(name, { target: { value: 'staging' } })
    expect(ipc.calls.some(([cmd]) => cmd === 'site_env_upsert')).toBe(false)
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })) })
    expect(ipc.calls.filter(([cmd]) => cmd === 'site_env_upsert').at(-1)![1]).toEqual({ input: { site: 'ZP', env: 'staging', previousEnv: null, vaultUrl: null, argoUrl: null }, confirmed: [] })
    await waitFor(() => expect(window.location.hash).toBe('#settings/sites/ZP/staging'))
  })

  it('each site header folds its environments away, and the ⋯ menu offers 添加环境 / 重命名站点 / 删除站点', async () => {
    render(<SettingsPage />)
    const header = await screen.findByTestId('site-NP')
    expect(header.getAttribute('aria-expanded')).toBe('true')
    // As the approved design: a chevron that turns when the site is folded.
    const chevron = header.querySelector('svg')!
    expect(chevron.getAttribute('class')).not.toContain('-rotate-90')
    fireEvent.click(header)
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(chevron.getAttribute('class')).toContain('-rotate-90')
    expect(screen.queryByTestId('env-NP-UAT')).toBeNull()
    fireEvent.click(header)
    expect(screen.getByTestId('env-NP-UAT')).toBeTruthy()
    fireEvent.click(screen.getByTestId('site-menu-NP'))
    expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Add environment', 'Rename site', 'Delete site…'])
    fireEvent.click(screen.getByTestId('site-menu-delete'))
    expect(screen.getByRole('dialog').textContent).toContain('Delete site NP')
  })

  it('a site with more than 8 environments brings a search field that narrows the list', async () => {
    sites = [{ key: 'CP', environments: ['dev', 'QAT', 'UAT', 'staging', 'staging-eu', 'perf', 'demo', 'PROD', 'NEXT'].map((name) => env(name)) }, { key: 'NP', environments: [env('UAT')] }]
    // A window under 768 wide: the tree scrolls with the page, and the search stays at its top (owner 2026-12-06).
    pinLook({ narrow: true })
    render(<SettingsPage />)
    const search = await screen.findByTestId('env-search') as HTMLInputElement
    expectPinnedIn(screen.getByTestId('env-search-bar'), screen.getByTestId('settings-sites'))
    // Named for a screen reader, with no hint text inside the field.
    expect([search.getAttribute('aria-label'), search.placeholder]).toEqual(['Search environments', ''])
    fireEvent.change(search, { target: { value: 'stag' } })
    expect([...screen.getByTestId('site-list').querySelectorAll('[data-testid^="env-"]')].map((row) => row.textContent)).toEqual(['staging', 'staging-eu'])
    expect(screen.queryByTestId('site-group-NP')).toBeNull()
    fireEvent.change(search, { target: { value: 'nothing-like-this' } })
    expect(screen.getByTestId('site-list').textContent).toContain('No matching environments')
    // A site code shows all of that site's environments.
    fireEvent.change(search, { target: { value: 'np' } })
    expect([...screen.getByTestId('site-list').querySelectorAll('[data-testid^="env-"]')].map((row) => row.textContent)).toEqual(['UAT'])
  })

  it('the environment search also matches the name a row shows (测试 for env__)', async () => {
    useAppStore.setState({ grpcWebEnvironments: [{ id: 't', name: '测试', site: 'CP', color: 'green', variables: [] } as never], grpcEnvironments: [], sdkEnvironments: [] })
    sites = [{ key: 'CP', environments: ['dev', 'QAT', 'UAT', 'staging', 'perf', 'demo', 'PROD', 'NEXT', 'env__'].map((name) => env(name)) }, { key: 'NP', environments: [env('UAT')] }]
    render(<SettingsPage />)
    const search = await screen.findByTestId('env-search')
    fireEvent.change(search, { target: { value: '测试' } })
    expect([...screen.getByTestId('site-list').querySelectorAll('[data-testid^="env-CP-"]')].map((row) => row.getAttribute('data-testid'))).toEqual(['env-CP-env__'])
    expect(screen.queryByTestId('site-group-NP')).toBeNull()
  })

  it('while searching, a site header click folds nothing away for later', async () => {
    sites = [{ key: 'CP', environments: ['dev', 'QAT', 'UAT', 'staging', 'staging-eu', 'perf', 'demo', 'PROD', 'NEXT'].map((name) => env(name)) }]
    render(<SettingsPage />)
    const search = await screen.findByTestId('env-search')
    fireEvent.change(search, { target: { value: 'stag' } })
    fireEvent.click(screen.getByTestId('site-CP'))
    expect(screen.getByTestId('site-CP').getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByTestId('site-CP').getAttribute('aria-disabled')).toBe('true')
    fireEvent.change(search, { target: { value: '' } })
    expect(screen.getByTestId('site-CP').getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByTestId('env-CP-dev')).toBeTruthy()
  })

  it('no search field with 8 environments or fewer', async () => {
    render(<SettingsPage />)
    await screen.findByTestId('site-list')
    expect(screen.queryByTestId('env-search')).toBeNull()
  })

  it('no search field while every site has 8 environments or fewer, however many there are in all (mockup D)', async () => {
    sites = ['A', 'B', 'C'].map((key) => ({ key, environments: ['dev', 'QAT', 'UAT'].map((name) => env(name)) }))
    render(<SettingsPage />)
    await screen.findByTestId('site-list')
    expect(screen.queryByTestId('env-search')).toBeNull()
  })

  it('with no site, the empty page centres only while it fits: taller than the pane, it scrolls from its top', async () => {
    sites = []
    render(<SettingsPage />)
    const page = await screen.findByTestId('sites-empty')
    // Cross-axis centring would push a column taller than the pane above where scrolling starts.
    expect(page.className).toContain('overflow-y-auto')
    expect(page.className).not.toContain('items-center')
    expect((page.firstElementChild as HTMLElement).className).toContain('m-auto')
    // Environments an earlier Penguin left are not this page's: they are in 数据与缓存.
    expect(screen.queryByTestId('unsited-envs')).toBeNull()
  })

  it('the one thing missing is the only orange button: an unbound Pulsar', async () => {
    window.location.hash = '#settings/sites/CP/UAT'
    ipc.handlers.set('signing_key_value', ({ envId, variable }) => `key-of-${envId}-${variable}`)
    useAppStore.setState({ grpcWebEnvironments: [{ id: 'w3', name: 'UAT', color: 'green', variables: [{ key: 'URL', value: 'https://cp-uat' }, { key: 'HMAC_CP_KEY', value: "(set: in this machine's keychain)" }], site: 'CP' } as never] })
    render(<SettingsPage />)
    const pulsar = await screen.findByTestId('pulsar-block')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('UAT')
    expect(within(pulsar).getByRole('button', { name: 'Bind connection' }).className).toContain('bg-primary')
    expect(screen.getByTestId('env-summary').textContent).toContain('No Pulsar bound')
    // A stored key is shown in full, with a copy button (the owner's decision): never the marker the list holds.
    const identity = await screen.findByTestId('client-identity-CP')
    await waitFor(() => expect(identity.textContent).toContain('key-of-w3-HMAC_CP_KEY'))
    expect(identity.textContent).not.toContain('keychain')
    expect(within(identity).getByRole('button', { name: 'Copy the CP key' })).toBeTruthy()
  })

  it('the menu reaches every section, and the AI bridge\'s panels wait quietly until they are there', async () => {
    render(<SettingsPage />)
    const nav = screen.getByRole('navigation', { name: 'Settings' })
    for (const id of ['sites', 'appearance', 'connections', 'requests', 'ai', 'ai-permissions', 'ai-audit', 'sase', 'data', 'shortcuts', 'client-requests', 'client-signing', 'broker-defaults']) {
      expect(within(nav).getByTestId(`settings-nav-${id}`).getAttribute('href')).toBe(`#settings/${id}`)
    }
    await act(async () => { window.location.hash = '#settings/ai-permissions'; window.dispatchEvent(new HashChangeEvent('hashchange')) })
    expect(screen.getByTestId('settings-panel-pending')).toBeTruthy()
  })
  it('the menu is the frame\'s second column: its width, 30 px rows, a 19/650 title, and a grey block (never blue) under the current item that follows a click', async () => {
    // jsdom has no layout: give the menu's items a height and a place, so the block can be put under one.
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.getAttribute('data-testid')?.startsWith('settings-nav-') ? 30 : 0 })
    const top = vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return this.getAttribute('data-testid') === 'settings-nav-sites' ? 60 : this.getAttribute('data-testid') === 'settings-nav-connections' ? 90 : 0 })
    try {
      render(<SettingsPage />)
      await screen.findByTestId('settings-sites')
      const nav = screen.getByTestId('settings-nav')
      expect(nav.className).toContain('w-[var(--pg-col2-w,208px)]')
      expect(nav.className).toContain('pg-ly-nav')
      expect(within(nav).getByRole('heading', { name: 'Settings' }).className).toContain('text-[19px]')
      // One grey block under the current item: the item itself draws none while the block is there.
      const mark = screen.getByTestId('settings-nav-mark')
      expect(mark.className).toContain('bg-[var(--pg-sel)]')
      expect(mark.style.transform).toBe('translateY(60px)')
      expect(screen.getByTestId('settings-nav-sites').className.split(' ')).not.toContain('bg-[var(--pg-sel)]')
      for (const icon of nav.querySelectorAll('svg')) expect(icon.getAttribute('class')).not.toContain('text-primary')
      expect(nav.innerHTML).not.toMatch(/shadow-\[|bg-card/)
      await openConnections()
      await screen.findByTestId('ops-credentials')
      const current = screen.getByTestId('settings-nav-connections')
      expect(current.getAttribute('aria-current')).toBe('page')
      expect(current.className).toContain('h-[var(--pg-site-row-h,30px)]')
      expect(screen.getByTestId('settings-nav-mark').style.transform).toBe('translateY(90px)')
    } finally {
      height.mockRestore()
      top.mockRestore()
    }
  })

  it('with no layout to measure, the current item draws its own grey block', async () => {
    window.location.hash = '#settings/sites'
    render(<SettingsPage />)
    expect(screen.queryByTestId('settings-nav-mark')).toBeNull()
    expect(screen.getByTestId('settings-nav-sites').className.split(' ')).toContain('bg-[var(--pg-sel)]')
    await screen.findByTestId('settings-sites')
  })
})

describe('Settings › 站点与环境 editing', () => {
  const upserts = () => ipc.calls.filter(([cmd]) => cmd === 'site_env_upsert')
  const openMenu = (testId: string): HTMLElement => { fireEvent.click(screen.getByTestId(testId)); return screen.getByRole('menu') }
  /** 数据与缓存, where the environments an earlier Penguin left are listed. */
  const openData = async (): Promise<HTMLElement> => {
    ipc.handlers.set('settings_import_backup_latest', () => null)
    await act(async () => { window.location.hash = '#settings/data'; window.dispatchEvent(new HashChangeEvent('hashchange')) })
    return screen.findByTestId('unsited-envs')
  }

  it('environments from before sites are listed, never their values, and each goes onto a site the owner picks', async () => {
    useAppStore.setState({
      grpcWebEnvironments: [...useAppStore.getState().grpcWebEnvironments, { id: 'd', name: 'DEV', color: 'green', variables: [{ key: 'URL', value: 'https://dev-old' }, { key: 'TOKEN', value: 's3cret-old' }] }],
      grpcEnvironments: [{ id: 'g', name: 'QAT', color: 'green', variables: [{ key: 'URL', value: 'grpc-old:9090' }] }],
    })
    // Rust's site_env_land adds only: one already there is left as it is.
    ipc.handlers.set('site_env_land', ({ site, env: name }) => {
      const target = sites.find((one) => one.key === site)!
      if (!target.environments.some((one) => one.env === name)) target.environments.push(env(String(name)))
      return answer()
    })
    render(<SettingsPage />)
    const block = await openData()
    expect(block.textContent).toContain('Environments left by an earlier Penguin')
    expect(screen.getByTestId('unsited-count').textContent).toBe('3')
    expect(within(screen.getByTestId('unsited-grpc-web-d')).getByText('gRPC-Web')).toBeTruthy()
    expect(screen.getByTestId('unsited-grpc-web-d').textContent).toContain('Variables: URL, TOKEN')
    expect(screen.getByTestId('unsited-grpc-g').textContent).toContain('gRPC')
    for (const value of ['https://dev-old', 's3cret-old', 'https://local-qat', 'grpc-old:9090']) expect(block.textContent).not.toContain(value)
    // QAT of gRPC-Web cannot go onto CP: that list has a QAT there already.
    fireEvent.click(within(screen.getByTestId('unsited-grpc-web-w')).getByRole('button', { name: 'Put on a site…' }))
    fireEvent.click(within(screen.getByTestId('unsited-grpc-web-w')).getByRole('button', { name: /Which site/ }))
    expect((screen.getByRole('option', { name: /CP/ }) as HTMLElement).getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(within(screen.getByTestId('unsited-grpc-web-w')).getByRole('button', { name: 'Cancel' }))
    // DEV onto NP: written into its list entry, then NP has a DEV environment.
    fireEvent.click(within(screen.getByTestId('unsited-grpc-web-d')).getByRole('button', { name: 'Put on a site…' }))
    fireEvent.click(within(screen.getByTestId('unsited-grpc-web-d')).getByRole('button', { name: /Which site/ }))
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: 'NP' })) })
    expect(useAppStore.getState().grpcWebEnvironments.find((one) => one.id === 'd')).toMatchObject({ site: 'NP', variables: [{ key: 'URL', value: 'https://dev-old' }, { key: 'TOKEN', value: 's3cret-old' }] })
    expect(ipc.calls.filter(([cmd]) => cmd === 'site_env_land').map(([, args]) => args)).toContainEqual({ site: 'NP', env: 'DEV' })
    await waitFor(() => expect(screen.queryByTestId('unsited-grpc-web-d')).toBeNull())
    expect(screen.getByTestId('unsited-count').textContent).toBe('2')
    // NP has a DEV environment now, listed in 站点与环境.
    await act(async () => { window.location.hash = '#settings/sites/NP'; window.dispatchEvent(new HashChangeEvent('hashchange')) })
    await waitFor(() => expect(screen.getByTestId('env-NP-DEV')).toBeTruthy())
  })

  it('全部删除 asks once, then removes only the environments without a site, with their keys', async () => {
    useAppStore.setState({
      grpcWebEnvironments: [...useAppStore.getState().grpcWebEnvironments, { id: 'd', name: 'DEV', color: 'green', variables: [{ key: 'URL', value: 'https://dev-old' }, { key: 'HMAC_OLD_KEY', value: "(set: in this machine's keychain)" }] }],
      grpcEnvironments: [{ id: 'g', name: 'QAT', color: 'green', variables: [{ key: 'URL', value: 'grpc-old:9090' }] }],
    })
    ipc.handlers.set('signing_delete', () => null)
    render(<SettingsPage />)
    await openData()
    fireEvent.click(screen.getByTestId('unsited-delete-all'))
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('Delete these 3 old environments?')
    expect(dialog.textContent).toContain('Environments already on a site are not touched')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(useAppStore.getState().grpcWebEnvironments).toHaveLength(3)
    fireEvent.click(screen.getByTestId('unsited-delete-all'))
    await act(async () => { fireEvent.click(screen.getByTestId('unsited-delete-confirm')) })
    // Only CP's QAT is left: it is on a site.
    expect(useAppStore.getState().grpcWebEnvironments.map((one) => one.id)).toEqual(['w2'])
    expect(useAppStore.getState().grpcEnvironments).toEqual([])
    // A key kept for an environment that is gone leaves the store with it.
    expect(ipc.calls.filter(([cmd]) => cmd === 'signing_delete').map(([, args]) => args)).toEqual([{ envId: 'd', variable: 'HMAC_OLD_KEY' }])
    await waitFor(() => expect(screen.queryByTestId('unsited-envs')).toBeNull())
  })

  it('putting an environment on a site never hands another environment\'s code (and so its data) to it', async () => {
    // 预发 is CP/env__ (测试 and 预发 both code as env__); 测试, no site, comes first in the same list.
    sites = [{ key: 'CP', environments: [env('env__', { vaultUrl: 'http://vault.cp-pre' })] }]
    useAppStore.setState({
      grpcWebEnvironments: [
        { id: 't', name: '测试', color: 'green', variables: [{ key: 'URL', value: 'https://test' }] },
        { id: 'p', name: '预发', color: 'green', site: 'CP', variables: [{ key: 'URL', value: 'https://pre' }] },
      ],
      grpcEnvironments: [], sdkEnvironments: [],
    })
    ipc.handlers.set('site_env_land', ({ site, env: name }) => {
      const target = sites.find((one) => one.key === site)!
      if (!target.environments.some((one) => one.env === name)) target.environments.push(env(String(name)))
      return answer()
    })
    render(<SettingsPage />)
    await openData()
    fireEvent.click(within(screen.getByTestId('unsited-grpc-web-t')).getByRole('button', { name: 'Put on a site…' }))
    fireEvent.click(within(screen.getByTestId('unsited-grpc-web-t')).getByRole('button', { name: /Which site/ }))
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: 'CP' })) })
    // 预发 keeps env__ (stored on it); 测试 lands as the next free code.
    expect(useAppStore.getState().grpcWebEnvironments.find((one) => one.id === 'p')).toMatchObject({ name: '预发', code: 'env__' })
    expect(listedEnvironments(environmentLists(), 'CP').map((one) => [one.name, one.code])).toEqual([['测试', 'env___2'], ['预发', 'env__']])
    const landed = ipc.calls.filter(([cmd]) => cmd === 'site_env_land').map(([, args]) => args)
    expect(landed.length).toBeGreaterThan(0)
    for (const one of landed) expect(one).toEqual({ site: 'CP', env: 'env___2' })
  })

  it('with no site yet, environments from before sites are still listed, and say a site comes first', async () => {
    sites = []
    render(<SettingsPage />)
    const block = await openData()
    expect(block.textContent).toContain('QAT')
    expect(block.textContent).toContain('add a site first')
    // No site to put one on: the only thing to do here is to delete them.
    expect(within(block).getAllByRole('button').map((button) => button.textContent)).toEqual(['Delete all'])
  })

  it('a site code that is taken, in any case, cannot be added or renamed onto, and says so', async () => {
    render(<SettingsPage />)
    fireEvent.click(await screen.findByTestId('site-add'))
    const add = screen.getByTestId('site-add-form')
    const input = within(add).getByRole('textbox')
    fireEvent.change(input, { target: { value: 'cp' } })
    expect((within(add).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById(input.getAttribute('aria-describedby')!)!.textContent).toBe('There is already a site with this code')
    fireEvent.submit(add)
    fireEvent.click(within(add).getByRole('button', { name: 'Cancel' }))
    openMenu('site-menu-CP')
    fireEvent.click(screen.getByTestId('site-menu-rename'))
    const form = screen.getByTestId('site-form')
    const rename = within(form).getByRole('textbox')
    fireEvent.change(rename, { target: { value: 'np' } })
    expect((within(form).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect(rename.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByTestId('site-form-hint').textContent).toBe('There is already a site with this code')
    fireEvent.submit(form)
    // Its own code in another case is a rename.
    fireEvent.change(rename, { target: { value: 'cp' } })
    expect((within(form).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
    expect(ipc.calls.filter(([cmd]) => cmd === 'sites_upsert')).toEqual([])
  })

  it('below md the settings menu is one scrolling row, so the section below keeps the window\'s height', async () => {
    window.location.hash = '#settings/sites'
    render(<SettingsPage />)
    await screen.findByTestId('settings-sites')
    const nav = screen.getByTestId('settings-nav')
    for (const rule of ['max-md:flex-row', 'max-md:overflow-x-auto', 'max-md:overflow-y-hidden']) expect(nav.className).toContain(rule)
    for (const link of nav.querySelectorAll('a')) expect(link.className).toContain('whitespace-nowrap')
  })

  it('the current item is scrolled into the menu row on open and on every change, without smooth motion when motion is reduced', async () => {
    const scrolled = vi.fn()
    const before = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: Element, options?: boolean | ScrollIntoViewOptions) { scrolled(this.getAttribute('data-testid'), options) }
    // Reduced motion asked for.
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener: () => {}, removeEventListener: () => {} }))
    try {
      window.location.hash = '#settings/sase'
      render(<SettingsPage />)
      expect(scrolled).toHaveBeenCalledWith('settings-nav-sase', { block: 'nearest', inline: 'nearest', behavior: 'auto' })
      await act(async () => { window.location.hash = '#settings/broker-defaults'; window.dispatchEvent(new HashChangeEvent('hashchange')) })
      expect(scrolled).toHaveBeenLastCalledWith('settings-nav-broker-defaults', { block: 'nearest', inline: 'nearest', behavior: 'auto' })
    } finally {
      Element.prototype.scrollIntoView = before
      vi.unstubAllGlobals()
    }
  })

  it('at phone width the list and the detail are one scrolling column, so both can be reached', async () => {
    window.location.hash = '#settings/sites/CP/QAT'
    render(<SettingsPage />)
    const root = await screen.findByTestId('settings-sites')
    expect(root.className).toContain('max-md:flex-col')
    expect(root.className).toContain('max-md:overflow-y-auto')
    const detail = screen.getByTestId('site-env-view')
    expect(detail.className).toContain('max-md:flex-none')
    expect(detail.className).toContain('max-md:overflow-visible')
  })

  it('⋯ › 重命名站点 renames through sites_upsert with the old key, and the page follows the new key', async () => {
    render(<SettingsPage />)
    await screen.findByTestId('site-CP')
    openMenu('site-menu-CP')
    fireEvent.click(screen.getByTestId('site-menu-rename'))
    const form = screen.getByTestId('site-form')
    const input = within(form).getByRole('textbox')
    expect(document.getElementById(input.getAttribute('aria-describedby')!)!.textContent).toBe('1–32 letters, digits, _ or -, starting with a letter or digit')
    fireEvent.change(input, { target: { value: 'CPX' } })
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })) })
    expect(ipc.calls.filter(([cmd]) => cmd === 'sites_upsert')).toEqual([['sites_upsert', { key: 'CPX', previousKey: 'CP' }]])
    await waitFor(() => expect(window.location.hash).toBe('#settings/sites/CPX/QAT'))
  })

  it('a form that closes hands focus back to what opened it (or to what it made), and Esc is its Cancel', async () => {
    window.location.hash = '#settings/sites/CP/QAT'
    render(<SettingsPage />)
    // “+ 添加站点”: Esc, then Cancel, each land back on the (new) button.
    const add = await screen.findByTestId('site-add')
    add.focus()
    fireEvent.click(add)
    fireEvent.keyDown(screen.getByLabelText('Site code'), { key: 'Escape' })
    expect(screen.queryByTestId('site-add-form')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('site-add'))
    // ⋯ › rename: Esc goes back to that ⋯; a save to the renamed site's ⋯.
    openMenu('site-menu-CP')
    fireEvent.click(screen.getByTestId('site-menu-rename'))
    fireEvent.keyDown(within(screen.getByTestId('site-form')).getByRole('textbox'), { key: 'Escape' })
    expect(screen.queryByTestId('site-form')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('site-menu-CP'))
    openMenu('site-menu-CP')
    fireEvent.click(screen.getByTestId('site-menu-rename'))
    const form = screen.getByTestId('site-form')
    fireEvent.change(within(form).getByRole('textbox'), { target: { value: 'CPX' } })
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })) })
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('site-menu-CPX')))
    // The environment's ⋯ › rename, cancelled: back on that ⋯.
    openMenu('env-menu')
    fireEvent.click(screen.getByTestId('env-menu-rename'))
    fireEvent.click(within(screen.getByTestId('env-form')).getByRole('button', { name: 'Cancel' }))
    expect(document.activeElement).toBe(screen.getByTestId('env-menu'))
  })

  it('with no site yet, cancelling the first site leaves focus on “Add site”', async () => {
    sites = []
    render(<SettingsPage />)
    const first = await screen.findByTestId('site-add-first')
    first.focus()
    fireEvent.click(first)
    fireEvent.click(within(screen.getByTestId('sites-empty')).getByRole('button', { name: 'Cancel' }))
    expect(document.activeElement).toBe(screen.getByTestId('site-add-first'))
  })

  it('deleting another site keeps the environment on screen; deleting the one shown leaves it', async () => {
    window.location.hash = '#settings/sites/CP/QAT'
    render(<SettingsPage />)
    await screen.findByTestId('site-NP')
    openMenu('site-menu-NP')
    fireEvent.click(screen.getByTestId('site-menu-delete'))
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-delete')) })
    expect(ipc.calls.filter(([cmd]) => cmd === 'sites_delete')).toEqual([['sites_delete', { key: 'NP' }]])
    await waitFor(() => expect(screen.queryByTestId('site-NP')).toBeNull())
    expect(window.location.hash).toBe('#settings/sites/CP/QAT')
    // Focus goes to an environment still listed, not to <body>.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('env-HOME-QAT')))
    openMenu('site-menu-CP')
    fireEvent.click(screen.getByTestId('site-menu-delete'))
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-delete')) })
    await waitFor(() => expect(window.location.hash).toBe('#settings/sites'))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('env-HOME-QAT')))
  })

  it('the environment ⋯ renames through site_env_upsert keeping its addresses, and deletes through site_env_delete', async () => {
    render(<SettingsPage />)
    await screen.findByTestId('env-menu')
    openMenu('env-menu')
    fireEvent.click(screen.getByTestId('env-menu-rename'))
    const form = screen.getByTestId('env-form')
    fireEvent.change(within(form).getByRole('textbox'), { target: { value: 'SIT' } })
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })) })
    expect(upserts().at(-1)![1]).toEqual({ input: { site: 'CP', env: 'SIT', previousEnv: 'QAT', vaultUrl: 'http://vault.cp-qat', argoUrl: 'http://argo.cp-qat' }, confirmed: [] })
    await waitFor(() => expect(window.location.hash).toBe('#settings/sites/CP/SIT'))
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('SIT'))
    openMenu('env-menu')
    fireEvent.click(screen.getByTestId('env-menu-delete'))
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-delete')) })
    expect(ipc.calls.filter(([cmd]) => cmd === 'site_env_delete')).toEqual([['site_env_delete', { site: 'CP', env: 'SIT' }]])
    await waitFor(() => expect(window.location.hash).toBe('#settings/sites/CP'))
    // The ⋯ that opened the dialog is gone: focus goes to the environment left on that site, not to the page.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('env-CP-UAT')))
  })

  it('a name the site already has, in any case, cannot be saved: adding or renaming onto it would wipe that environment', async () => {
    render(<SettingsPage />)
    await screen.findByTestId('site-CP')
    openMenu('site-menu-CP')
    fireEvent.click(screen.getByTestId('site-menu-add-env'))
    const form = screen.getByTestId('env-form')
    const input = within(form).getByRole('textbox')
    const save = within(form).getByRole('button', { name: 'Save' }) as HTMLButtonElement
    fireEvent.change(input, { target: { value: 'qat' } })
    expect(save.disabled).toBe(true)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById(input.getAttribute('aria-describedby')!)!.textContent).toBe('This site already has an environment with this name')
    fireEvent.submit(form)
    fireEvent.change(input, { target: { value: '-dev' } })
    expect(save.disabled).toBe(true)
    expect(screen.getByTestId('env-form-hint').textContent).toContain('starting with a letter or digit')
    fireEvent.change(input, { target: { value: 'SIT' } })
    expect(save.disabled).toBe(false)
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }))
    // Renaming UAT onto QAT is refused too; QAT to qat (its own name in another case) is not.
    fireEvent.click(screen.getByTestId('env-CP-UAT'))
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('UAT'))
    openMenu('env-menu')
    fireEvent.click(screen.getByTestId('env-menu-rename'))
    fireEvent.change(within(screen.getByTestId('env-form')).getByRole('textbox'), { target: { value: 'QAT' } })
    expect((within(screen.getByTestId('env-form')).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect(upserts()).toEqual([])
  })

  it('the ⋯ menu follows the menu keys: focus on its first item, arrows move, Escape returns to the button', async () => {
    render(<SettingsPage />)
    const trigger = await screen.findByTestId('site-menu-CP')
    fireEvent.click(trigger)
    const menu = screen.getByRole('menu')
    const items = within(menu).getAllByRole('menuitem')
    expect(document.activeElement).toBe(items[0])
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[1])
    fireEvent.keyDown(menu, { key: 'End' })
    expect(document.activeElement).toBe(items[2])
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[0])
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(items[2])
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    // Tab leaves the menu back on its button, never past the end of the page.
    fireEvent.click(trigger)
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    act(() => { screen.getByRole('menu').dispatchEvent(tab) })
    expect(tab.defaultPrevented).toBe(true)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    // It sits outside the scrolling list, so the list never clips it.
    fireEvent.click(trigger)
    expect(screen.getByTestId('site-list').contains(screen.getByRole('menu'))).toBe(false)
  })

  it('an open editor or rename form never follows into another environment: saving cannot write one environment over another', async () => {
    useAppStore.setState({ grpcWebEnvironments: [{ id: 'w2', name: 'QAT', color: 'green', variables: [{ key: 'URL', value: 'https://cp-qat' }], site: 'CP' } as never, { id: 'w3', name: 'UAT', color: 'green', variables: [{ key: 'URL', value: 'https://cp-uat' }], site: 'CP' } as never] })
    render(<SettingsPage />)
    const block = await screen.findByTestId('client-addresses')
    fireEvent.click(within(block).getByRole('button', { name: 'Edit' }))
    expect(within(block).getByTestId('client-addresses-form')).toBeTruthy()
    fireEvent.click(screen.getByTestId('env-CP-UAT'))
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('UAT'))
    expect(screen.queryByTestId('client-addresses-form')).toBeNull()
    expect(screen.getByTestId('client-address-URL').textContent).toContain('https://cp-uat')
    // Renaming QAT, then deleting it, leaves no rename form on the environment shown next.
    fireEvent.click(screen.getByTestId('env-CP-QAT'))
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('QAT'))
    openMenu('env-menu')
    fireEvent.click(screen.getByTestId('env-menu-rename'))
    expect(screen.getByTestId('env-form')).toBeTruthy()
    openMenu('env-menu')
    fireEvent.click(screen.getByTestId('env-menu-delete'))
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-delete')) })
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('UAT'))
    expect(screen.queryByTestId('env-form')).toBeNull()
    expect(upserts()).toEqual([])
  })

  it('a rename form opened for one environment is not shown for another reached by a link', async () => {
    render(<SettingsPage />)
    await screen.findByTestId('env-menu')
    openMenu('env-menu')
    fireEvent.click(screen.getByTestId('env-menu-rename'))
    expect(screen.getByTestId('env-form')).toBeTruthy()
    await act(async () => { window.location.hash = '#settings/sites/CP/UAT'; window.dispatchEvent(new HashChangeEvent('hashchange')) })
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('UAT'))
    expect(screen.queryByTestId('env-form')).toBeNull()
  })

  it('a folded site with problems still says so to a screen reader; a site with no environment shows no count', async () => {
    sites.push({ key: 'ZP', environments: [] })
    render(<SettingsPage />)
    const header = await screen.findByTestId('site-CP')
    fireEvent.click(header)
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(header.textContent).toContain('CP: 1 to fix')
    expect(within(screen.getByTestId('site-ZP')).queryByTestId('site-count')).toBeNull()
  })

  it('请求签名 shows each identity\'s key in full; saving keeps a key left as it was and stores one that was typed', async () => {
    window.location.hash = '#settings/sites/CP/UAT'
    const marker = "(set: in this machine's keychain)"
    ipc.handlers.set('signing_key_value', ({ variable }) => (variable === 'HMAC_CP_KEY' ? 'stored-key-cp' : null))
    useAppStore.setState({ grpcWebEnvironments: [{ id: 'w3', name: 'UAT', color: 'green', variables: [{ key: 'URL', value: 'https://cp-uat' }, { key: 'HMAC_CP_SERVICE', value: 'cp-service' }, { key: 'HMAC_CP_KEY', value: marker }], site: 'CP' } as never] })
    render(<SettingsPage />)
    const card = await screen.findByTestId('client-signing')
    const identity = within(card).getByTestId('client-identity-CP')
    await waitFor(() => expect(identity.textContent).toBe('cp-serviceCPstored-key-cp'))
    fireEvent.click(await within(card).findByRole('button', { name: 'Edit' }))
    const form = within(card).getByTestId('client-signing-form')
    // The form starts from what is stored, the key as it is: nothing on this page is masked.
    const key = within(form).getByLabelText('Key 1') as HTMLInputElement
    expect([(within(form).getByLabelText('Alias 1') as HTMLInputElement).value, (within(form).getByLabelText('Service name 1') as HTMLInputElement).value, key.value, key.type]).toEqual(['CP', 'cp-service', 'stored-key-cp', 'text'])
    fireEvent.click(within(form).getByRole('button', { name: 'Add a signing identity' }))
    // A row without a service name, or with an alias that is taken, cannot be saved.
    fireEvent.change(within(form).getByLabelText('Alias 2'), { target: { value: 'cp' } })
    fireEvent.change(within(form).getByLabelText('Key 2'), { target: { value: 'k1' } })
    expect((within(form).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(within(form).getByLabelText('Service name 2'), { target: { value: 'x-service' } })
    expect((within(form).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(within(form).getByLabelText('Alias 2'), { target: { value: 'x' } })
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })) })
    // Only the key that was typed goes to the store; the one left as shown stays where it is kept.
    expect(ipc.calls.filter(([cmd]) => cmd === 'signing_write_identity').map(([, args]) => args)).toEqual([{ request: { envIds: ['w3'], service: null, keys: [{ variable: 'HMAC_X_KEY', key: 'k1' }] } }])
    const stored = (useAppStore.getState().grpcWebEnvironments as Array<{ id: string; variables: Array<{ key: string; value: string }> }>).find((one) => one.id === 'w3')!
    expect(Object.fromEntries(stored.variables.map((one) => [one.key, one.value]))).toEqual({ URL: 'https://cp-uat', HMAC_CP_SERVICE: 'cp-service', HMAC_CP_KEY: marker, HMAC_X_SERVICE: 'x-service', HMAC_X_KEY: marker })
    await waitFor(() => expect(within(screen.getByTestId('client-signing')).getByTestId('client-identity-X')).toBeTruthy())
  })

  it('a signing key that could not be read is never taken for an empty one: saving the form leaves it where it is', async () => {
    window.location.hash = '#settings/sites/CP/UAT'
    const marker = "(set: in this machine's keychain)"
    ipc.handlers.set('signing_key_value', () => { throw new Error('database is locked') })
    useAppStore.setState({ grpcWebEnvironments: [{ id: 'w3', name: 'UAT', color: 'green', variables: [{ key: 'HMAC_CP_SERVICE', value: 'cp-service' }, { key: 'HMAC_CP_KEY', value: marker }], site: 'CP' } as never] })
    render(<SettingsPage />)
    const card = await screen.findByTestId('client-signing')
    await waitFor(() => expect(within(card).getByTestId('client-identity-CP').textContent).toContain('The key could not be read'))
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }))
    const form = within(card).getByTestId('client-signing-form')
    expect((within(form).getByLabelText('Key 1') as HTMLInputElement).value).toBe('')
    fireEvent.change(within(form).getByLabelText('Service name 1'), { target: { value: 'cp-service-2' } })
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })) })
    expect(ipc.calls.some(([cmd]) => cmd === 'signing_write_identity' || cmd === 'signing_delete')).toBe(false)
    const stored = (useAppStore.getState().grpcWebEnvironments as Array<{ id: string; variables: Array<{ key: string; value: string }> }>).find((one) => one.id === 'w3')!
    expect(Object.fromEntries(stored.variables.map((one) => [one.key, one.value]))).toEqual({ HMAC_CP_SERVICE: 'cp-service-2', HMAC_CP_KEY: marker })
  })

  it('地址与变量 has one row per protocol, its variable beside its protocol; 编辑 writes what was typed and drops an address that was emptied', async () => {
    window.location.hash = '#settings/sites/CP/UAT'
    useAppStore.setState({ grpcWebEnvironments: [{ id: 'w3', name: 'UAT', color: 'green', variables: [{ key: 'URL', value: 'https://cp-uat' }, { key: 'TENANT', value: 'cp' }], site: 'CP' } as never], grpcEnvironments: [], sdkEnvironments: [] })
    render(<SettingsPage />)
    const card = await screen.findByTestId('client-addresses')
    expect(within(card).getByTestId('client-address-URL').textContent).toBe('URLgRPC-Webhttps://cp-uat')
    // gRPC has none of its own: said, with 填写 beside it. The JS-SDK calls the web address until it has its own.
    expect(within(card).getByTestId('client-address-GRPC_URL').textContent).toBe('GRPC_URLgRPCNot filled inFill in')
    expect(within(card).getByTestId('client-address-SDK_URL').textContent).toBe('SDK_URLJS-SDKhttps://cp-uatSame as gRPC-Web')
    fireEvent.click(within(within(card).getByTestId('client-address-GRPC_URL')).getByRole('button', { name: 'Fill in' }))
    const form = within(card).getByTestId('client-addresses-form')
    const fields = (within(form).getAllByRole('textbox') as HTMLInputElement[]).filter((field) => field.getAttribute('aria-label')!.endsWith(' address'))
    expect(fields.map((field) => [field.getAttribute('aria-label'), field.value, field.placeholder])).toEqual([['gRPC-Web address', 'https://cp-uat', ''], ['gRPC address', '', ''], ['JS-SDK address', '', '']])
    fireEvent.change(fields[0]!, { target: { value: ' https://cp-uat-2 ' } })
    fireEvent.change(fields[1]!, { target: { value: 'grpc.cp-uat:443' } })
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })) })
    const lists = useAppStore.getState() as unknown as Record<string, Array<{ site?: string; name: string; variables: Array<{ key: string; value: string }> }>>
    expect(lists.grpcWebEnvironments!.find((one) => one.name === 'UAT')!.variables).toEqual([{ key: 'URL', value: 'https://cp-uat-2' }, { key: 'TENANT', value: 'cp' }])
    // The native address belongs to the gRPC list, where it is that list's own URL.
    expect(lists.grpcEnvironments!.find((one) => one.name === 'UAT' && one.site === 'CP')!.variables).toContainEqual({ key: 'URL', value: 'grpc.cp-uat:443' })
    await waitFor(() => expect(screen.getByTestId('client-address-GRPC_URL').textContent).toBe('GRPC_URLgRPCgrpc.cp-uat:443'))
  })

  it('a plain value is copied from its row', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    render(<SettingsPage />)
    const block = await screen.findByTestId('client-addresses')
    await act(async () => { fireEvent.click(within(block).getByRole('button', { name: 'Copy gRPC-Web address' })) })
    expect(writeText).toHaveBeenCalledWith('https://cp-qat')
  })

  it('a Client value named like a credential is shown like any other: in full, with a copy button, typed as text', async () => {
    window.location.hash = '#settings/sites/CP/UAT'
    useAppStore.setState({ grpcWebEnvironments: [{ id: 'w3', name: 'UAT', color: 'green', variables: [{ key: 'URL', value: 'https://cp-uat' }, { key: 'ACCESS_TOKEN', value: 'abc123' }], site: 'CP' } as never] })
    render(<SettingsPage />)
    const card = await screen.findByTestId('client-addresses')
    // The owner's decision of 2026-11-24: nothing on this page is hidden.
    expect(within(card).getByTestId('client-value-ACCESS_TOKEN').textContent).toBe('ACCESS_TOKENabc123')
    expect(within(card).getByRole('button', { name: 'Copy ACCESS_TOKEN' })).toBeTruthy()
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }))
    const editor = within(card).getByTestId('variables-editor')
    const token = within(editor).getByLabelText('Value 1') as HTMLInputElement
    expect([(within(editor).getByLabelText('Name 1') as HTMLInputElement).value, token.value, token.type, token.readOnly]).toEqual(['ACCESS_TOKEN', 'abc123', 'text', false])
    // An address or a signing name has its own place: typed among the others, it is refused in plain words.
    fireEvent.click(within(editor).getByRole('button', { name: 'Add' }))
    fireEvent.change(within(editor).getByLabelText('Name 2'), { target: { value: 'grpc_url' } })
    await act(async () => { fireEvent.click(within(editor).getByRole('button', { name: 'Save' })) })
    expect(card.textContent).toContain('grpc_url is a name of a default address or of request signing')
    fireEvent.change(within(editor).getByLabelText('Name 2'), { target: { value: 'REGION' } })
    fireEvent.change(within(editor).getByLabelText('Value 2'), { target: { value: 'cn' } })
    await act(async () => { fireEvent.click(within(editor).getByRole('button', { name: 'Save' })) })
    const stored = (useAppStore.getState().grpcWebEnvironments as Array<{ id: string; variables: Array<{ key: string; value: string }> }>).find((one) => one.id === 'w3')!
    // The address stays as it is: this card writes only its own values.
    expect(stored.variables).toEqual([{ key: 'URL', value: 'https://cp-uat' }, { key: 'ACCESS_TOKEN', value: 'abc123' }, { key: 'REGION', value: 'cn' }])
  })

  it('地址与变量 shows 默认地址 and 其他 from the same values; one 编辑 saves both, and 加一个地址或变量 adds a row in 其他', async () => {
    window.location.hash = '#settings/sites/CP/UAT'
    useAppStore.setState({ grpcWebEnvironments: [{ id: 'w3', name: 'UAT', color: 'green', variables: [{ key: 'URL', value: 'https://cp-uat' }, { key: 'ADMIN_GRPC_URL', value: 'admin.cp-uat:80' }, { key: 'HMAC_CP_SERVICE', value: 'cp-service' }], site: 'CP' } as never], grpcEnvironments: [], sdkEnvironments: [] })
    render(<SettingsPage />)
    const card = await screen.findByTestId('client-addresses')
    expect(screen.queryByTestId('client-others')).toBeNull()
    expect(within(card).getByRole('heading').textContent).toContain('Addresses & variables')
    expect(within(card).getByTestId('client-addresses-defaults').textContent).toBe('Default addresses')
    expect(within(card).getByTestId('client-address-URL').textContent).toBe('URLgRPC-Webhttps://cp-uat')
    expect(within(card).getByTestId('client-addresses-others').textContent).toBe('Other')
    expect(within(card).getByTestId('client-value-ADMIN_GRPC_URL').textContent).toBe('ADMIN_GRPC_URLadmin.cp-uat:80')
    // A signing name stays in its own card.
    expect(within(card).queryByTestId('client-value-HMAC_CP_SERVICE')).toBeNull()
    expect(within(card).getAllByRole('button', { name: 'Edit' })).toHaveLength(1)
    fireEvent.click(within(card).getByTestId('client-add-row'))
    const form = within(card).getByTestId('client-addresses-form')
    const editor = within(form).getByTestId('variables-editor')
    // The empty row is there to fill, with the caret in it.
    expect((within(editor).getByLabelText('Name 2') as HTMLInputElement).value).toBe('')
    await waitFor(() => expect(document.activeElement).toBe(within(editor).getByLabelText('Name 2')))
    fireEvent.change(within(editor).getByLabelText('Name 2'), { target: { value: 'CONFIG_GRPC_URL' } })
    fireEvent.change(within(editor).getByLabelText('Value 2'), { target: { value: 'config.cp-uat:80' } })
    fireEvent.change(within(form).getByLabelText('gRPC-Web address'), { target: { value: 'https://cp-uat-2' } })
    await act(async () => { fireEvent.click(within(editor).getByRole('button', { name: 'Save' })) })
    const stored = (useAppStore.getState().grpcWebEnvironments as Array<{ id: string; variables: Array<{ key: string; value: string }> }>).find((one) => one.id === 'w3')!
    // One save, the same store: the address changed in place, the signing name kept, the new variable added.
    expect(stored.variables).toEqual(expect.arrayContaining([{ key: 'URL', value: 'https://cp-uat-2' }, { key: 'HMAC_CP_SERVICE', value: 'cp-service' }, { key: 'ADMIN_GRPC_URL', value: 'admin.cp-uat:80' }, { key: 'CONFIG_GRPC_URL', value: 'config.cp-uat:80' }]))
    expect(stored.variables).toHaveLength(4)
    await waitFor(() => expect(screen.queryByTestId('client-addresses-form')).toBeNull())
    expect(within(screen.getByTestId('client-addresses')).getByTestId('client-value-CONFIG_GRPC_URL').textContent).toBe('CONFIG_GRPC_URLconfig.cp-uat:80')
  })

  it('REST follows its store when it is read again, and 编辑 › 保存 writes the newer rows', async () => {
    render(<SettingsPage />)
    const block = await screen.findByTestId('rest-block')
    // No REST project at all: one plain line says what to do first.
    expect(within(block).getByTestId('rest-empty').textContent).toBe('No REST project yet. Create one in REST first Open REST…')
    ipc.handlers.set('rest_store_load', () => ({
      projects: [{ id: 'proj1', name: 'Orders', createdAt: 1 }],
      environments: [{ id: 'renv1', projectId: 'proj1', name: 'QAT', site: 'CP' }],
      variables: [{ id: 'v1', scope: 'env', scopeId: 'renv1', key: 'BASE', value: 'https://orders.cp-qat', isSecret: false, secretHandleId: null, updatedAt: 1 }],
    }))
    await act(async () => { await hydrateRestStore() })
    const project = within(screen.getByTestId('rest-block')).getByTestId('rest-project-proj1')
    expect(project.textContent).toContain('https://orders.cp-qat')
    fireEvent.click(within(project).getByRole('button', { name: 'Edit' }))
    fireEvent.change(within(project).getByLabelText('Value 1'), { target: { value: 'https://orders-2.cp-qat' } })
    await act(async () => { fireEvent.click(within(project).getByRole('button', { name: 'Save' })) })
    await waitFor(() => expect(JSON.stringify(ipc.calls.filter(([cmd]) => cmd === 'rest_store_apply'))).toContain('https://orders-2.cp-qat'))
    expect(within(screen.getByTestId('rest-project-proj1')).getByText('https://orders-2.cp-qat')).toBeTruthy()
  })

  it('REST 编辑 shows the secret names locked, and a repeated or secret name is refused in plain words before saving', async () => {
    ipc.handlers.set('rest_store_load', () => ({
      projects: [{ id: 'proj1', name: 'Orders', createdAt: 1 }],
      environments: [{ id: 'renv1', projectId: 'proj1', name: 'QAT', site: 'CP' }],
      variables: [
        { id: 'v1', scope: 'env', scopeId: 'renv1', key: 'BASE_URL', value: 'https://orders.cp-qat', isSecret: false, secretHandleId: null, updatedAt: 1 },
        { id: 'v2', scope: 'env', scopeId: 'renv1', key: 'API_KEY', value: null, isSecret: true, secretHandleId: 'h', updatedAt: 1 },
      ],
    }))
    await act(async () => { await hydrateRestStore() })
    ipc.handlers.set('rest_resolve_secret_plain', ({ payload }) => ({ id: (payload as { id: string }).id, plaintext: `secret-of-${(payload as { id: string }).id}` }))
    setLanguage('zh', { remember: false })
    try {
      render(<SettingsPage />)
      const project = await screen.findByTestId('rest-project-proj1')
      // Read-only it is shown in full too, marked as a secret, with a copy button.
      await waitFor(() => expect(within(project).getByTestId('secret-row').textContent).toBe('API_KEYsecret-of-h密钥'))
      expect(within(within(project).getByTestId('secret-row')).getByRole('button', { name: '复制 API_KEY' })).toBeTruthy()
      fireEvent.click(within(project).getByRole('button', { name: '编辑' }))
      const editor = within(project).getByTestId('variables-editor')
      // The secret is there with its value, as everything on this page is: it is changed in REST, not here.
      expect((within(editor).getByLabelText('名称 2') as HTMLInputElement).value).toBe('API_KEY')
      expect((within(editor).getByLabelText('名称 2') as HTMLInputElement).readOnly).toBe(true)
      const secret = within(editor).getByLabelText('值 2') as HTMLInputElement
      expect([secret.value, secret.readOnly]).toEqual(['secret-of-h', true])
      expect(project.textContent).toContain('带「密钥」标记的变量要在 REST 里修改。')
      expect(within(editor).getByRole('button', { name: '移除 1' })).toBeTruthy()
      expect(within(editor).queryByRole('button', { name: '移除 2' })).toBeNull()
      const add = (key: string): void => {
        fireEvent.click(within(editor).getByRole('button', { name: '添加' }))
        const names = within(editor).getAllByLabelText(/^名称 /)
        fireEvent.change(names.at(-1)!, { target: { value: key } })
      }
      add('base_url')
      await act(async () => { fireEvent.click(within(editor).getByRole('button', { name: '保存' })) })
      expect(project.textContent).toContain('变量名 base_url 重复了')
      fireEvent.change(within(editor).getAllByLabelText(/^名称 /).at(-1)!, { target: { value: 'api_key' } })
      await act(async () => { fireEvent.click(within(editor).getByRole('button', { name: '保存' })) })
      expect(project.textContent).toContain('api_key 是保密变量，请换个名字')
      expect(ipc.calls.some(([cmd]) => cmd === 'rest_store_apply')).toBe(false)
    } finally { setLanguage('en', { remember: false }) }
  })

  it('an environment whose name is not one plain word (测试) lands on its site and is listed in Settings under its name', async () => {
    useAppStore.setState({ grpcWebEnvironments: [{ id: 't', name: '测试', site: 'HOME', color: 'green', variables: [{ key: 'URL', value: 'https://test.home' }] } as never], grpcEnvironments: [], sdkEnvironments: [] })
    ipc.handlers.set('site_env_land', ({ site, env: name }) => {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(String(name))) throw new Error('Environment must be 1-32 letters, digits')
      const target = sites.find((one) => one.key === site)!
      if (!target.environments.some((one) => one.env === name)) target.environments.push(env(String(name)))
      return answer()
    })
    window.location.hash = '#settings/sites/HOME/env__'
    render(<SettingsPage />)
    const row = await screen.findByTestId('env-HOME-env__')
    expect(row.textContent).toBe('env__测试')
    await waitFor(() => expect(screen.getByTestId('env-name').textContent).toBe('测试'))
    expect(within(screen.getByTestId('client-addresses')).getAllByText('https://test.home').length).toBeGreaterThan(0)
  })

  it('REST lists only the projects with variables here; 添加变量 opens the editor of one that has none', async () => {
    ipc.handlers.set('rest_store_load', () => ({
      projects: [{ id: 'proj1', name: 'Orders', createdAt: 1 }, { id: 'proj2', name: 'Billing', createdAt: 2 }, { id: 'proj3', name: 'Members', createdAt: 3 }],
      environments: [{ id: 'renv1', projectId: 'proj1', name: 'QAT', site: 'CP' }],
      variables: [{ id: 'v1', scope: 'env', scopeId: 'renv1', key: 'BASE', value: 'https://orders.cp-qat', isSecret: false, secretHandleId: null, updatedAt: 1 }],
    }))
    await act(async () => { await hydrateRestStore() })
    render(<SettingsPage />)
    const block = await screen.findByTestId('rest-block')
    expect(block.querySelector('h3')!.textContent).toBe('REST variables')
    expect(within(block).getByTestId('rest-project-proj1').textContent).toContain('https://orders.cp-qat')
    // The owner's rule: a project with no variables in this environment is not listed (and says nothing here).
    expect(within(block).queryByTestId('rest-project-proj2')).toBeNull()
    expect(block.textContent).not.toContain('Billing')
    expect(screen.getByTestId('env-summary').textContent).toContain('1 REST variables')
    // Two projects have none: 添加变量 asks which one.
    fireEvent.click(within(block).getByTestId('rest-add'))
    fireEvent.click(within(within(block).getByTestId('rest-choose')).getByRole('button', { name: /Which project/ }))
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Which project to add variables to', 'Billing', 'Members'])
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: 'Billing' })) })
    const billing = within(screen.getByTestId('rest-block')).getByTestId('rest-project-proj2')
    expect(within(billing).getByTestId('variables-editor')).toBeTruthy()
    // Cancelled with nothing saved: it is not listed again.
    fireEvent.click(within(billing).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('rest-project-proj2')).toBeNull()
    // Saved with a variable: listed from then on.
    fireEvent.click(within(screen.getByTestId('rest-block')).getByTestId('rest-add'))
    fireEvent.click(within(screen.getByTestId('rest-choose')).getByRole('button', { name: /Which project/ }))
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: 'Members' })) })
    const members = screen.getByTestId('rest-project-proj3')
    fireEvent.click(within(members).getByRole('button', { name: 'Add' }))
    fireEvent.change(within(members).getByLabelText('Name 1'), { target: { value: 'BASE' } })
    fireEvent.change(within(members).getByLabelText('Value 1'), { target: { value: 'https://members.cp-qat' } })
    await act(async () => { fireEvent.click(within(members).getByRole('button', { name: 'Save' })) })
    await waitFor(() => expect(screen.getByTestId('rest-project-proj3').textContent).toContain('https://members.cp-qat'))
  })

  it('with REST projects but no variable in this environment, one line says so and 添加变量 goes straight to the only project', async () => {
    ipc.handlers.set('rest_store_load', () => ({ projects: [{ id: 'proj1', name: 'Orders', createdAt: 1 }], environments: [], variables: [] }))
    await act(async () => { await hydrateRestStore() })
    render(<SettingsPage />)
    const block = await screen.findByTestId('rest-block')
    expect(within(block).getByTestId('rest-none-here').textContent).toBe('This environment has no REST variables yet.')
    expect(within(block).queryByTestId('rest-empty')).toBeNull()
    fireEvent.click(within(block).getByTestId('rest-add'))
    expect(within(screen.getByTestId('rest-project-proj1')).getByTestId('variables-editor')).toBeTruthy()
    expect(screen.queryByTestId('rest-choose')).toBeNull()
  })

  it('with no REST project, the empty REST block links to REST', async () => {
    render(<SettingsPage />)
    const empty = await screen.findByTestId('rest-empty')
    expect(within(empty).getByRole('link', { name: 'Open REST…' }).getAttribute('href')).toBe('#rest')
  })

  it('a double click on 确认删除 deletes once: both buttons wait while it runs', async () => {
    let finish: (() => void) | undefined
    ipc.handlers.set('site_env_delete', ({ site, env: name }) => new Promise((resolve) => {
      finish = () => { const target = sites.find((one) => one.key === site)!; target.environments = target.environments.filter((one) => one.env !== name); resolve(answer()) }
    }))
    render(<SettingsPage />)
    await screen.findByTestId('env-menu')
    openMenu('env-menu')
    fireEvent.click(screen.getByTestId('env-menu-delete'))
    const confirm = screen.getByTestId('confirm-delete') as HTMLButtonElement
    await act(async () => { fireEvent.click(confirm) })
    await act(async () => { fireEvent.click(confirm) })
    expect(ipc.calls.filter(([cmd]) => cmd === 'site_env_delete')).toHaveLength(1)
    expect(confirm.disabled).toBe(true)
    expect((within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { finish!() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.queryByTestId('settings-error')).toBeNull()
  })

  it('binds and unbinds a Pulsar through sites_pulsar_bind; an unchecked one is grey and says so', async () => {
    window.location.hash = '#settings/sites/CP/UAT'
    ipc.handlers.set('broker_list_connections', () => [
      { id: 'p1', name: 'FPMS main', brokerUrl: 'pulsar+ssl://pulsar.cp-qat:6651', lastStatus: 'ok', readOnly: false, secretHandleId: 'h', produceSecretHandleId: null },
      { id: 'p2', name: 'Spare', brokerUrl: 'pulsar://spare:6650', readOnly: true, secretHandleId: 'h2', produceSecretHandleId: null },
    ])
    render(<SettingsPage />)
    const block = await screen.findByTestId('pulsar-block')
    expect(within(block).getByTestId('pulsar-none').textContent).toContain('No Pulsar is bound to this environment yet')
    fireEvent.click(within(block).getByRole('button', { name: 'Bind connection' }))
    fireEvent.click(within(block).getByRole('button', { name: /Pulsar to bind/ }))
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: /Spare/ })) })
    expect(ipc.calls.filter(([cmd]) => cmd === 'sites_pulsar_bind').at(-1)![1]).toEqual({ connectionId: 'p2', site: 'CP', env: 'UAT' })
    await waitFor(() => expect(screen.getByTestId('pulsar-block').textContent).toContain('Spare'))
    expect(screen.getByTestId('pulsar-block').textContent).toContain('Read only')
    expect(screen.getByTestId('pulsar-block').textContent).toContain('Not checked')
    expect(within(screen.getByTestId('pulsar-row-p2')).getByText('Not checked').getAttribute('data-tone')).toBe('neutral')
    await act(async () => { fireEvent.click(within(screen.getByTestId('pulsar-block')).getByRole('button', { name: 'Unbind' })) })
    expect(ipc.calls.filter(([cmd]) => cmd === 'sites_pulsar_bind').at(-1)![1]).toEqual({ connectionId: 'p2', site: null, env: null })
  })

  it('a bound Pulsar that answered is green and says Connected', async () => {
    render(<SettingsPage />)
    const block = await screen.findByTestId('pulsar-block')
    await waitFor(() => expect(within(block).getByText('Connected').getAttribute('data-tone')).toBe('ok'))
    // A connection that answered is watched: its dot rings.
    expect(within(block).getByText('Connected').querySelector('.pg-ly-beacon')).toBeTruthy()
  })

  it('the alert links to what fixes it: credentials for Vault / Argo CD, the Pulsar\'s settings (address and token) for a Pulsar problem', async () => {
    const view = render(<SettingsPage />)
    expect((await within(await screen.findByTestId('site-env-alert')).findByRole('link')).getAttribute('href')).toBe('#settings/connections/argocd/CP/QAT')
    view.unmount()
    resetSitesForTests()
    sites[2]!.environments[0]!.argoStatus = null
    ipc.handlers.set('broker_list_connections', () => [{ id: 'p1', name: 'FPMS main', brokerUrl: 'pulsar+ssl://pulsar.cp-qat:6651', lastStatus: 'unreachable', readOnly: false, secretHandleId: 'h', produceSecretHandleId: null }])
    render(<SettingsPage />)
    await waitFor(() => expect(within(screen.getByTestId('site-env-alert')).getByRole('link').getAttribute('href')).toBe('#broker/pulsar/p1/settings'))
  })

  it('following the alert link opens that connection in 连接与凭据: its form, in view, started from what is stored', async () => {
    const scrolled = vi.fn()
    Element.prototype.scrollIntoView = scrolled
    render(<SettingsPage />)
    const link = await within(await screen.findByTestId('site-env-alert')).findByRole('link')
    await act(async () => { window.location.hash = link.getAttribute('href')!; window.dispatchEvent(new HashChangeEvent('hashchange')) })
    const form = await screen.findByTestId('creds-argocd-CP-QAT-form')
    expect((within(form).getByLabelText('Address') as HTMLInputElement).value).toBe('http://argo.cp-qat')
    expect((within(form).getByLabelText('User name') as HTMLInputElement).value).toBe('admin')
    expect(scrolled).toHaveBeenCalled()
    // Only that one opens.
    expect(screen.queryByTestId('creds-vault-CP-QAT-form')).toBeNull()
  })

  it('the alert link says what fixes that problem: the address when unreachable, the network check when it did not answer', async () => {
    sites[2]!.environments[0]!.argoStatus = { status: 'unreachable', checkedAt: 1 }
    const view = render(<SettingsPage />)
    const link = await within(await screen.findByTestId('site-env-alert')).findByRole('link')
    expect(link.textContent).toBe('Check the address')
    expect(link.getAttribute('href')).toBe('#settings/connections/argocd/CP/QAT')
    view.unmount()
    resetSitesForTests()
    sites[2]!.environments[0]!.argoStatus = { status: 'sase_off', checkedAt: 1 }
    render(<SettingsPage />)
    const sase = await within(await screen.findByTestId('site-env-alert')).findByRole('link')
    expect(sase.textContent).toBe('See the network check')
    expect(sase.getAttribute('href')).toBe('#settings/sase')
  })

  it('a check that failed for no named reason does not blame the address: its link just opens 连接与凭据', async () => {
    sites[2]!.environments[0]!.argoStatus = { status: 'error', checkedAt: 1 }
    render(<SettingsPage />)
    const link = await within(await screen.findByTestId('site-env-alert')).findByRole('link')
    expect(screen.getByTestId('site-env-alert').textContent).toContain('failed. Try again later.')
    expect(link.textContent).toBe('Open Connections & credentials')
    expect(link.getAttribute('href')).toBe('#settings/connections/argocd/CP/QAT')
  })

  it('“N more to fix” lists every other problem, each with its own link', async () => {
    sites[2]!.environments[0]!.vaultStatus = { status: 'unreachable', checkedAt: 1 }
    render(<SettingsPage />)
    const alert = await screen.findByTestId('site-env-alert')
    const more = within(alert).getByTestId('site-env-alert-more')
    expect(more.querySelector('summary')!.textContent).toBe('1 more to fix.')
    expect(more.textContent).toContain('Vault')
    const links = within(more).getAllByRole('link')
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([['Check the address', '#settings/connections/vault/CP/QAT']])
  })

  it('a long value is shown whole: it wraps onto more lines, nothing is cut with an ellipsis', async () => {
    render(<SettingsPage />)
    const block = await screen.findByTestId('pulsar-block')
    const address = await within(block).findByText('pulsar+ssl://pulsar.cp-qat:6651')
    expect(address.className).toContain('break-all')
    expect(address.className).not.toContain('truncate')
    const url = within(screen.getByTestId('client-address-URL')).getByText('https://cp-qat')
    expect(url.className).toContain('break-all')
    expect(url.className).not.toContain('truncate')
  })
})


describe('Settings › 连接与凭据: addresses and states that could not be read', () => {
  it('saving one address confirms only that system; the other address is posted as it is, unconfirmed', async () => {
    render(<SettingsPage />)
    await openConnections()
    // Saving the address as it is confirms it (its credential follows it).
    await save(await edit('argocd-CP-QAT'))
    expect(sent('site_env_upsert').at(-1)).toEqual({
      input: { site: 'CP', env: 'QAT', previousEnv: null, vaultUrl: 'http://vault.cp-qat', argoUrl: 'http://argo.cp-qat' },
      confirmed: ['argocd'],
    })
  })

  it('取消 and Esc always close a form, also one with nothing set up yet, and write nothing', async () => {
    ipc.handlers.set('ops_credential_status', () => ({ set: false, username: null, kind: null, secret: null }))
    render(<SettingsPage />)
    await openConnections()
    let form = await add('jenkins')
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('creds-jenkins-form')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('creds-jenkins-add'))
    form = await add('jenkins')
    fireEvent.keyDown(within(form).getByLabelText('Address'), { key: 'Escape' })
    expect(screen.queryByTestId('creds-jenkins-form')).toBeNull()
    form = await add('vault-NP-UAT')
    type(form, 'Address', 'https://typed-then-dropped')
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('creds-vault-NP-UAT-form')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('creds-vault-NP-UAT-add'))
    // Opened again, the form does not remember what was dropped.
    expect((within(await add('vault-NP-UAT')).getByLabelText('Address') as HTMLInputElement).value).toBe('')
    expect(ipc.calls.some(([cmd]) => cmd === 'site_env_upsert' || cmd === 'jenkins_url_set' || cmd === 'ops_credential_set')).toBe(false)
  })

  it('a Jenkins address that could not be read is said, with 重试, never shown as no address', async () => {
    let failing = true
    ipc.handlers.set('jenkins_url_get', () => { if (failing) throw new Error('database is locked'); return 'http://jenkins.example' })
    render(<SettingsPage />)
    await openConnections()
    const failed = await screen.findByTestId('jenkins-address-failed')
    expect(failed.textContent).toContain('Could not read the address')
    // No form to type an address into: saving there would replace the one that could not be read.
    expect(screen.queryByTestId('creds-jenkins')).toBeNull()
    expect(screen.queryByTestId('creds-jenkins-add')).toBeNull()
    failing = false
    await act(async () => { fireEvent.click(within(failed).getByRole('button', { name: 'Retry' })) })
    await waitFor(() => expect(screen.getByTestId('creds-jenkins-address').textContent).toContain('http://jenkins.example'))
    expect(screen.queryByTestId('jenkins-address-failed')).toBeNull()
  })

  it('a credential left after its address was removed stays visible and can be cleared, and the panel says where it would go', async () => {
    let set = true
    ipc.handlers.set('ops_credential_status', ({ system, site, env: name }) => (set && system === 'vault' && site === 'NP' && name === 'UAT'
      ? { set: true, username: null, kind: 'token', secret: 'hvs.left-behind' } : { set: false, username: null, kind: null, secret: null }))
    ipc.handlers.set('ops_credential_clear', () => { set = false; return null })
    render(<SettingsPage />)
    await openConnections()
    await panelOf('vault-NP-UAT')
    expect(stateOf('vault-NP-UAT')).toBe('Credential saved, no address')
    expect(screen.getByTestId('creds-vault-NP-UAT-orphan').textContent).toContain('it will be sent there')
    expect(screen.getByTestId('creds-vault-NP-UAT-secret').textContent).toContain('hvs.left-behind')
    // Its neighbour has nothing: one button.
    expect(screen.getByTestId('creds-vault-NP-QAT-add')).toBeTruthy()
    fireEvent.click(within(await edit('vault-NP-UAT')).getByRole('button', { name: 'Clear credential' }))
    await act(async () => { fireEvent.click(screen.getByTestId('creds-clear-confirm')) })
    expect(sent('ops_credential_clear').at(-1)).toEqual({ system: 'vault', site: 'NP', env: 'UAT' })
    // Nothing is left there: the panel is the one button again, and focus is on it, not lost to the page.
    const button = await screen.findByTestId('creds-vault-NP-UAT-add')
    expect(screen.queryByTestId('creds-vault-NP-UAT-orphan')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(button))
  })

  it('a Jenkins account shows its user name, and names its secret by the kind that was saved', async () => {
    ipc.handlers.set('jenkins_url_get', () => 'https://jenkins.example')
    ipc.handlers.set('ops_credential_status', () => ({ set: true, username: 'alice', kind: 'password', secret: 'pw-alice' }))
    render(<SettingsPage />)
    await openConnections()
    await panelOf('jenkins')
    expect(screen.getByTestId('creds-jenkins-username').textContent).toContain('alice')
    expect(screen.getByTestId('creds-jenkins-secret').textContent).toBe('Passwordpw-alice')
    // The form offers the two kinds, starting on the stored one; the field follows the choice.
    const form = await edit('jenkins')
    const kinds = within(form).getByRole('radiogroup', { name: 'Kind' })
    expect(within(kinds).getByRole('radio', { name: 'Password' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(within(kinds).getByRole('radio', { name: 'API token' }))
    expect((within(form).getByLabelText('API token') as HTMLInputElement).value).toBe('pw-alice')
  })

  it('Grafana takes a user name and password as well as a token, and names its secret by the kind', async () => {
    ipc.handlers.set('grafana_url_get', () => 'https://grafana.example')
    ipc.handlers.set('grafana_url_set', ({ url }) => url)
    ipc.handlers.set('ops_credential_status', ({ system }) => system === 'grafana' ? { set: true, username: null, kind: 'token', secret: 'glsa-kept' } : { set: false, username: null, kind: null, secret: null })
    ipc.handlers.set('ops_credential_set', ({ username, secret }) => ({ set: true, username, kind: 'password', secret }))
    render(<SettingsPage />)
    await openConnections()
    await panelOf('grafana')
    expect(screen.queryByTestId('creds-grafana-username')).toBeNull()
    expect(screen.getByTestId('creds-grafana-secret').textContent).toBe('Tokenglsa-kept')
    const form = await edit('grafana')
    expect(within(form).queryByLabelText('User name')).toBeNull()
    fireEvent.click(within(within(form).getByRole('radiogroup', { name: 'Kind' })).getByRole('radio', { name: 'Password' }))
    type(form, 'Password', 'pw-1')
    // A password without its user name cannot be saved.
    expect((within(form).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    type(form, 'User name', 'admin')
    await save(form)
    expect(sent('ops_credential_set')).toEqual([{ system: 'grafana', site: null, env: null, username: 'admin', secret: 'pw-1', kind: 'password', expectedAddress: 'https://grafana.example' }])
  })

  it('after 清除凭据, focus goes back to 修改, not to the page', async () => {
    let set = true
    ipc.handlers.set('ops_credential_status', () => ({ set, username: null, kind: set ? 'token' : null, secret: set ? 'hvs.kept' : null }))
    ipc.handlers.set('ops_credential_clear', () => { set = false; return null })
    render(<SettingsPage />)
    await openConnections()
    const panel = await panelOf('vault-CP-QAT')
    fireEvent.click(within(await edit('vault-CP-QAT')).getByRole('button', { name: 'Clear credential' }))
    await act(async () => { fireEvent.click(screen.getByTestId('creds-clear-confirm')) })
    await waitFor(() => expect(stateOf('vault-CP-QAT')).toBe('Token missing'))
    expect(screen.queryByTestId('creds-vault-CP-QAT-form')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(within(panel).getByRole('button', { name: 'Edit' })))
  })
})
