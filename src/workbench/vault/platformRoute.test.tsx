// Settings › 连接与凭据: how a place reaches its Vault and Argo CD (直连 / 经过平台), on a stand-in of Rust's commands:
// the row in each panel, the names under the pair, the 平台环境 picker, a place with no direct connection, and the scene
// that draws the environment pointed at. What goes which way is the file Rust writes from its own table
// (src/test/capability-fixtures); addresses and secrets are made up.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Args = Record<string, unknown>
type Heard = [string, (event: { payload: unknown }) => void]
const ipc = vi.hoisted(() => ({ calls: [] as Array<[string, Args]>, handlers: new Map<string, (args: Args) => unknown>(), heard: [] as Heard[] }))
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
  invoke: vi.fn(async (cmd: string, args: Args = {}) => {
    ipc.calls.push([cmd, args])
    const handler = ipc.handlers.get(cmd)
    if (handler) return handler(args)
    if (cmd === 'db_list_app_values') return {}
    if (cmd.startsWith('db_')) return null
    throw new Error(`no stand-in for ${cmd}`)
  }),
}))
// Rust's events: each listener is kept until it stops listening (`tell` plays one to all of them).
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: Heard[1]) => { const one: Heard = [name, handler]; ipc.heard.push(one); return () => { ipc.heard.splice(ipc.heard.indexOf(one), 1) } }),
}))

import { capabilitiesAt, PLACES } from '@/test/capability-fixtures'
import { expectPinnedIn, pinLook } from '@/test/pinned'
import { dismissNotice, noticesNow } from '../components/page'
import { en } from '../lib/i18n/en'
import { zh } from '../lib/i18n/zh'
import { resetSitesForTests, type PlatformLink, type Site, type SiteEnv } from '../sites/sitesApi'
import { OpsCredentials } from './OpsCredentials'
import type { Capabilities, PlatformMe, PlatformState, TokenState } from './opsApi'
import { capId, groupOf, groupsOf } from './PlatformRoute'

const QAT: PlatformLink = { site: 'alpha', project: 'alpha-shop', env: 'qat' }
const UAT: PlatformLink = { site: 'alpha', project: 'alpha-shop', env: 'uat' }
const CHECKED_AT = 1_766_000_000_000
const OK = { status: 'ok', checkedAt: CHECKED_AT } as const
const env = (name: string, patch: Partial<SiteEnv> = {}): SiteEnv => ({
  env: name, vaultUrl: `https://vault-${name.toLowerCase()}.example.net`, argoUrl: `https://argocd-${name.toLowerCase()}.example.net`, pulsars: [],
  vaultStatus: OK, argoStatus: OK, platform: null, vaultRoute: 'direct', argoRoute: 'direct', ...patch,
})
const NO_DIRECT = { vaultUrl: null, argoUrl: null, vaultStatus: null, argoStatus: null }
// What Rust's ops_capabilities adds at a linked place where a system newly sent 经过平台 would be refused
// (`linkRefused`: ops/platform/mod.rs `link_refused`, set_route's refusal said short beside the switch it hides).
const UNLISTED = { code: 'PLATFORM_ENV_UNLISTED', retryable: false,
  message_zh: '这个平台令牌没有列出 alpha / alpha-shop / qat：点这个环境右上角的平台环境，换一个',
  message_en: 'This platform token does not list alpha / alpha-shop / qat: pick another platform environment at the top right of this environment' }
const UNREAD = { code: 'PLATFORM_UNREAD', retryable: true,
  message_zh: '还没有读到这个平台令牌能做什么：请到 设置 › 连接与凭据 › 平台 点 测试连接',
  message_en: 'Penguin has not read yet what this platform token may do: press Test connection in Settings › Connections and credentials › Platform' }
const usable = (link: PlatformLink, features: string[]) => ({ ...link, features, usable: features.length > 0 })
const me = (patch: Partial<PlatformMe> = {}): PlatformMe => ({
  expiresAt: '2027-01-20T06:05:42Z', daysLeft: 29, hoursLeft: 701, state: 'valid',
  systems: [{ system: 'argocd', canView: true, canChange: true }, { system: 'vault', canView: true, canChange: true }],
  environments: [usable(QAT, ['argocd_read', 'vault_read']), usable(UAT, ['argocd_read']), usable({ site: 'alpha', project: 'alpha-pay', env: 'qat' }, [])],
  ...patch,
})

/** What Rust keeps. `platform` null: no platform saved. `token`: what the saved token may do (the case Rust answers
 *  `ops_capabilities` with). */
let sites: Site[]
let address: string | null
let platform: PlatformMe | null
let token: 'full' | 'viewOnly' | 'expired' | 'rejected'

const sent = (command: string): Args[] => ipc.calls.filter(([cmd]) => cmd === command).map(([, args]) => args)
const said = (): string[] => noticesNow().map((notice) => notice.text)
const envOf = (site: string, name: string): SiteEnv => sites.find((one) => one.key === site)!.environments.find((one) => one.env === name)!
/** Rust's state of the saved token: what the platform said of it, else the kept /me by the clock. */
const tokenNow = (): TokenState => (platform === null ? 'none' : token === 'expired' || token === 'rejected' ? token : platform.state)
const state = (): PlatformState => ({ address, tokenSaved: platform !== null, token: tokenNow(), me: platform, checkedAt: platform ? CHECKED_AT : null, error: null, status: platform ? OK : null,
  routed: sites.some((site) => site.environments.some((one) => one.vaultRoute === 'platform' || one.argoRoute === 'platform')) })
/** Rust says the token's state changed (`platform-token`), to everything listening. */
const tell = async (): Promise<void> => {
  await act(async () => { for (const [name, handler] of [...ipc.heard]) if (name === 'platform-token') handler({ payload: { token: tokenNow() } }) })
}

beforeEach(() => {
  ipc.handlers.clear()
  ipc.calls.length = 0
  ipc.heard.length = 0
  resetSitesForTests()
  dismissNotice()
  window.location.hash = '#settings/connections'
  address = 'https://platform.example.net'
  platform = me()
  token = 'full'
  sites = [
    // Linked, Vault direct and Argo CD through the platform; not linked; linked with no direct connection.
    { key: 'SA', environments: [env('QAT', { platform: QAT, argoRoute: 'platform' }), env('UAT'), env('PRE', { ...NO_DIRECT, platform: UAT, vaultRoute: 'platform', argoRoute: 'platform' })] },
    // Not linked, nothing saved.
    { key: 'SB', environments: [env('QAT', NO_DIRECT)] },
  ]
  ipc.handlers.set('sites_list', () => sites)
  ipc.handlers.set('jenkins_url_get', () => null)
  ipc.handlers.set('grafana_url_get', () => null)
  ipc.handlers.set('sls_settings_get', () => null)
  ipc.handlers.set('platform_state', () => state())
  ipc.handlers.set('ops_credential_status', ({ system, site, env: name }) => {
    const set = system === 'platform' ? platform !== null : (system === 'vault' || system === 'argocd') && envOf(String(site), String(name))[system === 'vault' ? 'vaultUrl' : 'argoUrl'] !== null
    return set ? { set: true, username: system === 'argocd' ? 'admin' : null, kind: system === 'argocd' ? 'password' : 'token', secret: `fake-${String(system)}-0000` } : { set: false, username: null, kind: null, secret: null }
  })
  ipc.handlers.set('ops_capabilities', ({ site, env: name }) => capabilitiesAt(String(site), envOf(String(site), String(name)), token))
  ipc.handlers.set('platform_route_set', ({ site, env: name, link, vaultRoute, argoRoute }) => {
    Object.assign(envOf(String(site), String(name)), { platform: link, vaultRoute, argoRoute })
    sites = structuredClone(sites)
    return sites
  })
  // As Rust: clearing the platform token takes every place back to direct, linked to nothing.
  ipc.handlers.set('ops_credential_clear', () => {
    platform = null
    sites = sites.map((site) => ({ ...site, environments: site.environments.map((one) => ({ ...one, platform: null, vaultRoute: 'direct', argoRoute: 'direct' })) }))
    return null
  })
})
afterEach(() => { vi.useRealTimers(); delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView })

/** The page with its places read and, where the platform is saved, what goes which way asked. */
const open = async (): Promise<void> => {
  render(<OpsCredentials />)
  await screen.findByTestId('creds-grid')
  if (platform !== null) await screen.findByTestId('creds-route-vault-SA-QAT')
}
const row = (system: string, place: string): HTMLElement => screen.getByTestId(`creds-route-${system}-${place}`)
const caption = (system: string, place: string): string | null => screen.getByTestId(`creds-route-${system}-${place}-caption`).textContent
const blocks = (system: string, place: string): string[] => [...row(system, place).querySelectorAll('.pg-rt-blocks > i')].map((block) => block.getAttribute('data-group')!)
const way = (system: string, place: string): string => within(within(row(system, place)).getByRole('radiogroup', { name: 'How it connects' })).getByRole('radio', { checked: true }).textContent!
const turn = async (system: string, place: string, to: 'Direct' | 'Through platform'): Promise<void> => {
  await act(async () => { fireEvent.click(within(row(system, place)).getByRole('radio', { name: to })) })
}
const scene = (part = ''): HTMLElement => screen.getByTestId(`creds-scene${part}`)
/** Rust answers `why` as `linkRefused` at every linked place. */
const refusing = (why: object): void => {
  ipc.handlers.set('ops_capabilities', ({ site, env: name }) => {
    const at = envOf(String(site), String(name))
    return { ...capabilitiesAt(String(site), at, token), ...(at.platform ? { linkRefused: why } : {}) }
  })
}
const count = (group: string, groups: string[]): number => groups.filter((one) => one === group).length

describe('the operations Rust lists and the catalogs', () => {
  it('every operation of Rust\'s table has a name in both languages, and the catalogs name nothing else', () => {
    const ids = [...PLACES.direct.argocd.rows, ...PLACES.direct.vault.rows].map(capId).sort()
    expect(ids).toHaveLength(30)
    for (const catalog of [en, zh]) expect(Object.keys(catalog).filter((name) => name.startsWith('ops.cap.')).map((name) => name.slice('ops.cap.'.length)).sort()).toEqual(ids)
    // Every case lists the same operations: only their way differs.
    for (const place of Object.values(PLACES)) expect([...place.argocd.rows, ...place.vault.rows].map(capId).sort()).toEqual(ids)
  })

  it('an operation stands where Rust\'s row says: its way, or the reason it has none', () => {
    const row = (via: 'platform' | 'direct' | 'none', code?: string) => ({ op: 'x', of: 'any' as const, platform: true, via, ...(code ? { why: { code, message_zh: '', message_en: '', retryable: false } } : {}) })
    expect([row('platform'), row('direct'), row('none', 'NO_DIRECT'), row('none', 'PLATFORM_NOT_ALLOWED'), row('none', 'PLATFORM_TOKEN_EXPIRED'), row('none', 'PLATFORM_UNREAD'), row('none')].map(groupOf))
      .toEqual(['platform', 'direct', 'no_direct', 'denied', 'stopped', 'stopped', 'stopped'])
    // Drawn and said in one order, whatever order Rust lists them in; a group with nothing in it is left out.
    expect(groupsOf(PLACES.viewOnly.vault).map(({ group, rows }) => [group, rows.length])).toEqual([['platform', 6], ['denied', 1], ['no_direct', 5]])
    expect(groupsOf(PLACES.direct.vault).map(({ group }) => group)).toEqual(['direct'])
  })
})

describe('Settings › 连接与凭据: no platform saved', () => {
  it('every panel is as it was: no switch, no 平台环境 to choose, and nothing asked about ways', async () => {
    address = null
    platform = null
    sites = [{ key: 'SA', environments: [env('QAT'), env('UAT', NO_DIRECT)] }]
    await open()
    await waitFor(() => expect(screen.getByTestId('creds-vault-SA-QAT-state').textContent).toBe('Connected'))
    expect(document.querySelector('[data-testid^="creds-route-"]')).toBeNull()
    expect(document.querySelector('[data-testid^="creds-link-"]')).toBeNull()
    expect(screen.getByTestId('creds-vault-SA-UAT-add').textContent).toBe('Add Vault')
    expect(sent('ops_capabilities')).toEqual([])
    // The scene draws the first environment, with the 平台 node only outlined.
    expect(scene('-place').textContent).toContain('SA / QAT')
    expect(scene('-place').textContent).not.toContain('No platform environment linked')
    expect(scene('-hub').textContent).toBe('PlatformNot added')
    expect(scene('-hub').hasAttribute('data-saved')).toBe(false)
    expect(scene().querySelector('[data-line="feed"]')).toBeNull()
    expect(scene('-vault').textContent).toBe('VaultConnected')
    expect(scene('-vault-direct').textContent).toBe('Direct')
  })
})

describe('Settings › 连接与凭据: the row that says and chooses a system\'s way', () => {
  it('a linked place says each system\'s way, a block per operation and how many go which way, all from Rust\'s answer', async () => {
    await open()
    expect(sent('ops_capabilities')).toEqual(expect.arrayContaining([{ site: 'SA', env: 'QAT' }, { site: 'SA', env: 'UAT' }, { site: 'SA', env: 'PRE' }]))
    expect(way('vault', 'SA-QAT')).toBe('Direct')
    expect(caption('vault', 'SA-QAT')).toBe('All 12 use direct')
    expect(blocks('vault', 'SA-QAT')).toEqual(Array(12).fill('direct'))
    expect(way('argocd', 'SA-QAT')).toBe('Through platform')
    expect(caption('argocd', 'SA-QAT')).toBe('9 through platform9 still direct')
    expect(blocks('argocd', 'SA-QAT')).toEqual([...Array(9).fill('platform'), ...Array(9).fill('direct')])
    // The panel's own word stays the direct connection's.
    expect(screen.getByTestId('creds-argocd-SA-QAT-state').textContent).toBe('Connected')
    expect(screen.getByTestId('creds-link-SA-QAT').textContent).toBe('alpha / alpha-shop / qat')
    // Every operation going one way: nothing to list.
    expect(screen.getByTestId('creds-route-vault-SA-QAT-meter').tagName).toBe('DIV')
    expect(screen.getByTestId('creds-route-argocd-SA-QAT-meter').getAttribute('aria-expanded')).toBe('false')
  })

  it('the switch saves the other way with the place\'s link, and the row then says what Rust answers for it', async () => {
    await open()
    await turn('vault', 'SA-QAT', 'Through platform')
    expect(sent('platform_route_set')).toEqual([{ site: 'SA', env: 'QAT', link: QAT, vaultRoute: 'platform', argoRoute: 'platform' }])
    await waitFor(() => expect(caption('vault', 'SA-QAT')).toBe('7 through platform5 still direct'))
    expect(way('vault', 'SA-QAT')).toBe('Through platform')
    await turn('argocd', 'SA-QAT', 'Direct')
    expect(sent('platform_route_set')[1]).toEqual({ site: 'SA', env: 'QAT', link: QAT, vaultRoute: 'platform', argoRoute: 'direct' })
    await waitFor(() => expect(caption('argocd', 'SA-QAT')).toBe('All 18 use direct'))
    // The way already taken, pressed again, saves nothing.
    await turn('argocd', 'SA-QAT', 'Direct')
    expect(sent('platform_route_set')).toHaveLength(2)
    expect(said()).toEqual([])
  })

  it('a save Rust refuses is said, and the switch stays where it was', async () => {
    ipc.handlers.set('platform_route_set', () => { throw { code: 'PLATFORM_ENV_UNLISTED', message_zh: '平台没有列出这个平台环境', message_en: 'The platform does not list this platform environment', retryable: false } })
    await open()
    await turn('vault', 'SA-QAT', 'Through platform')
    await waitFor(() => expect(said()).toEqual(['The platform does not list this platform environment']))
    expect(way('vault', 'SA-QAT')).toBe('Direct')
  })

  it('what Rust could not say is said in its place, with a retry that asks again', async () => {
    ipc.handlers.set('ops_capabilities', ({ env: name }) => {
      if (name === 'QAT') throw { code: 'UNREACHABLE', message_zh: '连不上平台', message_en: 'The platform cannot be reached', retryable: true }
      return capabilitiesAt('SA', envOf('SA', String(name)), token)
    })
    await open()
    const failed = screen.getByTestId('creds-route-argocd-SA-QAT-failed')
    expect(failed.textContent).toContain('The platform cannot be reached')
    expect(screen.queryByTestId('creds-route-argocd-SA-QAT-caption')).toBeNull()
    // The way is still the place's own, and can still be changed.
    expect(way('argocd', 'SA-QAT')).toBe('Through platform')
    expect(caption('vault', 'SA-UAT')).toBe('All 12 use direct')
    ipc.handlers.set('ops_capabilities', ({ site, env: name }) => capabilitiesAt(String(site), envOf(String(site), String(name)), token))
    await act(async () => { fireEvent.click(within(failed).getByRole('button', { name: 'Retry' })) })
    await waitFor(() => expect(caption('argocd', 'SA-QAT')).toBe('9 through platform9 still direct'))
  })
})

describe('Settings › 连接与凭据: the operations by name', () => {
  it('opens across the pair with every operation under where it stands, named by the catalogs; one open at a time', async () => {
    sites[0]!.environments[1] = env('UAT', { platform: UAT, vaultRoute: 'platform' })
    await open()
    expect(document.querySelector('[data-testid^="creds-details-"]')).toBeNull()
    fireEvent.click(screen.getByTestId('creds-route-argocd-SA-QAT-meter'))
    const details = screen.getByTestId('creds-details-SA-QAT')
    expect(within(details).getByRole('heading', { name: 'Argo CD · what goes where' })).toBeTruthy()
    expect(details.getAttribute('data-system')).toBe('argocd')
    expect(screen.getByTestId('creds-route-argocd-SA-QAT-meter').getAttribute('aria-expanded')).toBe('true')
    const names = (group: string): string[] => within(screen.getByTestId(`creds-details-SA-QAT-${group}`)).getAllByRole('listitem').map((item) => item.textContent!)
    expect(within(screen.getByTestId('creds-details-SA-QAT-platform')).getByRole('heading').textContent).toBe('Through platform')
    expect(names('platform')).toEqual(['App list', 'App status', 'Pod', 'Workload status', 'History', 'Manifests of workloads and pods', 'Events of workloads and pods', 'Logs', 'Restart Deployment'])
    expect(within(screen.getByTestId('creds-details-SA-QAT-direct')).getByRole('heading').textContent).toBe('Still direct')
    // The kinds are Rust's: the catalog only places them in the sentence.
    expect(names('direct')).toEqual(['Manifests of other resources', 'Events of other resources', 'Restart other kinds', 'Diff', 'Resource links', 'Sync', 'Sync one resource', 'Roll back', 'Restart one pod'])
    // It sits under the pair, not inside a panel.
    expect(details.parentElement).toBe(screen.getByTestId('creds-row-SA-QAT'))
    expect(screen.getByTestId('creds-argocd-SA-QAT').contains(details)).toBe(false)
    // Another system's opens instead.
    fireEvent.click(screen.getByTestId('creds-route-vault-SA-UAT-meter'))
    expect(screen.queryByTestId('creds-details-SA-QAT')).toBeNull()
    expect(within(screen.getByTestId('creds-details-SA-UAT')).getByRole('heading', { name: 'Vault · what goes where' })).toBeTruthy()
    expect(within(screen.getByTestId('creds-details-SA-UAT-platform')).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Mounts', 'Browse', 'Read values', 'Give values to the AI', 'Versions', 'Compare with another place', 'Create'])
    // Pressed again it closes.
    fireEvent.click(screen.getByTestId('creds-route-vault-SA-UAT-meter'))
    expect(document.querySelector('[data-testid^="creds-details-"]')).toBeNull()
  })

  it('the two panels of a pair stay one height: a grid of two that stretch, with the names outside it', async () => {
    await open()
    fireEvent.click(screen.getByTestId('creds-route-argocd-SA-QAT-meter'))
    const grid = screen.getByTestId('creds-row-SA-QAT').querySelector('.grid')!
    expect(grid.className).toContain('grid-cols-2')
    expect([...grid.children].map((cell) => (cell.firstElementChild as HTMLElement).className.split(' ').includes('h-full'))).toEqual([true, true])
    expect(grid.contains(screen.getByTestId('creds-details-SA-QAT'))).toBe(false)
  })
})

describe('Settings › 连接与凭据: choosing a 平台环境', () => {
  it('a place not linked yet offers the choice; 经过平台 asks which one first, and the pick links and takes the way in one save', async () => {
    await open()
    expect(screen.getByTestId('creds-link-SA-UAT').textContent).toBe('Choose a platform environment')
    expect(way('argocd', 'SA-UAT')).toBe('Direct')
    expect(caption('argocd', 'SA-UAT')).toBe('All 18 use direct')
    await turn('argocd', 'SA-UAT', 'Through platform')
    const dialog = screen.getByRole('dialog', { name: 'Choose a platform environment' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.hasAttribute('data-pg-popup')).toBe(true)
    expect(dialog.textContent).toContain('Choose one for SA / UAT; Penguin never guesses')
    // Nothing is saved, and nothing is chosen, before the owner picks.
    expect(sent('platform_route_set')).toEqual([])
    expect(within(dialog).queryByRole('button', { pressed: true })).toBeNull()
    // What /me listed, as it listed it; one the token may use nowhere is no choice.
    expect(within(dialog).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['alpha / alpha-shop / qatView Argo CDRead secrets', 'alpha / alpha-shop / uatView Argo CD', 'alpha / alpha-pay / qatNo access'])
    expect(within(dialog).queryByRole('button', { name: /alpha-pay/ })).toBeNull()
    expect(within(dialog).queryByRole('button', { name: 'Link no platform environment' })).toBeNull()
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: /alpha \/ alpha-shop \/ uat/ })) })
    expect(sent('platform_route_set')).toEqual([{ site: 'SA', env: 'UAT', link: UAT, vaultRoute: 'direct', argoRoute: 'platform' }])
    await waitFor(() => expect(said()).toEqual(['Linked to alpha / alpha-shop / uat']))
    await waitFor(() => expect(screen.getByTestId('creds-link-SA-UAT').textContent).toBe('alpha / alpha-shop / uat'))
    await waitFor(() => expect(caption('argocd', 'SA-UAT')).toBe('9 through platform9 still direct'))
    expect(way('vault', 'SA-UAT')).toBe('Direct')
  })

  it('the heading\'s button changes the link, keeping each system\'s way, or takes it away with both back to direct', async () => {
    await open()
    fireEvent.click(screen.getByTestId('creds-link-SA-QAT'))
    let dialog = screen.getByRole('dialog', { name: 'Choose a platform environment' })
    expect(within(dialog).getByRole('button', { pressed: true }).textContent).toContain('alpha / alpha-shop / qat')
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: /alpha \/ alpha-shop \/ uat/ })) })
    expect(sent('platform_route_set')).toEqual([{ site: 'SA', env: 'QAT', link: UAT, vaultRoute: 'direct', argoRoute: 'platform' }])
    await waitFor(() => expect(screen.getByTestId('creds-link-SA-QAT').textContent).toBe('alpha / alpha-shop / uat'))
    fireEvent.click(screen.getByTestId('creds-link-SA-QAT'))
    dialog = screen.getByRole('dialog', { name: 'Choose a platform environment' })
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Link no platform environment' })) })
    expect(sent('platform_route_set')[1]).toEqual({ site: 'SA', env: 'QAT', link: null, vaultRoute: 'direct', argoRoute: 'direct' })
    await waitFor(() => expect(said()).toContain('Link removed'))
    await waitFor(() => expect(screen.getByTestId('creds-link-SA-QAT').textContent).toBe('Choose a platform environment'))
    await waitFor(() => expect(caption('argocd', 'SA-QAT')).toBe('All 18 use direct'))
  })

  it('取消 closes it with nothing saved', async () => {
    await open()
    fireEvent.click(screen.getByTestId('creds-link-SA-UAT'))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(sent('platform_route_set')).toEqual([])
  })

  it('a place with nothing saved is linked with both systems through the platform: it is their only way', async () => {
    await open()
    // Not linked, no direct connection: the panel is the add button it always was.
    expect(screen.getByTestId('creds-vault-SB-QAT-add').textContent).toBe('Add Vault')
    expect(screen.queryByTestId('creds-route-vault-SB-QAT')).toBeNull()
    fireEvent.click(screen.getByTestId('creds-link-SB-QAT'))
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /alpha \/ alpha-shop \/ qat/ })) })
    expect(sent('platform_route_set')).toEqual([{ site: 'SB', env: 'QAT', link: QAT, vaultRoute: 'platform', argoRoute: 'platform' }])
    await waitFor(() => expect(caption('vault', 'SB-QAT')).toBe('7 through platform5 have no direct connection'))
  })

  it('a token whose /me was never read lists nothing: a linked place only says its link, no button that opens nothing', async () => {
    ipc.handlers.set('platform_state', () => ({ ...state(), me: null, checkedAt: null, error: { code: 'PLATFORM_TOKEN_REJECTED', message: 'Refused', retryable: false } }))
    render(<OpsCredentials />)
    const link = await screen.findByTestId('creds-link-SA-QAT')
    expect([link.tagName, link.textContent]).toEqual(['SPAN', 'alpha / alpha-shop / qat'])
    expect(within(link.parentElement!).queryByRole('button', { name: /alpha \/ alpha-shop \/ qat/ })).toBeNull()
    // A place not linked has nothing to choose from.
    expect(screen.queryByTestId('creds-link-SA-UAT')).toBeNull()
    fireEvent.click(link)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('a token whose /me was never read offers no 经过平台 switch Rust would refuse, only the way back to 直连', async () => {
    ipc.handlers.set('platform_state', () => ({ ...state(), me: null, checkedAt: null, error: { code: 'PLATFORM_TOKEN_REJECTED', message: 'Refused', retryable: false } }))
    refusing(UNREAD)
    render(<OpsCredentials />)
    // SA·QAT is linked: Vault on 直连, Argo CD 经过平台, both with a direct connection.
    await screen.findByTestId('creds-route-vault-SA-QAT')
    expect(within(row('vault', 'SA-QAT')).queryByRole('radiogroup')).toBeNull()
    expect(screen.getByTestId('creds-route-vault-SA-QAT-refused').textContent).toBe(`Through the platform cannot be chosen here. ${UNREAD.message_en}`)
    expect(screen.queryByTestId('creds-route-argocd-SA-QAT-refused')).toBeNull()
    expect(way('argocd', 'SA-QAT')).toBe('Through platform')
    await turn('argocd', 'SA-QAT', 'Direct')
    expect(sent('platform_route_set')).toEqual([{ site: 'SA', env: 'QAT', link: QAT, vaultRoute: 'direct', argoRoute: 'direct' }])
  })

  it('a kept /me that no longer lists the linked 平台环境 offers no 经过平台 switch Rust would refuse, and says why in Rust\'s words', async () => {
    // The token was changed for one with other 平台环境: SA·QAT stays linked to alpha / alpha-shop / qat.
    platform = me({ environments: [usable(UAT, ['argocd_read', 'vault_read'])] })
    refusing(UNLISTED)
    await open()
    expect(within(row('vault', 'SA-QAT')).queryByRole('radiogroup')).toBeNull()
    expect(screen.getByTestId('creds-route-vault-SA-QAT-refused').textContent).toBe(`Through the platform cannot be chosen here. ${UNLISTED.message_en}`)
    // Argo CD goes through the platform: going back to 直连 is never refused, so it is offered and sent.
    expect(screen.queryByTestId('creds-route-argocd-SA-QAT-refused')).toBeNull()
    await turn('argocd', 'SA-QAT', 'Direct')
    expect(sent('platform_route_set')).toEqual([{ site: 'SA', env: 'QAT', link: QAT, vaultRoute: 'direct', argoRoute: 'direct' }])
    // A place that is not linked is not refused: its switch opens the list to choose from.
    expect(screen.queryByTestId('creds-route-vault-SA-UAT-refused')).toBeNull()
    expect(within(row('vault', 'SA-UAT')).getByRole('radiogroup')).toBeTruthy()
  })

  it('with no 平台环境 the token may use, there is nothing to choose and no row for a place that is not linked', async () => {
    platform = me({ environments: [usable({ site: 'alpha', project: 'alpha-pay', env: 'qat' }, [])] })
    sites = [{ key: 'SA', environments: [env('QAT'), env('UAT', { platform: QAT, argoRoute: 'platform' })] }]
    render(<OpsCredentials />)
    await screen.findByTestId('creds-route-argocd-SA-UAT')
    expect(screen.queryByTestId('creds-link-SA-QAT')).toBeNull()
    expect(screen.queryByTestId('creds-route-vault-SA-QAT')).toBeNull()
    expect(sent('ops_capabilities')).toEqual([{ site: 'SA', env: 'UAT' }])
  })
})

describe('Settings › 连接与凭据: a place with no direct connection', () => {
  it('each panel says it goes through the platform, what that covers, and 「未添加直连」 with the button that adds one', async () => {
    await open()
    const vault = screen.getByTestId('creds-vault-SA-PRE')
    expect(screen.getByTestId('creds-vault-SA-PRE-state').textContent).toBe('Through platform')
    expect(caption('vault', 'SA-PRE')).toBe('7 through platform5 have no direct connection')
    expect(blocks('vault', 'SA-PRE')).toEqual([...Array(7).fill('platform'), ...Array(5).fill('no_direct')])
    expect(caption('argocd', 'SA-PRE')).toBe('9 through platform9 have no direct connection')
    expect(screen.getByTestId('creds-vault-SA-PRE-no-direct').textContent).toBe('No direct connection')
    // Nothing to switch back to, and no address or secret rows to show.
    expect(within(vault).queryByRole('radiogroup')).toBeNull()
    expect(screen.queryByTestId('creds-vault-SA-PRE-address')).toBeNull()
    // A token that may change things there: no notice.
    expect(screen.queryByTestId('creds-view-only-SA-PRE')).toBeNull()
    // The button is real: it opens the form the dashed one opens elsewhere.
    fireEvent.click(await screen.findByTestId('creds-vault-SA-PRE-add'))
    expect(screen.getByTestId('creds-vault-SA-PRE-form')).toBeTruthy()
    expect(screen.queryByTestId('creds-route-vault-SA-PRE')).toBeNull()
  })

  it('平台只给看 is said once for the place, with what the platform refuses apart from what needs a direct connection', async () => {
    token = 'viewOnly'
    await open()
    expect(screen.getAllByTestId('creds-view-only-SA-PRE')).toHaveLength(1)
    expect(screen.getByTestId('creds-view-only-SA-PRE').textContent).toBe('View only on the platform · Nothing can be created, changed or restarted. Secret values show as ******* and cannot be copied or compared.')
    // Only where everything that goes through the platform may only be viewed.
    expect(screen.queryByTestId('creds-view-only-SA-QAT')).toBeNull()
    expect(caption('vault', 'SA-PRE')).toBe('6 through platform1 not allowed by the platform5 have no direct connection')
    expect(count('denied', blocks('argocd', 'SA-PRE'))).toBe(1)
    // The scene says it of the place it draws: not of the first one, and of this one once anything in it is pressed.
    expect(screen.queryByTestId('creds-scene-view-only')).toBeNull()
    fireEvent.click(screen.getByTestId('creds-route-argocd-SA-PRE-meter'))
    expect(scene('-view-only').textContent).toBe('View only on the platform')
    const titles = [...screen.getByTestId('creds-details-SA-PRE').querySelectorAll('h5')].map((title) => title.textContent)
    expect(titles).toEqual(['Through platform', 'Not allowed by the platform', 'No direct connection'])
    expect(within(screen.getByTestId('creds-details-SA-PRE-denied')).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Restart Deployment'])
    // Each group takes its share of the names in width: the one-name group stays narrow beside the long ones.
    for (const group of ['platform', 'denied', 'no_direct']) {
      const box = screen.getByTestId(`creds-details-SA-PRE-${group}`)
      expect(box.style.flexGrow).toBe(String(within(box).getAllByRole('listitem').length))
    }
  })

  it('a system left on the direct way with no direct connection offers only the switch to the platform', async () => {
    sites[0]!.environments[2] = env('PRE', { ...NO_DIRECT, platform: UAT, argoRoute: 'platform' })
    await open()
    expect(way('vault', 'SA-PRE')).toBe('Direct')
    // Nothing goes the direct way there: no blocks and no count that would say so.
    expect(screen.queryByTestId('creds-route-vault-SA-PRE-caption')).toBeNull()
    expect(screen.queryByTestId('creds-vault-SA-PRE-state')).toBeNull()
    expect(screen.getByTestId('creds-vault-SA-PRE-no-direct')).toBeTruthy()
    await turn('vault', 'SA-PRE', 'Through platform')
    expect(sent('platform_route_set')).toEqual([{ site: 'SA', env: 'PRE', link: UAT, vaultRoute: 'platform', argoRoute: 'platform' }])
    await waitFor(() => expect(within(screen.getByTestId('creds-vault-SA-PRE')).queryByRole('radiogroup')).toBeNull())
  })
})

describe('Settings › 连接与凭据: the platform token ran out', () => {
  /** SA / QAT: Vault through the platform with its direct connection saved and connected, Argo CD through it with none. */
  const ranOut = (): void => {
    platform = me({ state: 'expired', daysLeft: 0, hoursLeft: 0 })
    sites = [{ key: 'SA', environments: [env('QAT', { argoUrl: null, argoStatus: null, platform: QAT, vaultRoute: 'platform', argoRoute: 'platform' })] }]
  }

  it('what went through the platform is counted as stopped, and the names say why in Rust\'s words, with 换令牌', async () => {
    token = 'expired'
    ranOut()
    await open()
    expect(caption('vault', 'SA-QAT')).toBe('7 stopped5 still direct')
    expect(count('stopped', blocks('vault', 'SA-QAT'))).toBe(7)
    expect(caption('argocd', 'SA-QAT')).toBe('9 stopped9 have no direct connection')
    fireEvent.click(screen.getByTestId('creds-route-vault-SA-QAT-meter'))
    const details = screen.getByTestId('creds-details-SA-QAT')
    expect(screen.getByTestId('creds-details-SA-QAT-why').textContent).toBe(`${PLACES.expired.vault.rows[0]!.why!.message_en}Replace token`)
    expect(screen.getByTestId('creds-details-SA-QAT-renew').getAttribute('href')).toBe('#settings/connections/platform')
    expect(within(details).getByRole('note')).toBe(screen.getByTestId('creds-details-SA-QAT-why'))
    expect(within(screen.getByTestId('creds-details-SA-QAT-stopped')).getByRole('heading').textContent).toBe('Stopped')
    // The scene: the 平台 node and its lines in the colour of a problem, with how many stopped.
    expect(scene('-hub').textContent).toBe('PlatformToken expired')
    expect(scene('-vault-platform').textContent).toBe('7 stopped')
    expect(scene().querySelector('[data-line="vault-platform"]')!.getAttribute('data-tone')).toBe('bad')
    expect(scene().querySelector('[data-line="feed"]')!.getAttribute('data-tone')).toBe('bad')
    expect(scene('-vault-direct').textContent).toBe('Direct: 5')
  })

  it('a system with its direct connection says only that is connected; one with none says the token stopped it, and the scene says 已停', async () => {
    token = 'expired'
    ranOut()
    await open()
    const vault = screen.getByTestId('creds-vault-SA-QAT-state')
    expect(vault.textContent).toBe('Direct: connected')
    expect(vault.dataset.tone).toBe('ok')
    const argo = screen.getByTestId('creds-argocd-SA-QAT-state')
    expect(argo.textContent).toBe('Platform token expired')
    expect(argo.dataset.tone).toBe('bad')
    expect(scene('-vault').textContent).toBe('VaultDirect: connected')
    expect(scene('-argocd').textContent).toBe('Argo CDStopped')
    expect(within(scene('-argocd')).getByText('Stopped').closest('[data-tone]')!.getAttribute('data-tone')).toBe('bad')
  })

  it('要处理的 counts a place whose platform part stopped, as Rust says (`stopped`), though each connection is fine', async () => {
    token = 'expired'
    ranOut()
    sites[0]!.environments.push(env('UAT'))
    await open()
    // SA / UAT is all direct and connected: Rust says it did not stop, and it is not counted.
    const filter = await screen.findByRole('radio', { name: '1 to look at' })
    fireEvent.click(filter)
    expect(screen.getByTestId('creds-row-SA-QAT')).toBeTruthy()
    expect(screen.queryByTestId('creds-row-SA-UAT')).toBeNull()
  })

  it('a token the platform refused stops the same, in its own words', async () => {
    token = 'rejected'
    platform = me()
    sites = [{ key: 'SA', environments: [env('QAT', { argoUrl: null, argoStatus: null, platform: QAT, vaultRoute: 'platform', argoRoute: 'platform' })] }]
    await open()
    expect(caption('vault', 'SA-QAT')).toBe('7 stopped5 still direct')
    expect(screen.getByTestId('creds-argocd-SA-QAT-state').textContent).toBe('Platform token refused')
    expect(screen.getByTestId('creds-vault-SA-QAT-state').textContent).toBe('Direct: connected')
    expect(scene('-hub').textContent).toBe('PlatformToken refused')
    expect(screen.getByRole('radio', { name: '1 to look at' })).toBeTruthy()
    fireEvent.click(screen.getByTestId('creds-route-vault-SA-QAT-meter'))
    expect(screen.getByTestId('creds-details-SA-QAT-why').textContent).toBe(`${PLACES.rejected.vault.rows[0]!.why!.message_en}Replace token`)
  })

  it('a stop that is not the token\'s (its /me not read) offers no 换令牌', async () => {
    const unread = (side: Capabilities['vault']): Capabilities['vault'] => ({ ...side, rows: side.rows.map((row) => (row.via === 'platform' ? { ...row, via: 'none', why: UNREAD } : row)) })
    ipc.handlers.set('ops_capabilities', ({ site, env: name }) => {
      const caps = capabilitiesAt(String(site), envOf(String(site), String(name)), token)
      return { ...caps, vault: unread(caps.vault), argocd: unread(caps.argocd) }
    })
    await open()
    fireEvent.click(screen.getByTestId('creds-route-argocd-SA-QAT-meter'))
    expect(screen.getByTestId('creds-details-SA-QAT-why').textContent).toBe(UNREAD.message_en)
    expect(screen.queryByTestId('creds-details-SA-QAT-renew')).toBeNull()
  })

  it('the 平台环境 picker says its list is the one read last time, the token having stopped; while it works, only what to pick', async () => {
    token = 'expired'
    ranOut()
    await open()
    fireEvent.click(screen.getByTestId('creds-link-SA-QAT'))
    let dialog = screen.getByRole('dialog', { name: 'Choose a platform environment' })
    expect(within(dialog).getByTestId('creds-platform-list-sub').textContent).toBe('The 3 read last time: the token has expired')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    token = 'full'
    platform = me()
    await tell()
    fireEvent.click(screen.getByTestId('creds-link-SA-QAT'))
    dialog = screen.getByRole('dialog', { name: 'Choose a platform environment' })
    expect(within(dialog).queryByTestId('creds-platform-list-sub')).toBeNull()
  })

  it('a platform part waiting on a token not read yet is not a stop: the pills, the scene and 要处理的 say nothing stopped', async () => {
    const unread = (side: Capabilities['vault']): Capabilities['vault'] => ({ ...side, rows: side.rows.map((row) => (row.via === 'platform' ? { ...row, via: 'none', why: UNREAD } : row)) })
    ipc.handlers.set('ops_capabilities', ({ site, env: name }) => {
      const caps = capabilitiesAt(String(site), envOf(String(site), String(name)), token)
      return { ...caps, vault: unread(caps.vault), argocd: unread(caps.argocd) }
    })
    ranOut()
    platform = me()
    await open()
    const argo = screen.getByTestId('creds-argocd-SA-QAT-state')
    expect(argo.textContent).toBe('Through platform')
    expect(argo.dataset.tone).toBe('info')
    expect(screen.getByTestId('creds-vault-SA-QAT-state').textContent).toBe('Connected')
    expect(scene('-argocd').textContent).toBe('Argo CDThrough platform')
    // Its line from the 平台 node, the label on it and the 平台 node's own line stay calm: nothing goes that way now.
    const label = scene('-argocd-platform')
    expect(label.textContent).toBe('Platform: 0')
    expect(label.className).not.toContain('text-destructive')
    expect(scene().querySelector('[data-line="argocd-platform"]')!.getAttribute('data-tone')).toBe('ghost')
    expect(scene().querySelector('[data-line="feed"]')!.getAttribute('data-tone')).toBe('ghost')
    expect(screen.queryByRole('radio', { name: '1 to look at' })).toBeNull()
  })

  it('when Rust says the token\'s state changed, the card, the places and the count are read again without a reload', async () => {
    ranOut()
    platform = me()
    await open()
    expect(screen.queryByRole('radio', { name: '1 to look at' })).toBeNull()
    expect(screen.getByTestId('creds-vault-SA-QAT-state').textContent).toBe('Connected')
    const before = { caps: sent('ops_capabilities').length, card: sent('platform_state').length }
    token = 'expired'
    platform = me({ state: 'expired', daysLeft: 0, hoursLeft: 0 })
    await tell()
    expect(await screen.findByRole('radio', { name: '1 to look at' })).toBeTruthy()
    expect(screen.getByTestId('creds-vault-SA-QAT-state').textContent).toBe('Direct: connected')
    expect(screen.getByTestId('creds-platform-state').textContent).toBe('Token expired')
    expect(sent('ops_capabilities').length).toBe(before.caps + 1)
    // The kept state: nothing is read from the platform for it.
    expect(sent('platform_state').slice(before.card)).toEqual([{ refresh: false }])
    // A new token: back as it was, the count gone.
    token = 'full'
    platform = me()
    await tell()
    await waitFor(() => expect(screen.queryByRole('radio', { name: '1 to look at' })).toBeNull())
    expect(screen.getByTestId('creds-vault-SA-QAT-state').textContent).toBe('Connected')
  })
})

describe('Settings › 连接与凭据: 换令牌 asked by its address (the token strip, from any page)', () => {
  it('opened on #settings/connections/platform: the 平台 card comes into view with its form open in the new token\'s field, and the address goes back', async () => {
    token = 'expired'
    platform = me({ state: 'expired', daysLeft: 0, hoursLeft: 0 })
    window.location.hash = '#settings/connections/platform'
    // jsdom has no scrolling: what is asked to come into view is recorded.
    const into = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { value: into, configurable: true, writable: true })
    render(<OpsCredentials />)
    const form = await screen.findByTestId('creds-platform-form')
    const fresh = within(form).getByLabelText('New token') as HTMLInputElement
    await waitFor(() => expect(document.activeElement).toBe(fresh))
    expect(fresh.value).toBe('')
    expect(into).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' })
    expect(into.mock.contexts).toContain(screen.getByTestId('creds-platform-card').parentElement)
    expect(window.location.hash).toBe('#settings/connections')
  })

  it('asked again while the page is open, after a 取消: it opens again each time', async () => {
    token = 'expired'
    platform = me({ state: 'expired', daysLeft: 0, hoursLeft: 0 })
    await open()
    expect(screen.queryByTestId('creds-platform-form')).toBeNull()
    for (let ask = 0; ask < 2; ask++) {
      await act(async () => { window.location.hash = '#settings/connections/platform'; window.dispatchEvent(new HashChangeEvent('hashchange')) })
      const form = await screen.findByTestId('creds-platform-form')
      await waitFor(() => expect(document.activeElement).toBe(within(form).getByLabelText('New token')))
      expect(window.location.hash).toBe('#settings/connections')
      fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByTestId('creds-platform-form')).toBeNull())
    }
    // Another address of the page opens nothing.
    await act(async () => { window.location.hash = '#settings/connections/platform/x'; window.dispatchEvent(new HashChangeEvent('hashchange')) })
    expect(screen.queryByTestId('creds-platform-form')).toBeNull()
  })

  it('asked again while its form is open: what is half typed stays', async () => {
    token = 'expired'
    platform = me({ state: 'expired', daysLeft: 0, hoursLeft: 0 })
    await open()
    const ask = async (): Promise<void> => {
      await act(async () => { window.location.hash = '#settings/connections/platform'; window.dispatchEvent(new HashChangeEvent('hashchange')) })
    }
    await ask()
    const fresh = within(await screen.findByTestId('creds-platform-form')).getByLabelText('New token') as HTMLInputElement
    fireEvent.change(fresh, { target: { value: 'pa_test_0000' } })
    await ask()
    expect((within(screen.getByTestId('creds-platform-form')).getByLabelText('New token') as HTMLInputElement).value).toBe('pa_test_0000')
  })

  it('an ask once handled is let go: the card drawn again after a failed read does not open its form by itself', async () => {
    token = 'expired'
    platform = me({ state: 'expired', daysLeft: 0, hoursLeft: 0 })
    window.location.hash = '#settings/connections/platform'
    render(<OpsCredentials />)
    const form = await screen.findByTestId('creds-platform-form')
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByTestId('creds-platform-form')).toBeNull())
    ipc.handlers.set('platform_state', () => { throw new Error('not read') })
    await tell()
    await screen.findByTestId('platform-state-failed')
    ipc.handlers.set('platform_state', () => state())
    await act(async () => { fireEvent.click(within(screen.getByTestId('platform-state-failed')).getByRole('button', { name: 'Retry' })) })
    await screen.findByTestId('creds-platform-state')
    expect(screen.queryByTestId('creds-platform-form')).toBeNull()
  })

  it('with no token saved it opens the 平台 form itself, in its address field', async () => {
    address = null
    platform = null
    window.location.hash = '#settings/connections/platform'
    render(<OpsCredentials />)
    const form = await screen.findByTestId('creds-platform-form')
    await waitFor(() => expect(document.activeElement).toBe(within(form).getByLabelText('Address')))
  })
})

describe('Settings › 连接与凭据: the scene follows the environment pointed at', () => {
  it('draws the first environment: the 平台 node between its two systems, each branch with Rust\'s count', async () => {
    await open()
    expect(scene('-place').textContent).toContain('Looking at')
    expect(scene('-place').textContent).toContain('SA / QAT')
    expect(scene('-place').textContent).toContain('alpha / alpha-shop / qat')
    expect(scene('-place').textContent).toContain('Point at an environment below and it is drawn here')
    expect(screen.getByTestId('creds-row-SA-QAT').hasAttribute('data-focus')).toBe(true)
    expect(screen.getByTestId('creds-row-SA-QAT').textContent).toContain('Looking at')
    expect(screen.getByTestId('creds-row-SA-UAT').hasAttribute('data-focus')).toBe(false)
    // The real page's words: the network, and the five systems (Vault and Argo CD around the 平台 node).
    expect(scene().textContent).toContain('Network')
    expect([...scene().querySelectorAll('[data-testid^="creds-scene-"] > .text-sm.font-semibold.flex-1')].map((name) => name.textContent)).toEqual(['Jenkins', 'Vault', 'Argo CD', 'Grafana', 'SLS'])
    await waitFor(() => expect(scene('-hub').textContent).toBe('PlatformConnected'))
    expect(scene('-hub').hasAttribute('data-saved')).toBe(true)
    expect(scene('-argocd-platform').textContent).toBe('Platform: 9')
    expect(scene('-argocd-direct').textContent).toBe('Direct: 9')
    expect(scene('-vault-direct').textContent).toBe('Direct: 12')
    // Vault goes direct there: the platform's line to it is only drawn as possible, with no count.
    expect(screen.queryByTestId('creds-scene-vault-platform')).toBeNull()
    expect(scene().querySelector('[data-line="vault-platform"]')!.getAttribute('data-tone')).toBe('ghost')
    expect(scene().querySelector('[data-line="argocd-platform"]')!.getAttribute('data-tone')).toBe('info')
    expect(scene().querySelector('[data-line="feed"]')!.getAttribute('data-tone')).toBe('info')
    expect(scene('-vault').textContent).toBe('VaultConnected')
  })

  it('a switch flipped below is drawn here at once', async () => {
    await open()
    await turn('vault', 'SA-QAT', 'Through platform')
    await waitFor(() => expect(scene('-vault-platform').textContent).toBe('Platform: 7'))
    expect(scene('-vault-direct').textContent).toBe('Direct: 5')
  })

  it('follows the pointer once it rests on an environment, and a click or keyboard focus in one at once', async () => {
    await open()
    vi.useFakeTimers()
    const place = (): string | null => scene('-place').querySelector('b')!.textContent
    fireEvent.mouseEnter(screen.getByTestId('creds-row-SA-UAT'))
    act(() => { vi.advanceTimersByTime(349) })
    expect(place()).toBe('SA / QAT')
    // Passing over on the way elsewhere: left before the wait is over, it is not drawn.
    fireEvent.mouseLeave(screen.getByTestId('creds-row-SA-UAT'))
    act(() => { vi.advanceTimersByTime(400) })
    expect(place()).toBe('SA / QAT')
    fireEvent.mouseEnter(screen.getByTestId('creds-row-SA-UAT'))
    act(() => { vi.advanceTimersByTime(350) })
    expect(place()).toBe('SA / UAT')
    expect(scene('-place').textContent).toContain('No platform environment linked')
    expect(scene().querySelector('[data-line="vault-platform"]')).toBeNull()
    expect(screen.getByTestId('creds-row-SA-UAT').hasAttribute('data-focus')).toBe(true)
    expect(screen.getByTestId('creds-row-SA-QAT').hasAttribute('data-focus')).toBe(false)
    fireEvent.click(screen.getByTestId('creds-row-SA-PRE'))
    expect(place()).toBe('SA / PRE')
    // No direct connection there: both systems are connected through the platform, the direct lines only dotted.
    expect(scene('-vault').textContent).toBe('VaultThrough platform')
    expect(scene('-argocd').textContent).toBe('Argo CDThrough platform')
    expect(scene('-vault-direct').textContent).toBe('No direct connection')
    expect(scene().querySelector('[data-line="vault"]')!.getAttribute('data-tone')).toBe('ghost')
    expect(scene('-vault-platform').textContent).toBe('Platform: 7')
    fireEvent.focus(within(screen.getByTestId('creds-row-SA-QAT')).getAllByRole('button')[0]!)
    expect(place()).toBe('SA / QAT')
  })

  it('an environment the filter hides is no longer drawn: the first one shown is', async () => {
    // SA / UAT's Argo CD has an address and no account: the one place to look at.
    const status = ipc.handlers.get('ops_credential_status')!
    ipc.handlers.set('ops_credential_status', (args) => (args.system === 'argocd' && args.env === 'UAT' ? { set: false, username: null, kind: null, secret: null } : status(args)))
    await open()
    expect(scene('-place').textContent).toContain('SA / QAT')
    fireEvent.click(await screen.findByRole('radio', { name: '1 to look at' }))
    expect(screen.queryByTestId('creds-row-SA-QAT')).toBeNull()
    expect(scene('-place').textContent).toContain('SA / UAT')
    expect(scene('-argocd').textContent).toBe('Argo CDAccount missing')
    expect(scene().querySelector('[data-line="argocd"]')!.getAttribute('data-tone')).toBe('warn')
  })

  it('the 平台 node brings the platform\'s card into view, below what is pinned', async () => {
    await open()
    const card = screen.getByTestId('creds-platform-card').parentElement!
    card.scrollIntoView = vi.fn()
    fireEvent.click(scene('-hub'))
    expect(card.scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' })
    expect(card.className).toContain('scroll-mt-[var(--pg-reach,0px)]')
  })

  it('stays at the top while the page scrolls, smaller and with the place\'s two systems only; the places\' head pins under it', async () => {
    pinLook({ css: ['workbench/vault/platform.css'] })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.dataset.testid !== 'creds-scene' ? 0 : this.hasAttribute('data-stuck') ? 110 : 290 })
    const status = ipc.handlers.get('ops_credential_status')!
    ipc.handlers.set('ops_credential_status', (args) => (args.system === 'argocd' && args.env === 'UAT' ? { set: false, username: null, kind: null, secret: null } : status(args)))
    await open()
    const page = scene().closest('body > div') as HTMLElement
    expectPinnedIn(scene(), page)
    // The head of the places is told the scene's height, and sticks right under it while a place needs a look.
    expect(screen.getByTestId('ops-credentials').style.getPropertyValue('--pg-creds-scene')).toBe('290px')
    const head = screen.getByTestId('creds-places').querySelector('header')!
    await waitFor(() => expectPinnedIn(head, page))
    expect(readFileSync('src/workbench/vault/platform.css', 'utf8')).toContain('.pg-creds-pin { position: sticky; top: var(--pg-creds-scene, 0px); }')
    expect(scene().hasAttribute('data-stuck')).toBe(false)
    expect(screen.getByTestId('creds-scene-jenkins')).toBeTruthy()
    let top = 300
    Object.defineProperty(page, 'scrollTop', { configurable: true, get: () => top })
    fireEvent.scroll(page)
    expect(scene().hasAttribute('data-stuck')).toBe(true)
    // The shared systems fold away (out of reach, and no longer read out); the place's two stay.
    for (const system of ['jenkins', 'grafana', 'sls']) {
      const row = scene(`-${system}`)
      expect([row.hasAttribute('data-folded'), row.getAttribute('aria-hidden'), row.hasAttribute('inert'), row.style.height]).toEqual([true, 'true', true, '0px'])
    }
    for (const system of ['vault', 'argocd']) expect([scene(`-${system}`).hasAttribute('data-folded'), scene(`-${system}`).style.height]).toEqual([false, '32px'])
    // Rows, lines and the 平台 node slide to their places (platform.css), unless motion is reduced.
    const css = readFileSync('src/workbench/vault/platform.css', 'utf8')
    const rule = css.indexOf('  .pg-es-move, .pg-es-move.pg-ly-press { transition: height')
    expect(rule).toBeGreaterThan(-1)
    expect(css.lastIndexOf('@media (prefers-reduced-motion: no-preference) {', rule)).toBeGreaterThan(css.lastIndexOf('\n}', rule))
    expect(scene('-vault').className).toContain('pg-es-move')
    expect(scene('-argocd-platform').textContent).toBe('Platform: 9')
    expect(scene('-place').textContent).not.toContain('Point at an environment below')
    // The height it gave up (290 - 110) stays reserved under it, on top of its own gap: nothing below moves.
    expect(scene().style.marginBottom).toBe('196px')
    top = 0
    fireEvent.scroll(page)
    expect(scene().hasAttribute('data-stuck')).toBe(false)
    expect(scene().style.marginBottom).toBe('')
    expect([scene('-sls').hasAttribute('data-folded'), scene('-sls').style.height]).toEqual([false, '36px'])
  })
})

describe('Settings › 连接与凭据: 清除凭据 on the 平台 card', () => {
  it('says the links go with it, and the page then shows every place direct and linked to nothing', async () => {
    await open()
    const card = screen.getByTestId('creds-platform-card')
    fireEvent.click(await within(card).findByRole('button', { name: 'Edit' }))
    fireEvent.click(within(screen.getByTestId('creds-platform-form')).getByRole('button', { name: 'Clear credential' }))
    const dialog = screen.getByRole('dialog', { name: 'Clear the Platform credential?' })
    expect(dialog.textContent).toContain('Every environment\'s platform environment and its Through platform choice are cleared too, back to direct.')
    await act(async () => { fireEvent.click(screen.getByTestId('creds-clear-confirm')) })
    expect(sent('ops_credential_clear')).toEqual([{ system: 'platform', site: null, env: null }])
    await waitFor(() => expect(document.querySelector('[data-testid^="creds-route-"]')).toBeNull())
    expect(document.querySelector('[data-testid^="creds-link-"]')).toBeNull()
    expect(document.querySelector('[data-testid^="creds-details-"]')).toBeNull()
    // The place that only the platform reached is the add button again; the scene draws no link.
    expect(screen.getByTestId('creds-vault-SA-PRE-add').textContent).toBe('Add Vault')
    expect(scene('-place').textContent).not.toContain('alpha / alpha-shop / qat')
    expect(screen.queryByTestId('creds-scene-argocd-platform')).toBeNull()
    expect(scene().querySelector('[data-line="argocd-platform"]')).toBeNull()
    expect(scene('-argocd-direct').textContent).toBe('Direct')
  })

  it('another system\'s clear says nothing about links', async () => {
    await open()
    const panel = screen.getByTestId('creds-vault-SA-QAT')
    fireEvent.click(within(panel).getByRole('button', { name: 'Edit' }))
    fireEvent.click(within(screen.getByTestId('creds-vault-SA-QAT-form')).getByRole('button', { name: 'Clear credential' }))
    expect(screen.getByRole('dialog', { name: 'Clear the Vault credential?' }).textContent).not.toContain('platform environment')
  })
})
