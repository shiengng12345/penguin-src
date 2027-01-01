// What can be done at a place decides what the Vault and Argo CD pages draw and ask: Rust's `ops_capabilities` answer
// (the file Rust writes from its own table, src/test/capability-fixtures), read once per place by the module. What
// cannot be done there is not drawn (never greyed) and never asked for. Addresses and secrets are made up.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
// Penguin's app storage and store read their values, saved requests and history at start: none here.
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))
// Rust's `platform-token` event: who listens to it (the rest of Rust's events are heard by no one here).
const told = vi.hoisted(() => [] as Array<(event: { payload: unknown }) => void>)
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    if (name !== 'platform-token') return () => undefined
    told.push(handler)
    return () => { told.splice(told.indexOf(handler), 1) }
  }),
}))

import { deletePersistedValue } from '@/lib/app-persistence'
import { capabilitiesAt, PLACES } from '@/test/capability-fixtures'
import { setAgentTasksShownForTests } from '../agentTasks/shown'
import { JsonViewer } from '../components/json/JsonViewer'
import { setLanguage } from '../lib/i18n'
import { en as EN } from '../lib/i18n/en'
import { zh as ZH } from '../lib/i18n/zh'
import { listSites, resetSitesForTests, type PlatformLink, type Site, type SiteEnv } from '../sites/sitesApi'
import { ArgoNodeDrawer } from './ArgoNodeDrawer'
import { ArgoPane } from './ArgoPane'
import { allowed, Caps, guarded, restartable, servedAt, stampOf, through, useCapabilities, wayOf, whyNot } from './capabilities'
import { OpsModule, startPlace } from './OpsModule'
import { setCredential, type ArgoApp, type ArgoAppDetail, type ArgoTreeNode, type Capabilities, type OpsError } from './opsApi'
import { resetOpsCache } from './opsCache'
import { OPS_LOCAL_KEY, writeLocal } from './opsLocal'
import { VaultCompare, type VaultLoc } from './VaultCompare'
import { VaultLocPicker } from './VaultLocPicker'
import { VaultPane } from './VaultPane'

const LINK: PlatformLink = { site: 'alpha', project: 'alpha-shop', env: 'qat' }
const env = (name: string, patch: Partial<SiteEnv> = {}): SiteEnv => ({
  env: name, vaultUrl: `https://vault-${name.toLowerCase()}.example.net`, argoUrl: `https://argocd-${name.toLowerCase()}.example.net`, pulsars: [],
  vaultStatus: null, argoStatus: null, platform: null, vaultRoute: 'direct', argoRoute: 'direct', ...patch,
})
/** Linked to the platform with no direct connection: everything it shows comes through the platform. */
const ONLY_PLATFORM = { vaultUrl: null, argoUrl: null, platform: LINK, vaultRoute: 'platform', argoRoute: 'platform' } as const
const HELD = { set: true, username: null, kind: 'token', secret: 'fake-token-0000' }
const NOTHING = { set: false, username: null, kind: null, secret: null }
const WHY: OpsError = { code: 'NO_DIRECT', message_zh: '这里没有直连。', message_en: 'No direct connection here.', retryable: false }
/** Rust's answer with these operations not available (each with its reason), the rest as they were. */
const without = (caps: Capabilities, ...ops: string[]): Capabilities => {
  const cut = (side: Capabilities['vault']): Capabilities['vault'] => ({ ...side, rows: side.rows.map((row) => (ops.includes(row.op) ? { ...row, via: 'none', why: WHY } : row)) })
  return { ...caps, vault: cut(caps.vault), argocd: cut(caps.argocd) }
}

const callsOf = (cmd: string): Array<Record<string, unknown>> => tauri.calls.filter((call) => call.cmd === cmd).map((call) => call.args.args as Record<string, unknown>)
const asked = (cmd: string): Array<Record<string, unknown>> => tauri.calls.filter((call) => call.cmd === cmd).map((call) => call.args)
const texts = (id: string): Array<string | null> => screen.queryAllByTestId(id).map((one) => one.textContent)
const listed = (): unknown[] => callsOf('vault_list').map((one) => one.path)
const settle = (): Promise<void> => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

let sites: Site[]
beforeEach(() => {
  resetOpsCache()
  resetSitesForTests()
  tauri.calls = []
  tauri.answer = () => undefined
  deletePersistedValue(OPS_LOCAL_KEY)
  localStorage.clear()
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => undefined) } })
  sites = [{ key: 'SA', environments: [env('QAT', ONLY_PLATFORM), env('UAT')] }]
})

describe('Rust\'s answer, asked by the pages', () => {
  it('an operation is allowed where its row has a way; one with no row, or no way, is not, and says Rust\'s reason', () => {
    expect(allowed(PLACES.direct, 'vault_write', 'new')).toBe(true)
    expect(allowed(PLACES.platformOnly, 'vault_read')).toBe(true)
    // A new secret goes through the platform (with its reason); replacing one needs 直连.
    expect(allowed(PLACES.platformOnly, 'vault_write', 'new')).toBe(true)
    expect(through(PLACES.platformOnly, 'vault_write', 'new')).toBe(true)
    expect(through(PLACES.both, 'vault_write', 'existing')).toBe(false)
    expect(allowed(PLACES.platformOnly, 'vault_write', 'existing')).toBe(false)
    expect(whyNot(PLACES.platformOnly, 'vault_write', 'existing')?.code).toBe('NO_DIRECT')
    expect(whyNot(PLACES.viewOnly, 'vault_write', 'new')?.code).toBe('PLATFORM_NOT_ALLOWED')
    expect(whyNot(PLACES.expiredOnly, 'argocd_app')?.code).toBe('PLATFORM_TOKEN_EXPIRED')
    expect(whyNot(PLACES.direct, 'argocd_app')).toBeNull()
    // Nothing the table does not list is offered.
    expect(allowed(PLACES.direct, 'argocd_delete_app')).toBe(false)
    // A page shown by itself, outside the module: nothing was read, so nothing is hidden.
    expect(allowed(null, 'vault_write', 'new')).toBe(true)
    expect(whyNot(null, 'vault_write', 'new')).toBeNull()
  })

  it('an operation split by kind is decided by the resource\'s kind: the kinds Rust lists, or every other', () => {
    expect(allowed(PLACES.platformOnly, 'argocd_events', 'Pod')).toBe(true)
    expect(allowed(PLACES.platformOnly, 'argocd_manifest', 'Deployment')).toBe(true)
    expect(allowed(PLACES.platformOnly, 'argocd_events', 'Secret')).toBe(false)
    expect(allowed(PLACES.platformOnly, 'argocd_manifest', 'ConfigMap')).toBe(false)
    expect(allowed(PLACES.both, 'argocd_manifest', 'ConfigMap')).toBe(true)
    expect(through(PLACES.both, 'argocd_manifest', 'Deployment')).toBe(true)
    expect(through(PLACES.both, 'argocd_manifest', 'ConfigMap')).toBe(false)
    // No kind given: the kinds row decides, as Rust's `Of::covers` (never the "every other kind" row).
    expect(through(PLACES.both, 'argocd_manifest')).toBe(true)
    expect(allowed(PLACES.platformOnly, 'argocd_events')).toBe(true)
    expect(through(PLACES.direct, 'vault_list')).toBe(false)
    expect(through(PLACES.platformOnly, 'vault_list')).toBe(true)
    expect(through(null, 'vault_list')).toBe(false)
  })

  it('a workload is restarted where Rust says so: the kinds of the way its restart goes, never a list of the page\'s own', () => {
    expect(PLACES.direct.restartKinds.direct.filter((kind) => restartable(PLACES.direct, kind))).toEqual(PLACES.direct.restartKinds.direct)
    expect(restartable(PLACES.direct, 'Deployment')).toBe(true)
    expect(restartable(PLACES.direct, 'ReplicaSet')).toBe(false)
    expect(restartable(PLACES.platformOnly, 'Deployment')).toBe(true)
    expect(restartable(PLACES.platformOnly, 'StatefulSet')).toBe(false)
    expect(restartable(PLACES.viewOnly, 'Deployment')).toBe(false)
    // The kinds are the answer's: another answer, other kinds.
    expect(restartable({ ...PLACES.direct, restartKinds: { direct: ['CloneSet'], platform: [] } }, 'Deployment')).toBe(false)
    expect(restartable({ ...PLACES.direct, restartKinds: { direct: ['CloneSet'], platform: [] } }, 'CloneSet')).toBe(true)
    // Without an answer no kind is known.
    expect(restartable(null, 'Deployment')).toBe(false)
  })

  it('a read that is not available there is never made: it fails with Rust\'s reason', async () => {
    const read = vi.fn(async () => 'read')
    await expect(guarded(PLACES.platformOnly, 'vault_read', undefined, read)).resolves.toBe('read')
    await expect(guarded(PLACES.expiredOnly, 'vault_read', undefined, read)).rejects.toMatchObject({ code: 'PLATFORM_TOKEN_EXPIRED' })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('a place is served where the system has its own address or goes through the platform; its stamp changes with either', () => {
    const direct = env('UAT')
    const routed = env('QAT', ONLY_PLATFORM)
    const bare = env('PRE', { vaultUrl: null, argoUrl: null })
    expect([wayOf(direct, 'vault'), wayOf(routed, 'vault'), wayOf(routed, 'argocd')]).toEqual(['direct', 'platform', 'platform'])
    expect([servedAt(direct, 'vault'), servedAt(routed, 'vault'), servedAt(routed, 'argocd'), servedAt(bare, 'vault'), servedAt(bare, 'argocd')]).toEqual([true, true, true, false, false])
    expect(servedAt(env('PRE', { vaultUrl: null, platform: LINK, argoRoute: 'platform' }), 'vault')).toBe(false)
    expect(stampOf(direct)).toBe(stampOf(env('UAT')))
    for (const patch of [{ vaultRoute: 'platform' }, { argoRoute: 'platform' }, { platform: LINK }, { vaultUrl: null }, { argoUrl: 'https://other.example.net' }] as Array<Partial<SiteEnv>>) expect(stampOf(env('UAT', patch))).not.toBe(stampOf(direct))
    // The module opens on a place the platform serves, as on one with its own address.
    expect(startPlace([{ key: 'SA', environments: [bare, routed] }], undefined, 'vault')).toEqual({ site: 'SA', env: 'QAT' })
    expect(startPlace([{ key: 'SA', environments: [direct, routed] }], undefined, 'argocd')).toEqual({ site: 'SA', env: 'UAT' })
  })
})

// --- the module ---------------------------------------------------------------------------------------

describe('the module at a place the platform serves', () => {
  let token: 'full' | 'viewOnly' | 'expired' | 'rejected'
  let credential: typeof HELD | typeof NOTHING
  const envOf = (site: string, name: string): SiteEnv => sites.find((one) => one.key === site)!.environments.find((one) => one.env === name)!
  beforeEach(() => {
    token = 'full'
    credential = NOTHING
    tauri.answer = (cmd, args) => {
      if (cmd === 'sites_list') return sites
      if (cmd === 'ops_credential_status') return (args.site === 'SA' && args.env === 'UAT') ? HELD : credential
      if (cmd === 'ops_capabilities') return capabilitiesAt(String(args.site), envOf(String(args.site), String(args.env)), token)
      if (cmd === 'vault_mounts') return [{ path: 'kv', version: '2' }]
      if (cmd === 'vault_list' || cmd === 'argocd_list_apps' || cmd === 'ai_permissions_list') return []
      return undefined
    }
  })

  it('opens the page with no address or credential of its own (no connect screen), asks what can be done ONCE for the place, and says how it is reached', async () => {
    render(<OpsModule active />)
    expect(await screen.findByTestId('vault-list')).toBeInTheDocument()
    expect(screen.queryByTestId('ops-connect')).toBeNull()
    expect(screen.getByTestId('ops-route').textContent).toBe(EN['ops.creds.route_platform'])
    expect(screen.getByTestId('ops-route').dataset.viewOnly).toBeUndefined()
    // Argo CD at the same place: the same answer, not asked again.
    fireEvent.click(screen.getByTestId('ops-system-argocd'))
    expect(await screen.findByTestId('argo-list')).toBeInTheDocument()
    expect(screen.queryByTestId('ops-connect')).toBeNull()
    expect(asked('ops_capabilities')).toEqual([{ site: 'SA', env: 'QAT' }])
    // Through the platform the mount is not walked whole: its top only.
    expect(callsOf('vault_list')).toEqual([{ site: 'SA', env: 'QAT', mount: 'kv', path: '' }])
  })

  it('a token that may only view says so in the bar, with what that means', async () => {
    token = 'viewOnly'
    render(<OpsModule active />)
    const tag = await screen.findByTestId('ops-route')
    expect(tag.textContent).toBe(EN['ops.creds.plat_view_only'])
    expect(tag.dataset.viewOnly).toBe('true')
    expect(tag.closest('[title]')!.getAttribute('title')).toBe(EN['ops.creds.plat_view_only_note'])
    // Argo CD's tag says what view-only means for Argo CD, not for secret values.
    fireEvent.click(screen.getByTestId('ops-system-argocd'))
    await waitFor(() => expect(screen.getByTestId('ops-route').closest('[title]')!.getAttribute('title')).toBe(EN['ops.creds.plat_view_only_argocd']))
  })

  it('a token that stopped says so in the bar in the colour of a problem, in its own words and in Chinese, not a calm 经过平台', async () => {
    for (const [stop, key] of [['expired', 'ops.creds.route_pill_expired'], ['rejected', 'ops.creds.route_pill_rejected']] as const) {
      token = stop
      render(<OpsModule active />)
      const tag = await screen.findByTestId('ops-route')
      expect(tag.textContent).toBe(EN[key])
      expect(tag.dataset.stopped).toBe('')
      expect(tag.parentElement!.className).toContain('text-destructive')
      setLanguage('zh', { remember: false })
      try {
        await waitFor(() => expect(screen.getByTestId('ops-route').textContent).toBe(ZH[key]))
      } finally { setLanguage('en', { remember: false }) }
      cleanup()
      resetOpsCache()
    }
  })

  it('a place reached directly says 直连 in the status bar (RULES: the way is always said), and still needs its own address and credential', async () => {
    writeLocal((local) => ({ ...local, place: { site: 'SA', env: 'UAT' } }))
    render(<OpsModule active />)
    expect(await screen.findByTestId('vault-list')).toBeInTheDocument()
    expect((await screen.findByTestId('ops-route')).textContent).toBe(EN['ops.creds.route_direct'])
    expect(screen.getByTestId('ops-route').dataset.viewOnly).toBeUndefined()
    // Said in the place's own words beside it: the site · environment and the tool.
    expect(screen.getByTestId('ops-status-place').textContent).toBe('SA · UAT')
    expect(screen.getByTestId('ops-status-tool').textContent).toBe('Vault')
    expect(asked('ops_capabilities')).toEqual([{ site: 'SA', env: 'UAT' }])
  })

  it('when what can be done could not be read, the page is not shown: the reason and 重试, which asks again', async () => {
    let fail = true
    const before = tauri.answer
    tauri.answer = (cmd, args) => (cmd === 'ops_capabilities' && fail ? Promise.reject({ code: 'PLATFORM_UNREAD', message_zh: '读不到平台。', message_en: 'The platform could not be read.', retryable: true } satisfies OpsError) : before(cmd, args))
    render(<OpsModule active />)
    const note = await screen.findByTestId('ops-capabilities-problem')
    expect(note.textContent).toContain('The platform could not be read.')
    expect(screen.queryByTestId('vault-list')).toBeNull()
    expect(callsOf('vault_mounts')).toEqual([])
    fail = false
    fireEvent.click(within(note).getByRole('button', { name: EN['ops.common.retry'] }))
    expect(await screen.findByTestId('vault-list')).toBeInTheDocument()
    expect(asked('ops_capabilities')).toHaveLength(2)
  })

  it('asks again when the place\'s way changes: the page then stands on the new answer', async () => {
    writeLocal((local) => ({ ...local, place: { site: 'SA', env: 'UAT' } }))
    render(<OpsModule active />)
    await screen.findByTestId('vault-list')
    expect((await screen.findByTestId('ops-route')).textContent).toBe(EN['ops.creds.route_direct'])
    await waitFor(() => expect(listed().length).toBeGreaterThan(0))
    // Settings sends UAT's Vault through the platform: the site list says so, the place is asked again.
    sites = [{ key: 'SA', environments: [env('QAT', ONLY_PLATFORM), env('UAT', { platform: LINK, vaultRoute: 'platform' })] }]
    await act(async () => { await listSites() })
    await waitFor(() => expect(screen.getByTestId('ops-route').textContent).toBe(EN['ops.creds.route_platform']))
    expect(asked('ops_capabilities')).toEqual([{ site: 'SA', env: 'UAT' }, { site: 'SA', env: 'UAT' }])
  })

  it('a page kept from before the way changed is not shown as it was: it starts again on the new way', async () => {
    writeLocal((local) => ({ ...local, place: { site: 'SA', env: 'UAT' } }))
    tauri.answer = ((before) => (cmd: string, args: Record<string, unknown>) => (cmd === 'vault_list' ? FOLDERS[String((args.args as Record<string, unknown>).path)] ?? [] : before(cmd, args)))(tauri.answer)
    render(<OpsModule active />)
    // Directly: the mount walked whole, shown as lanes.
    await waitFor(() => expect(listed().sort()).toEqual(['', 'shared/', 'team/', 'team/inner/']))
    expect(screen.queryByTestId('vault-folder')).toBeNull()
    sites = [{ key: 'SA', environments: [env('QAT', ONLY_PLATFORM), env('UAT', { platform: LINK, vaultRoute: 'platform' })] }]
    tauri.calls = []
    await act(async () => { await listSites() })
    // Through the platform: read anew, its top only, a folder at a time.
    expect(await screen.findByTestId('vault-folder')).toBeInTheDocument()
    expect(listed()).toEqual([''])
  })

  it('a page kept from before the way changed is mounted afresh: a sheet open on what was read the old way is gone', async () => {
    writeLocal((local) => ({ ...local, system: 'argocd', place: { site: 'SA', env: 'UAT' } }))
    tauri.answer = ((before) => (cmd: string, args: Record<string, unknown>) => (cmd.startsWith('argocd_') ? answerArgo(cmd, args) : before(cmd, args)))(tauri.answer)
    render(<OpsModule active />)
    fireEvent.click(await screen.findByRole('tab', { name: EN['ops.argo.tab_map'] }))
    fireEvent.click((await screen.findAllByTestId('argo-map-pod'))[0]!)
    expect((await screen.findByTestId('argo-node-manifest')).textContent).toContain('replicas: 2')
    sites = [{ key: 'SA', environments: [env('QAT', ONLY_PLATFORM), env('UAT', { platform: LINK, argoRoute: 'platform' })] }]
    await act(async () => { await listSites() })
    await waitFor(() => expect(screen.getByTestId('ops-route').textContent).toBe(EN['ops.creds.route_platform']))
    await waitFor(() => expect(screen.queryByTestId('argo-node-drawer')).toBeNull())
  })

  it('a place the site list does not have is asked all the same: Rust says what stands there', async () => {
    const Probe = (): null => { useCapabilities({ site: 'GONE', env: 'QAT' }); return null }
    tauri.answer = ((before) => (cmd: string, args: Record<string, unknown>) => (cmd === 'ops_capabilities' ? PLACES.direct : before(cmd, args)))(tauri.answer)
    render(<Probe />)
    await waitFor(() => expect(asked('ops_capabilities')).toEqual([{ site: 'GONE', env: 'QAT' }]))
  })

  it('one read per place for everyone asking within a moment; asked again once a credential is saved, or the moment has passed', async () => {
    const seen: unknown[] = []
    const Probe = (props: { again: number }): null => { seen.push(useCapabilities({ site: 'SA', env: 'QAT' }, props.again)); return null }
    const view = render(<><Probe again={0} /><Probe again={0} /></>)
    await waitFor(() => expect(seen.at(-1)).toEqual(capabilitiesAt('SA', envOf('SA', 'QAT'))))
    view.rerender(<><Probe again={1} /><Probe again={1} /></>)
    await settle()
    expect(asked('ops_capabilities')).toEqual([{ site: 'SA', env: 'QAT' }])
    // The same answer is the same object: a page does not read everything again for an answer that did not change.
    const first = seen.at(-1)
    await act(async () => { await setCredential('platform', null, null, 'pa_test_0000', 'token', null) })
    view.rerender(<><Probe again={2} /><Probe again={2} /></>)
    await waitFor(() => expect(asked('ops_capabilities')).toHaveLength(2))
    await settle()
    expect(seen.at(-1)).toBe(first)
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 11_000)
    view.rerender(<><Probe again={3} /><Probe again={3} /></>)
    await waitFor(() => expect(asked('ops_capabilities')).toHaveLength(3))
    clock.mockRestore()
  })

  it('asked again at once when Rust says the platform token\'s state changed, even within the moment; heard no more once gone', async () => {
    const seen: unknown[] = []
    const Probe = (): null => { seen.push(useCapabilities({ site: 'SA', env: 'QAT' })); return null }
    const view = render(<Probe />)
    await waitFor(() => expect(seen.at(-1)).toEqual(capabilitiesAt('SA', envOf('SA', 'QAT'))))
    expect(told).toHaveLength(1)
    await act(async () => { for (const handler of [...told]) handler({ payload: { token: 'expired' } }) })
    await waitFor(() => expect(asked('ops_capabilities')).toEqual([{ site: 'SA', env: 'QAT' }, { site: 'SA', env: 'QAT' }]))
    view.unmount()
    expect(told).toEqual([])
  })

  it('told the token now runs out, nothing at the place changed: the same answer, so no page reads through the platform again; a stop is a new one', async () => {
    let answer: Capabilities = { ...capabilitiesAt('SA', envOf('SA', 'QAT')), token: 'valid' }
    tauri.answer = (cmd) => (cmd === 'sites_list' ? sites : cmd === 'ops_capabilities' ? answer : undefined)
    const seen: unknown[] = []
    const Probe = (): null => { seen.push(useCapabilities({ site: 'SA', env: 'QAT' })); return null }
    render(<Probe />)
    await waitFor(() => expect(seen.at(-1)).toEqual(answer))
    const first = seen.at(-1)
    const tell = (): Promise<void> => act(async () => { for (const handler of [...told]) handler({ payload: { token: answer.token } }) })
    answer = { ...answer, token: 'expiring' }
    await tell()
    await waitFor(() => expect(asked('ops_capabilities')).toHaveLength(2))
    await settle()
    expect(seen.at(-1)).toBe(first)
    answer = capabilitiesAt('SA', envOf('SA', 'QAT'), 'expired')
    await tell()
    await waitFor(() => expect(seen.at(-1)).toEqual(answer))
    expect(seen.at(-1)).not.toBe(first)
  })

  it('the compare offers the places the platform serves too', async () => {
    tauri.answer = ((before) => (cmd: string, args: Record<string, unknown>) => {
      const a = args.args as Record<string, unknown> | undefined
      if (cmd === 'vault_list') return a?.path === '' ? ['api'] : []
      if (cmd === 'vault_read') return { path: a?.path, data: { A: '1' }, version: 1, createdTime: null, deleted: false, destroyed: false }
      return before(cmd, args)
    })(tauri.answer)
    render(<OpsModule active />)
    fireEvent.click(await screen.findByTestId('vault-secret-row'))
    fireEvent.click(await screen.findByTestId('vault-compare-open'))
    fireEvent.click(within(await screen.findByTestId('loc-R')).getByRole('button'))
    const places = within(await screen.findByRole('radiogroup', { name: EN['ops.compare.site_env'] })).getAllByRole('radio').map((one) => one.textContent)
    expect(places).toEqual(['SA·QAT', 'SA·UAT'])
  })
})

// --- Argo CD -----------------------------------------------------------------------------------------

const PLACE = { site: 'SA', env: 'QAT' }
const app = (name: string): ArgoApp => ({ name, project: 'default', namespace: 'shop', health: 'Degraded', sync: 'OutOfSync', operation: null, revision: 'abc1234', autoSync: false, verdict: { level: 'problem', zh: `${name} 句`, en: `${name} sentence` } })
const node = (uid: string, kind: string, patch: Partial<ArgoTreeNode> = {}): ArgoTreeNode =>
  ({ uid, group: kind === 'Deployment' || kind === 'ReplicaSet' ? 'apps' : '', kind, namespace: 'shop', name: uid, health: 'Healthy', message: '', reason: null, parents: [], createdAt: null, revision: null, version: 'v1', images: [], nodeName: null, containers: null, ...patch })
const DEP = node('dep', 'Deployment', { name: 'cart', health: 'Degraded' })
const RS = node('rs', 'ReplicaSet', { name: 'cart-7bc8', parents: ['dep'], revision: '12' })
const POD = node('p1', 'Pod', { name: 'cart-7bc8-a', parents: ['rs'], health: 'Degraded', reason: 'CrashLoopBackOff', message: 'back-off' })
const SECRET = node('sec', 'Secret', { name: 'cart-env' })
const detail = (name: string): ArgoAppDetail => ({
  ...app(name), repo: 'git@example.net:shop/deploy.git', path: 'qat/shop', targetRevision: 'main', operationMessage: null, operationFinishedAt: null, conditions: [],
  resources: [{ group: 'apps', kind: 'Deployment', namespace: 'shop', name: 'cart', health: 'Degraded', message: 'crash', sync: 'OutOfSync' }],
  pods: [{ name: 'cart-7bc8-a', namespace: 'shop', health: 'Degraded' }],
  tree: [DEP, RS, POD, SECRET],
  history: [{ id: 5, revision: 'abc1234', deployedAt: '2026-11-23T00:00:00Z', repo: '', path: 'qat' }],
})
const MANIFEST = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'cart', namespace: 'shop' }, spec: { replicas: 2 } }
const answerArgo = (cmd: string, args: Record<string, unknown>): unknown => {
  const a = (args.args ?? {}) as Record<string, unknown>
  if (cmd === 'sites_list') return sites
  if (cmd === 'argocd_list_apps') return [app('shop')]
  if (cmd === 'argocd_app') return detail(String(a.app))
  if (cmd === 'argocd_pod') return { name: a.pod, namespace: a.namespace, phase: 'Running', nodeName: null, startedAt: null, containers: [] }
  if (cmd === 'argocd_events' || cmd === 'argocd_logs' || cmd === 'argocd_links' || cmd === 'argocd_diff') return []
  if (cmd === 'argocd_manifest') return MANIFEST
  if (cmd === 'argocd_workload') return { state: 'running', zh: '在跑', en: 'Running', ready: 2, desired: 2 }
  return undefined
}
const pane = (caps: Capabilities | null) => render(<Caps.Provider value={caps}><ArgoPane place={PLACE} argoUrl={null} /></Caps.Provider>)
const sheet = (caps: Capabilities | null, of: ArgoTreeNode, patch: { pods?: ArgoTreeNode[]; initialTab?: 'events' | 'logs'; workload?: ArgoTreeNode | null } = {}) => render(
  <Caps.Provider value={caps}>
    <ArgoNodeDrawer place={PLACE} app="shop" node={of} owner={null} workload={patch.workload ?? null} pods={patch.pods ?? []} trouble={false} initialTab={patch.initialTab} onAct={() => undefined} onClose={() => undefined} />
  </Caps.Provider>)
const tabsOf = (el: HTMLElement): Array<string | undefined> => within(el).getAllByRole('tab').map((one) => one.dataset.testid)

describe('Argo CD at a place: what cannot be done there is not drawn, and never asked for', () => {
  beforeEach(() => { tauri.answer = answerArgo })

  it('the platform only lets you view: no 同步, no Diff tab, no restart or sync on any card or row, and the diff is never read', async () => {
    pane(PLACES.viewOnly)
    const tabs = (): Array<string | null> => screen.getAllByRole('tab').map((one) => one.textContent)
    await screen.findByRole('tab', { name: EN['ops.argo.tab_map'] })
    expect(tabs()).toEqual(expect.arrayContaining([EN['ops.argo.tab_overview'], EN['ops.argo.tab_map'], EN['ops.argo.tab_resources'], EN['ops.argo.tab_history'], EN['ops.argo.tab_logs']]))
    expect(screen.queryByRole('tab', { name: EN['ops.argo.tab_diff'] })).toBeNull()
    expect(screen.queryByTestId('argo-sync')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: EN['ops.argo.tab_map'] }))
    await screen.findByTestId('argo-map')
    for (const id of ['argo-map-restart', 'argo-map-sync', 'argo-map-sync-app']) expect(screen.queryByTestId(id)).toBeNull()
    // A workload card with nothing to do has no empty strip at its foot: its band sits at the bottom instead.
    const cards = screen.getAllByTestId('argo-map-node')
    const bare = cards.filter((card) => within(card).queryByTestId('argo-map-actions') === null)
    expect(bare.length).toBeGreaterThan(0)
    for (const card of bare) expect(within(card).getByTestId('argo-map-no-actions').contains(within(card).getByTestId('argo-map-band'))).toBe(true)
    for (const card of cards.filter((one) => !bare.includes(one))) expect(within(card).queryByTestId('argo-map-no-actions')).toBeNull()
    // What it may read stays: the version card's log and events.
    expect(screen.getAllByTestId('argo-map-open-logs').length).toBeGreaterThan(0)
    expect(screen.getAllByTestId('argo-map-open-events').length).toBeGreaterThan(0)
    // One row per workload: the same.
    fireEvent.click(screen.getByTestId('argo-map-style-rows'))
    await settle()
    expect(screen.queryByTitle(EN['ops.argo.act.do_restart'])).toBeNull()
    expect(screen.queryByTitle(EN['ops.argo.act.do_sync'])).toBeNull()
    expect(document.querySelector('[data-testid^="argo-map"] button:disabled[title]')).toBeNull()
    expect(callsOf('argocd_diff')).toEqual([])
    expect(tauri.calls.map((call) => call.cmd).filter((cmd) => /sync|restart|rollback/.test(cmd))).toEqual([])
  })

  it('reached directly, the same app has them all: the gates are the answer\'s, not the page\'s', async () => {
    pane(PLACES.direct)
    await screen.findByRole('tab', { name: EN['ops.argo.tab_diff'] })
    expect(screen.getByTestId('argo-sync')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: EN['ops.argo.tab_map'] }))
    await screen.findByTestId('argo-map')
    for (const id of ['argo-map-restart', 'argo-map-sync', 'argo-map-sync-app']) expect(screen.getAllByTestId(id).length).toBeGreaterThan(0)
  })

  it('the kinds that restart are the answer\'s: an answer without Deployment shows no restart on a Deployment\'s card or sheet', async () => {
    const other = { ...PLACES.direct, restartKinds: { direct: ['StatefulSet'], platform: [] } }
    pane(other)
    fireEvent.click(await screen.findByRole('tab', { name: EN['ops.argo.tab_map'] }))
    await screen.findByTestId('argo-map')
    expect(screen.queryByTestId('argo-map-restart')).toBeNull()
    expect(screen.getAllByTestId('argo-map-sync').length).toBeGreaterThan(0)
    sheet(other, DEP)
    expect(screen.queryByTestId('argo-node-restart')).toBeNull()
    sheet(PLACES.direct, DEP)
    expect(screen.getByTestId('argo-node-restart')).toBeInTheDocument()
    // Through the platform with a direct connection saved, a Deployment's restart goes through the platform (with its
    // reason); another kind's directly: offered either way, as Rust says.
    expect(PLACES.both.argocd.rows.find((row) => row.op === 'argocd_restart' && row.of === 'kinds')?.via).toBe('platform')
    expect(PLACES.both.argocd.rows.find((row) => row.op === 'argocd_restart' && row.of === 'otherKinds')?.via).toBe('direct')
  })

  it('without the log or the events: no such tab on the app, no such button on a version\'s card, and neither is read', async () => {
    pane(without(PLACES.direct, 'argocd_logs', 'argocd_events'))
    await screen.findByRole('tab', { name: EN['ops.argo.tab_map'] })
    expect(screen.getAllByRole('tab').map((one) => one.textContent)).not.toContain(EN['ops.argo.tab_logs'])
    fireEvent.click(screen.getByRole('tab', { name: EN['ops.argo.tab_map'] }))
    await screen.findByTestId('argo-map')
    expect(screen.queryByTestId('argo-map-open-logs')).toBeNull()
    expect(screen.queryByTestId('argo-map-open-events')).toBeNull()
    expect(callsOf('argocd_logs')).toEqual([])
    expect(callsOf('argocd_events')).toEqual([])
  })

  it('an expired token with no direct connection: the app list is not asked for, and the page says why in Rust\'s words', async () => {
    pane(PLACES.expiredOnly)
    const why = whyNot(PLACES.expiredOnly, 'argocd_list_apps')!
    expect(why.code).toBe('PLATFORM_TOKEN_EXPIRED')
    expect(await screen.findByText(why.message_en, { exact: false })).toBeInTheDocument()
    expect(tauri.calls.filter((call) => call.cmd.startsWith('argocd_'))).toEqual([])
  })

  it('a resource\'s sheet through the platform: its events are asked with its kind, its manifest read, its links not; a Deployment restarts, nothing syncs', async () => {
    sheet(PLACES.platformOnly, DEP, { pods: [POD], workload: DEP })
    const drawer = screen.getByTestId('argo-node-drawer')
    expect(tabsOf(drawer)).toEqual(['argo-node-tab-summary', 'argo-node-tab-events', 'argo-node-tab-logs'])
    expect((await within(drawer).findByTestId('argo-node-manifest')).textContent).toContain('replicas: 2')
    await waitFor(() => expect(callsOf('argocd_events')).toEqual([{ site: 'SA', env: 'QAT', app: 'shop', kind: 'Deployment', resource: 'cart', namespace: 'shop', uid: 'dep' }]))
    expect(callsOf('argocd_manifest')).toHaveLength(1)
    expect(callsOf('argocd_links')).toEqual([])
    expect(within(drawer).getByTestId('argo-node-restart')).toBeInTheDocument()
    for (const id of ['argo-node-sync', 'argo-node-restart-pod']) expect(within(drawer).queryByTestId(id)).toBeNull()
  })

  it('a kind the platform does not show (no direct connection): 概要 only, and neither events, manifest nor links are asked for', async () => {
    sheet(PLACES.platformOnly, SECRET, { initialTab: 'events' })
    const drawer = screen.getByTestId('argo-node-drawer')
    expect(tabsOf(drawer)).toEqual(['argo-node-tab-summary'])
    expect(within(drawer).getByTestId('argo-node-tab-summary').getAttribute('aria-selected')).toBe('true')
    await settle()
    expect(within(drawer).queryByTestId('argo-node-manifest')).toBeNull()
    expect(tauri.calls.filter((call) => call.cmd.startsWith('argocd_'))).toEqual([])
    // With a direct connection saved the same kind is read directly.
    sheet(PLACES.both, SECRET)
    await waitFor(() => expect(callsOf('argocd_manifest')).toHaveLength(1))
    expect(callsOf('argocd_events')).toHaveLength(1)
    expect(callsOf('argocd_links')).toHaveLength(1)
  })

  it('a pod\'s sheet without its reads: no 事件 / 日志 tab (a sheet asked to open on its log opens on 概要), no restart, and the pod is not asked for', async () => {
    const caps = without(PLACES.direct, 'argocd_logs', 'argocd_events', 'argocd_restart_pod', 'argocd_pod', 'argocd_sync_resource')
    sheet(caps, POD, { initialTab: 'logs', workload: DEP })
    const drawer = screen.getByTestId('argo-node-drawer')
    expect(tabsOf(drawer)).toEqual(['argo-node-tab-summary'])
    expect(within(drawer).queryByTestId('argo-node-restart-pod')).toBeNull()
    expect(within(drawer).queryByTestId('argo-node-sync')).toBeNull()
    expect(await within(drawer).findByText(WHY.message_en, { exact: false })).toBeInTheDocument()
    for (const cmd of ['argocd_pod', 'argocd_events', 'argocd_logs']) expect(callsOf(cmd)).toEqual([])
    // Directly, all of it.
    sheet(PLACES.direct, POD, { workload: DEP })
    const whole = screen.getAllByTestId('argo-node-drawer')[1]!
    expect(tabsOf(whole)).toEqual(['argo-node-tab-summary', 'argo-node-tab-events', 'argo-node-tab-logs'])
    expect(within(whole).getByTestId('argo-node-restart-pod')).toBeInTheDocument()
    expect(within(whole).getByTestId('argo-node-sync')).toBeInTheDocument()
    await waitFor(() => expect(callsOf('argocd_pod')).toHaveLength(1))
  })

  it('an AI report on a pod offers its 「重启 Pod」 draft only where a pod can be restarted', async () => {
    setAgentTasksShownForTests(true)
    const run = { id: 'r1', templateId: 'builtin-pod', templateName: 'Pod', site: 'SA', env: 'QAT', target: { kind: 'pod', name: POD.name, detail: '' }, agent: 'claude', origin: 'pod', startedAt: 0, maxMinutes: 3, maxToolCalls: 30, usage: { ms: 1, toolCalls: 1 }, denied: 0,
      report: { summary: 'crash', findings: [], incomplete: [], drafts: [{ action: 'restart_pod', label: '', reason: '' }], parsed: true } }
    tauri.answer = (cmd, args) => (cmd === 'agent_task_runs' ? [{ ...run, status: 'running' }] : cmd === 'agent_task_run' ? { run: { ...run, status: 'done' }, events: [] } : answerArgo(cmd, args))
    try {
      const view = sheet(PLACES.direct, POD)
      expect(await screen.findByTestId('triage-draft-restart_pod')).toBeInTheDocument()
      view.unmount()
      sheet(without(PLACES.direct, 'argocd_restart_pod'), POD)
      await waitFor(() => expect(asked('agent_task_run')).toHaveLength(2))
      await settle()
      expect(screen.queryByTestId('triage-draft-restart_pod')).toBeNull()
    } finally { setAgentTasksShownForTests(false) }
  })

  it('a workload\'s state line is read only where it can be', async () => {
    sheet(without(PLACES.direct, 'argocd_workload'), DEP)
    await screen.findByTestId('argo-node-manifest')
    expect(callsOf('argocd_workload')).toEqual([])
    expect(screen.queryByTestId('argo-workload-state')).toBeNull()
    sheet(PLACES.direct, DEP)
    expect(await screen.findByTestId('argo-workload-state')).toBeInTheDocument()
    expect(callsOf('argocd_workload')).toHaveLength(1)
  })

  it('a manifest the platform masked says so under its title; the platform\'s marks are not shown as part of the YAML', async () => {
    tauri.answer = (cmd, args) => (cmd === 'argocd_manifest' ? { ...MANIFEST, masked: true, envHidden: true } : answerArgo(cmd, args))
    sheet(PLACES.platformOnly, DEP)
    const manifest = await screen.findByTestId('argo-node-manifest')
    expect(manifest.textContent).toContain('replicas: 2')
    expect(manifest.querySelector('pre')!.textContent).not.toMatch(/masked|envHidden/)
    expect(screen.getByTestId('argo-manifest-hidden').textContent).toBe(`${EN['ops.argo.node.manifest_masked']} ${EN['ops.argo.node.manifest_env_hidden']}`)
    // Chinese sentences follow each other with no space.
    cleanup()
    setLanguage('zh', { remember: false })
    try {
      sheet(PLACES.platformOnly, DEP)
      expect((await screen.findByTestId('argo-manifest-hidden')).textContent).toBe(`${ZH['ops.argo.node.manifest_masked']}${ZH['ops.argo.node.manifest_env_hidden']}`)
    } finally { setLanguage('en', { remember: false }) }
  })

  it('「看原因」 of a stuck rollout opens its events: not there where its events cannot be read', async () => {
    const rolling = (): ArgoAppDetail => ({ ...detail('shop'), health: 'Progressing', tree: [{ ...DEP, health: 'Progressing' }, RS, { ...POD, health: 'Progressing', reason: null }],
      blocking: [{ kind: 'Deployment', name: 'cart', namespace: 'shop', reason: 'FailedCreate', message: 'exceeded quota', count: 5, last: new Date().toISOString() }] })
    tauri.answer = (cmd, args) => (cmd === 'argocd_app' ? rolling() : answerArgo(cmd, args))
    const view = pane(PLACES.direct)
    fireEvent.click(await screen.findByRole('tab', { name: EN['ops.argo.tab_map'] }))
    expect(await screen.findByTestId('argo-map-stuck-why')).toBeInTheDocument()
    view.unmount()
    resetOpsCache()
    pane(without(PLACES.direct, 'argocd_events'))
    fireEvent.click(await screen.findByRole('tab', { name: EN['ops.argo.tab_map'] }))
    await screen.findByTestId('argo-map-lead')
    expect(screen.queryByTestId('argo-map-stuck-why')).toBeNull()
  })

  it('an answer that changes under the page (a token that expired) is followed: the app picked stays picked, its buttons go', async () => {
    const page = (caps: Capabilities) => <Caps.Provider value={caps}><ArgoPane place={PLACE} argoUrl={null} /></Caps.Provider>
    tauri.answer = (cmd, args) => (cmd === 'argocd_list_apps' ? [app('shop'), app('pay')] : answerArgo(cmd, args))
    const view = render(page(PLACES.direct))
    fireEvent.click((await screen.findAllByTestId('argo-app-row')).find((row) => row.textContent?.includes('pay'))!)
    await waitFor(() => expect(callsOf('argocd_app').at(-1)).toEqual({ site: 'SA', env: 'QAT', app: 'pay' }))
    expect(await screen.findByTestId('argo-sync')).toBeInTheDocument()
    const lists = callsOf('argocd_list_apps').length
    view.rerender(page(PLACES.viewOnly))
    await waitFor(() => expect(callsOf('argocd_list_apps').length).toBeGreaterThan(lists))
    await waitFor(() => expect(screen.queryByTestId('argo-sync')).toBeNull())
    expect(screen.getAllByTestId('argo-app-row').find((row) => row.getAttribute('aria-current') === 'true' || row.getAttribute('aria-selected') === 'true')?.textContent).toContain('pay')
    expect(callsOf('argocd_app').at(-1)).toEqual({ site: 'SA', env: 'QAT', app: 'pay' })
  })

  it('a tab open when its read goes away is not left drawn: the app falls back to 关系图, a sheet to 概要', async () => {
    const page = (caps: Capabilities) => <Caps.Provider value={caps}><ArgoPane place={PLACE} argoUrl={null} /></Caps.Provider>
    const view = render(page(PLACES.direct))
    fireEvent.click(await screen.findByRole('tab', { name: EN['ops.argo.tab_logs'] }))
    expect(await screen.findByTestId('argo-logs')).toBeInTheDocument()
    view.rerender(page(without(PLACES.direct, 'argocd_logs')))
    await waitFor(() => expect(screen.queryByTestId('argo-logs')).toBeNull())
    expect(screen.getByRole('tab', { name: EN['ops.argo.tab_map'] }).getAttribute('aria-selected')).toBe('true')
    view.unmount()
    const drawer = (caps: Capabilities) => (
      <Caps.Provider value={caps}>
        <ArgoNodeDrawer place={PLACE} app="shop" node={POD} owner={null} workload={DEP} pods={[]} trouble={false} initialTab="logs" onAct={() => undefined} onClose={() => undefined} />
      </Caps.Provider>)
    const sheetView = render(drawer(PLACES.direct))
    expect(screen.getByTestId('argo-node-tab-logs').getAttribute('aria-selected')).toBe('true')
    sheetView.rerender(drawer(without(PLACES.direct, 'argocd_logs')))
    expect(tabsOf(screen.getByTestId('argo-node-drawer'))).toEqual(['argo-node-tab-summary', 'argo-node-tab-events'])
    expect(screen.getByTestId('argo-node-tab-summary').getAttribute('aria-selected')).toBe('true')
  })

  it('a manifest read whole has no such note', async () => {
    sheet(PLACES.direct, DEP)
    await screen.findByTestId('argo-node-manifest')
    expect(screen.queryByTestId('argo-manifest-hidden')).toBeNull()
  })
})

// --- Vault -------------------------------------------------------------------------------------------

const MASK = '*******'
let masked: boolean
const secretOf = (path: unknown) => ({ path, data: masked ? { DB_HOST: MASK, DB_PASSWORD: MASK } : { DB_HOST: 'pg.example.net:5432', DB_PASSWORD: 'fake-password-0000' }, version: 4, createdTime: null, deleted: false, destroyed: false, ...(masked ? { masked: true } : {}) })
const FOLDERS: Record<string, string[]> = { '': ['team/', 'shared/', 'top'], 'team/': ['inner/', 'api'], 'team/inner/': ['deep'], 'shared/': ['common'] }
const answerVault = (cmd: string, args: Record<string, unknown>): unknown => {
  const a = (args.args ?? {}) as Record<string, unknown>
  if (cmd === 'sites_list') return sites
  if (cmd === 'vault_mounts') return [{ path: 'kv', version: '2' }]
  if (cmd === 'vault_list') return FOLDERS[String(a.path)] ?? []
  if (cmd === 'vault_read') return secretOf(a.path)
  if (cmd === 'vault_versions') return { path: a.path, currentVersion: 4, updatedTime: null, versions: [{ version: 4, createdTime: null, deletionTime: null, deleted: false, destroyed: false }, { version: 3, createdTime: null, deletionTime: null, deleted: true, destroyed: false }] }
  if (cmd === 'ai_permissions_list') return []
  return undefined
}
const vault = (caps: Capabilities | null, onCompare = (): void => undefined) => render(<Caps.Provider value={caps}><VaultPane place={PLACE} vaultUrl={null} onCompare={onCompare} /></Caps.Provider>)

describe('Vault through the platform: a folder is read when it is opened', () => {
  beforeEach(() => { masked = false; tauri.answer = answerVault })

  it('reads the mount\'s top only, then just the folder opened: never the folders inside it', async () => {
    vault(PLACES.platformOnly)
    await screen.findByTestId('vault-folder')
    await waitFor(() => expect(texts('vault-folder-row')).toEqual(['team', 'shared']))
    expect(texts('vault-secret-row')).toEqual(['top'])
    expect(listed()).toEqual([''])
    fireEvent.click(screen.getAllByTestId('vault-folder-row')[0]!)
    await waitFor(() => expect(texts('vault-folder-row')).toEqual(['inner']))
    expect(texts('vault-secret-row')).toEqual(['api'])
    expect(listed()).toEqual(['', 'team/'])
    // Up and in again: what was read stays, nothing is read twice.
    fireEvent.click(screen.getByTestId('vault-folder-back'))
    expect(texts('vault-folder-row')).toEqual(['team', 'shared'])
    fireEvent.click(screen.getAllByTestId('vault-folder-row')[0]!)
    expect(texts('vault-secret-row')).toEqual(['api'])
    expect(listed()).toEqual(['', 'team/'])
    // The secret opens at its whole path; the platform gives no time, so none is said.
    fireEvent.click(screen.getByTestId('vault-secret-row'))
    await waitFor(() => expect(screen.getByTestId('vault-json').textContent).toContain('fake-password-0000'))
    expect(callsOf('vault_read')).toEqual([{ site: 'SA', env: 'QAT', mount: 'kv', path: 'team/api' }])
    expect(screen.getByTestId('vault-secret').querySelector('header p')!.textContent).toBe('kv/team/api')
    expect(screen.getByTestId('vault-version').parentElement!.textContent).toBe('Version 4')
    expect(listed()).toEqual(['', 'team/'])
  })

  it('刷新 reads the top and the folder open again, nothing else; a link to a folder opens it', async () => {
    render(<Caps.Provider value={PLACES.platformOnly}><VaultPane place={PLACE} vaultUrl={null} onCompare={() => undefined} open={{ mount: 'kv', path: 'team/' }} /></Caps.Provider>)
    await waitFor(() => expect(texts('vault-secret-row')).toEqual(['api']))
    expect(screen.getByTestId('vault-folder-back').textContent).toContain('team/')
    expect(listed().sort()).toEqual(['', 'team/'])
    const refresh = within(screen.getByTestId('vault-list')).getByRole('button', { name: EN['ops.common.refresh'] })
    await waitFor(() => expect(refresh).toBeEnabled())
    fireEvent.click(refresh)
    await waitFor(() => expect(listed()).toHaveLength(4))
    expect(listed().sort()).toEqual(['', '', 'team/', 'team/'])
  })

  it('a folder that could not be read says so while it is the one open, and only then', async () => {
    tauri.answer = (cmd, args) => (cmd === 'vault_list' && (args.args as Record<string, unknown>).path === 'shared/' ? Promise.reject(WHY) : answerVault(cmd, args))
    vault(PLACES.platformOnly)
    await waitFor(() => expect(texts('vault-folder-row')).toEqual(['team', 'shared']))
    fireEvent.click(screen.getAllByTestId('vault-folder-row')[1]!)
    const note = await screen.findByTestId('vault-folders-failed')
    expect(note.textContent).toContain(EN['ops.vault.folder_failed'])
    expect(note.textContent).toContain(WHY.message_en)
    fireEvent.click(screen.getByTestId('vault-folder-back'))
    expect(screen.queryByTestId('vault-folders-failed')).toBeNull()
  })

  it('the page with nothing picked says how it is browsed here: a folder at a time', async () => {
    vault(PLACES.platformOnly)
    const pick = await screen.findByTestId('vault-pick')
    expect(pick.textContent).toContain(EN['ops.vault.pick_folder_title'])
    expect(pick.textContent).toContain(EN['ops.vault.step_folder'])
  })

  it('a new secret through the platform (a direct connection added too) asks its 原因 and sends it; it shows in its folder, which is read again alone', async () => {
    let written = false
    tauri.answer = (cmd, args) => {
      const a = (args.args ?? {}) as Record<string, unknown>
      if (cmd === 'vault_write') { written = true; return { version: 1 } }
      if (cmd === 'vault_list' && a.path === 'team/' && written) return ['inner/', 'api', 'fresh']
      if (cmd === 'vault_read' && a.path === 'team/fresh' && !written) return null
      return answerVault(cmd, args)
    }
    vault(PLACES.both)
    await waitFor(() => expect(texts('vault-folder-row')).toEqual(['team', 'shared']))
    fireEvent.click(screen.getByRole('button', { name: EN['ops.vault.new'] }))
    fireEvent.change(screen.getByTestId('vault-new').querySelector('input')!, { target: { value: 'team/fresh' } })
    fireEvent.click(screen.getByRole('button', { name: EN['ops.vault.review'] }))
    // Rust's answer for this place sends a new secret through the platform: the review asks its 原因.
    fireEvent.change(await screen.findByTestId('vault-review-reason-input'), { target: { value: '新服务上线要的配置' } })
    fireEvent.click(screen.getByTestId('vault-save'))
    await waitFor(() => expect(texts('vault-secret-row')).toEqual(['api', 'fresh']))
    expect(callsOf('vault_write')).toEqual([expect.objectContaining({ path: 'team/fresh', cas: 0, reason: '新服务上线要的配置' })])
    expect(screen.getByTestId('vault-folder-back').textContent).toContain('team/')
    // The top when the page opened; the top and the new secret's folder, once each, after the save.
    expect(listed()).toEqual(['', '', 'team/'])
  })

  it('reached directly the same mount is walked whole, into lanes', async () => {
    vault(PLACES.direct)
    await waitFor(() => expect(listed().sort()).toEqual(['', 'shared/', 'team/', 'team/inner/']))
    expect(screen.queryByTestId('vault-folder')).toBeNull()
  })

  it('what was seen one way is not drawn the other way while the list is read again; the same way it is', async () => {
    vault(PLACES.direct)
    await waitFor(() => expect(listed()).toHaveLength(4))
    await settle()
    cleanup()
    const waiting = (cmd: string, args: Record<string, unknown>): unknown => (cmd === 'vault_list' ? new Promise(() => undefined) : answerVault(cmd, args))
    tauri.answer = waiting
    vault(PLACES.platformOnly)
    await screen.findByTestId('vault-list')
    await settle()
    expect(texts('vault-folder-row')).toEqual([])
    cleanup()
    tauri.answer = answerVault
    vault(PLACES.platformOnly)
    await waitFor(() => expect(texts('vault-folder-row')).toEqual(['team', 'shared']))
    await settle()
    cleanup()
    tauri.answer = waiting
    vault(PLACES.platformOnly)
    expect(texts('vault-folder-row')).toEqual(['team', 'shared'])
  })

  it('with no direct connection only a new secret is written (through the platform): 新建, no 编辑 or 按字段修改; what is read can still be copied and compared', async () => {
    const onCompare = vi.fn()
    vault(PLACES.platformOnly, onCompare)
    fireEvent.click((await screen.findAllByTestId('vault-secret-row'))[0]!)
    await screen.findByTestId('vault-json')
    expect(screen.getByRole('button', { name: EN['ops.vault.new'] })).toBeInTheDocument()
    for (const id of ['vault-edit', 'vault-patch-open', 'vault-masked-note']) expect(screen.queryByTestId(id)).toBeNull()
    expect(within(screen.getByTestId('vault-json')).queryByRole('button', { name: EN['json.edit'] })).toBeNull()
    expect(within(screen.getByTestId('vault-json')).getAllByRole('button', { name: EN['json.copy_value'] }).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByTestId('vault-copy-json'))
    expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('vault-compare-open'))
    expect(onCompare).toHaveBeenCalledWith('top', 'kv')
  })

  it('reached directly every one of them is there', async () => {
    vault(PLACES.direct)
    await waitFor(() => expect(listed()).toHaveLength(4))
    expect(screen.getByRole('button', { name: EN['ops.vault.new'] })).toBeInTheDocument()
    fireEvent.click(await screen.findByText('top'))
    await screen.findByTestId('vault-json')
    for (const id of ['vault-edit', 'vault-patch-open', 'vault-copy-json', 'vault-compare-open', 'vault-versions-open']) expect(screen.getByTestId(id)).toBeInTheDocument()
    expect(within(screen.getByTestId('vault-json')).getAllByRole('button', { name: EN['json.edit'] }).length).toBeGreaterThan(0)
  })

  it('where a secret\'s versions cannot be listed there is no 版本', async () => {
    vault(without(PLACES.direct, 'vault_versions'))
    fireEvent.click(await screen.findByText('top'))
    await screen.findByTestId('vault-json')
    expect(screen.queryByTestId('vault-versions-open')).toBeNull()
    expect(screen.getByTestId('vault-edit')).toBeInTheDocument()
  })

  it('an expired token with no direct connection: nothing is asked of Vault, and the page says why in Rust\'s words', async () => {
    vault(PLACES.expiredOnly)
    const why = whyNot(PLACES.expiredOnly, 'vault_mounts')!.message_en
    // Said once in the detail, and again in red at the status bar's end.
    await waitFor(() => expect(screen.getByTestId('ops-problem')).toHaveTextContent(why))
    expect(screen.getByTestId('vault-status-error')).toHaveTextContent(why)
    expect(tauri.calls.filter((call) => call.cmd.startsWith('vault_'))).toEqual([])
  })
})

describe('a secret the platform masked', () => {
  beforeEach(() => { masked = true; tauri.answer = answerVault })

  it('says so in the owner\'s words, in both languages', () => {
    expect(ZH['ops.vault.masked_note']).toBe('平台只给看：不能新建、修改或重启。密钥值显示为 *******，不能复制或对比。')
    expect(EN['ops.vault.masked_note']).toContain(MASK)
    // Settings says the same sentence after its 平台只给看 label.
    expect(`${ZH['ops.creds.plat_view_only']}：${ZH['ops.creds.plat_view_only_note']}`).toBe(ZH['ops.vault.masked_note'])
    expect(EN['ops.vault.masked_note']).toBe(`The platform only lets you view: ${EN['ops.creds.plat_view_only_note'].replace(/^N/, 'n')}`)
  })

  it('shows the notice and has no 编辑, no change in place, no 复制 JSON, no 和别处对比, no 按字段修改; its versions can still be looked at', async () => {
    vault(PLACES.viewOnly)
    fireEvent.click((await screen.findAllByTestId('vault-secret-row'))[0]!)
    const json = await screen.findByTestId('vault-json')
    expect(screen.getByTestId('vault-masked-note').textContent).toBe(EN['ops.vault.masked_note'])
    for (const id of ['vault-edit', 'vault-copy-json', 'vault-compare-open', 'vault-patch-open']) expect(screen.queryByTestId(id)).toBeNull()
    expect(within(json).queryByRole('button', { name: EN['json.edit'] })).toBeNull()
    expect(within(json).queryByRole('button', { name: EN['json.copy_value'] })).toBeNull()
    // A double click or Enter on a value opens no editor.
    const row = within(json).getAllByTestId('json-row').find((one) => one.dataset.path === 'DB_PASSWORD')!
    fireEvent.doubleClick(row)
    fireEvent.keyDown(within(json).getByTestId('json-lines'), { key: 'Enter' })
    expect(within(json).queryByRole('textbox', { name: /DB_PASSWORD/ })).toBeNull()
    expect(screen.queryByTestId('vault-inline-pending')).toBeNull()
    expect(screen.getByTestId('vault-versions-open')).toBeInTheDocument()
  })

  it('the note on what the AI may do never says it can change values where nothing can be changed; the JSON\'s key hints offer no value to copy', async () => {
    // The AI's read of values is vault.reveal_values (vault_read_values), not read_value.
    const writes = [{ module: 'vault', op: 'reveal_values', default: 'deny', needsSite: true, perm: 'allow', invalid: false, overrides: [], tools: [] }, { module: 'vault', op: 'write_value', default: 'deny', needsSite: true, perm: 'ask', invalid: false, overrides: [], tools: [] }]
    tauri.answer = (cmd, args) => (cmd === 'ai_permissions_list' ? writes : answerVault(cmd, args))
    const view = vault(PLACES.viewOnly)
    fireEvent.click((await screen.findAllByTestId('vault-secret-row'))[0]!)
    // A masked value is never handed to the AI (PLATFORM_MASKED), whatever read_value says: names only.
    await waitFor(() => expect(screen.getByTestId('vault-ai-note').textContent).toContain(EN['ops.vault.ai_names_only']))
    // The keys are said in the status bar (here, outside the frame, under the page), not in the JSON's own line.
    expect(within(screen.getByTestId('vault-json')).queryByTestId('json-status')).toBeNull()
    expect(screen.getByTestId('vault-status-hints').textContent).not.toContain(EN['json.hint_value'])
    expect(screen.getByTestId('vault-status-hints').textContent).toContain(EN['json.hint_path'])
    view.unmount()
    // Directly, where values can be changed, the same permissions read as they are.
    masked = false
    vault(PLACES.direct)
    fireEvent.click(await screen.findByText('top'))
    await waitFor(() => expect(screen.getByTestId('vault-ai-note').textContent).toContain(EN['ops.vault.ai_reads_writes']))
    expect(screen.getByTestId('vault-status-hints').textContent).toContain(EN['json.hint_value'])
  })

  it('a masked secret is masked whatever else the place allows: a direct connection for writes does not bring 编辑 back', async () => {
    vault(PLACES.both)
    fireEvent.click((await screen.findAllByTestId('vault-secret-row'))[0]!)
    await screen.findByTestId('vault-json')
    expect(allowed(PLACES.both, 'vault_write', 'existing')).toBe(true)
    for (const id of ['vault-edit', 'vault-copy-json', 'vault-compare-open', 'vault-patch-open']) expect(screen.queryByTestId(id)).toBeNull()
    expect(screen.getByTestId('vault-masked-note')).toBeInTheDocument()
  })

  it('its versions: a deleted one is Rust\'s word (the platform gives no deletion time); nothing there deletes, restores or destroys', async () => {
    vault(PLACES.viewOnly)
    fireEvent.click((await screen.findAllByTestId('vault-secret-row'))[0]!)
    fireEvent.click(await screen.findByTestId('vault-versions-open'))
    await waitFor(() => expect(screen.getAllByTestId('vault-version-row')).toHaveLength(2))
    const [current, old] = screen.getAllByTestId('vault-version-row') as [HTMLElement, HTMLElement]
    expect(old.textContent).toContain(EN['ops.vault.deleted_short'])
    expect(current.textContent).not.toContain(EN['ops.vault.deleted_short'])
    expect(within(current).getByTestId('vault-version-view')).toBeInTheDocument()
    expect(within(old).queryByTestId('vault-version-view')).toBeNull()
    for (const id of ['vault-version-delete', 'vault-version-undelete', 'vault-version-destroy']) expect(screen.queryByTestId(id)).toBeNull()
  })

  it('directly, a deleted version can be restored and any destroyed', async () => {
    masked = false
    vault(PLACES.direct)
    fireEvent.click(await screen.findByText('top'))
    fireEvent.click(await screen.findByTestId('vault-versions-open'))
    await waitFor(() => expect(screen.getAllByTestId('vault-version-row')).toHaveLength(2))
    const [current, old] = screen.getAllByTestId('vault-version-row') as [HTMLElement, HTMLElement]
    expect(within(current).getByTestId('vault-version-delete')).toBeInTheDocument()
    expect(within(old).getByTestId('vault-version-undelete')).toBeInTheDocument()
    expect(screen.getAllByTestId('vault-version-destroy')).toHaveLength(2)
  })

  it('the JSON of a masked value copies its key and path, never the value: no button, no menu item, no ⌘C', () => {
    render(<JsonViewer value={{ DB_PASSWORD: MASK }} label="secret" testId="json" masked />)
    const row = screen.getAllByTestId('json-row').find((one) => one.dataset.path === 'DB_PASSWORD')!
    expect(within(row).queryByRole('button', { name: EN['json.copy_value'] })).toBeNull()
    fireEvent.click(row)
    fireEvent.keyDown(screen.getByTestId('json-lines'), { key: 'c', metaKey: true })
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
    fireEvent.contextMenu(row)
    const items = within(screen.getByTestId('json-row-menu')).getAllByRole('menuitem').map((one) => one.textContent)
    expect(items.some((text) => text?.includes(EN['json.copy_key']))).toBe(true)
    expect(items.some((text) => text?.includes(EN['json.copy_path']))).toBe(true)
    expect(items.some((text) => text?.includes(EN['json.copy_value']) || text?.includes(EN['json.copy_pair']))).toBe(false)
  })

  it('the JSON of a real value copies it as before', () => {
    render(<JsonViewer value={{ DB_PASSWORD: 'fake-password-0000' }} label="secret" testId="json" />)
    const row = screen.getAllByTestId('json-row').find((one) => one.dataset.path === 'DB_PASSWORD')!
    expect(within(row).getByRole('button', { name: EN['json.copy_value'] })).toBeInTheDocument()
    fireEvent.click(row)
    fireEvent.keyDown(screen.getByTestId('json-lines'), { key: 'c', metaKey: true })
    expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1)
    fireEvent.contextMenu(row)
    const items = within(screen.getByTestId('json-row-menu')).getAllByRole('menuitem').map((one) => one.textContent)
    expect(items.some((text) => text?.includes(EN['json.copy_value']))).toBe(true)
    expect(items.some((text) => text?.includes(EN['json.copy_pair']))).toBe(true)
  })
})

// --- the compare --------------------------------------------------------------------------------------

describe('comparing with a place the platform serves', () => {
  const LEFT: VaultLoc = { site: 'SA', env: 'UAT', mount: 'kv', path: 'team/api' }
  const RIGHT: VaultLoc = { site: 'SA', env: 'QAT', mount: 'kv2', path: 'team/web' }
  const BOTH = [{ site: 'SA', env: 'UAT' }, { site: 'SA', env: 'QAT' }]
  let right: Capabilities
  let rightMasked: boolean
  beforeEach(() => {
    right = PLACES.viewOnly
    rightMasked = true
    tauri.answer = (cmd, args) => {
      const a = (args.args ?? {}) as Record<string, unknown>
      if (cmd === 'sites_list') return sites
      if (cmd === 'ops_capabilities') return args.env === 'UAT' ? PLACES.direct : right
      if (cmd === 'vault_read') return a.env === 'UAT' ? { path: a.path, data: { A: '1', ONLY_LEFT: 'x' }, version: 2, createdTime: '2026-11-28T10:02:00Z', deleted: false, destroyed: false }
        : { path: a.path, data: rightMasked ? { A: MASK, ONLY_RIGHT: MASK } : { A: '2', ONLY_RIGHT: 'y' }, version: 7, createdTime: null, deleted: false, destroyed: false, ...(rightMasked ? { masked: true } : {}) }
      return undefined
    }
  })
  const compare = () => render(<VaultCompare places={BOTH} left={LEFT} right={RIGHT} onLocs={() => undefined} />)

  it('a masked side is not compared: only why (平台只给看), no value or field shown, nothing to copy across', async () => {
    compare()
    const refused = await screen.findByTestId('vault-compare-masked')
    expect(screen.getByTestId('vault-compare-masked-note').textContent).toBe(EN['ops.compare.masked_one'].replace('{side}', EN['ops.compare.right']))
    expect(callsOf('vault_compare_keys')).toEqual([])
    // No diff of values, so no copy chip, no edit, no 复制 JSON of a side, and no field named.
    expect(screen.queryByTestId('json-diff')).toBeNull()
    expect(refused.textContent).not.toContain(MASK.repeat(2))
    expect(refused.textContent).not.toContain('ONLY_LEFT')
    expect(screen.queryByRole('button', { name: new RegExp(EN['json.copy_right']) })).toBeNull()
    expect(screen.queryByRole('button', { name: EN['ops.compare.more'] })).toBeNull()
    // The platform gives no time for its side: the version stands alone.
    expect(screen.getByTestId('loc-R').textContent).toMatch(/v7$/)
    expect(screen.getByTestId('loc-L').textContent).toMatch(/v2 · 2026-11-28 18:02/)
    // Each side is asked what can be done there once, and read once.
    expect(asked('ops_capabilities')).toEqual([{ site: 'SA', env: 'UAT' }, { site: 'SA', env: 'QAT' }])
    expect(callsOf('vault_read')).toHaveLength(2)
  })

  it('both sides masked says so', async () => {
    tauri.answer = ((before) => (cmd: string, args: Record<string, unknown>) => (cmd === 'vault_read' ? { path: 'p', data: { A: MASK }, version: 1, createdTime: null, deleted: false, destroyed: false, masked: true } : before(cmd, args)))(tauri.answer)
    compare()
    expect((await screen.findByTestId('vault-compare-masked-note')).textContent).toBe(EN['ops.compare.masked_both'])
  })

  it('a side that cannot be written takes no copy: no chip towards it and no "copy everything" to it; the other side still does', async () => {
    right = PLACES.platformOnly
    rightMasked = false
    compare()
    await screen.findByTestId('json-diff')
    expect(screen.queryAllByRole('button', { name: new RegExp(EN['json.copy_right']) })).toEqual([])
    expect(screen.getAllByRole('button', { name: new RegExp(EN['json.copy_left']) }).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: EN['ops.compare.more'] }))
    const items = within(screen.getByTestId('more-menu')).getAllByRole('menuitem').map((one) => one.textContent)
    expect(items.some((text) => text?.includes(EN['ops.compare.all_to_left']))).toBe(true)
    expect(items.some((text) => text?.includes(EN['ops.compare.all_to_right']))).toBe(false)
    expect(screen.queryByTestId('vault-compare-masked')).toBeNull()
  })

  it('a side where nothing can be read is not asked for: its reason stands in its place', async () => {
    right = PLACES.expiredOnly
    compare()
    expect(await screen.findByText(whyNot(PLACES.expiredOnly, 'vault_read')!.message_en, { exact: false })).toBeInTheDocument()
    expect(callsOf('vault_read')).toEqual([{ site: 'SA', env: 'UAT', mount: 'kv', path: 'team/api' }])
  })

  it('when what can be done at a side could not be read, that is its problem; 重试 asks again and the compare arrives', async () => {
    let fail = true
    tauri.answer = ((before) => (cmd: string, args: Record<string, unknown>) => (cmd === 'ops_capabilities' && args.env === 'QAT' && fail ? Promise.reject({ ...WHY, code: 'PLATFORM_UNREAD', message_en: 'The platform could not be read.' }) : before(cmd, args)))(tauri.answer)
    compare()
    expect(await screen.findByText('The platform could not be read.', { exact: false })).toBeInTheDocument()
    expect(callsOf('vault_read').some((one) => one.env === 'QAT')).toBe(false)
    fail = false
    fireEvent.click(screen.getByRole('button', { name: EN['ops.common.retry'] }))
    expect(await screen.findByTestId('vault-compare-masked')).toBeInTheDocument()
  })
})

describe('picking a secret at a place the platform serves', () => {
  beforeEach(() => {
    masked = false
    tauri.answer = (cmd, args) => (cmd === 'ops_capabilities' ? (args.env === 'QAT' ? PLACES.platformOnly : PLACES.direct) : answerVault(cmd, args))
  })
  const picker = (start: VaultLoc, onPick = vi.fn()) => {
    render(<VaultLocPicker side="R" places={[{ site: 'SA', env: 'QAT' }, { site: 'SA', env: 'UAT' }]} start={start} otherSecret="" otherText="" onPick={onPick} onClose={() => undefined} />)
    return onPick
  }

  it('browses a folder at a time: the top, then each folder as it is opened, and picks the secret at its whole path', async () => {
    const onPick = picker({ site: 'SA', env: 'QAT', mount: 'kv', path: '' })
    const folders = await screen.findByTestId('pick-folders')
    await waitFor(() => expect(within(folders).getAllByTestId('pick-folder').map((one) => one.dataset.folder)).toEqual(['team/', 'shared/']))
    expect(within(screen.getByTestId('pick-secrets')).getByTestId('pick-secret-top')).toBeInTheDocument()
    expect(listed()).toEqual([''])
    fireEvent.click(within(folders).getAllByTestId('pick-folder')[0]!)
    await screen.findByTestId('pick-secret-api')
    expect(listed()).toEqual(['', 'team/'])
    fireEvent.click(screen.getByTestId('pick-secret-api'))
    fireEvent.click(screen.getByRole('button', { name: EN['ops.compare.use_this'] }))
    expect(onPick).toHaveBeenCalledWith({ site: 'SA', env: 'QAT', mount: 'kv', path: 'team/api' })
    // Up: the top again, not read again.
    fireEvent.click(screen.getByTestId('pick-folder-up'))
    expect(within(folders).getAllByTestId('pick-folder').map((one) => one.dataset.folder)).toEqual(['team/', 'shared/'])
    expect(listed()).toEqual(['', 'team/'])
  })

  it('opens on the folder of the secret it starts from: the top and that folder are read, nothing else', async () => {
    picker({ site: 'SA', env: 'QAT', mount: 'kv', path: 'team/api' })
    await screen.findByTestId('pick-secret-api')
    expect(listed().sort()).toEqual(['', 'team/'])
    expect(screen.getByRole('button', { name: EN['ops.compare.use_this'] })).toBeEnabled()
  })

  it('switched from a place reached directly to one through the platform, it reads only the top there, not the whole mount', async () => {
    picker({ site: 'SA', env: 'UAT', mount: 'kv', path: '' })
    await screen.findAllByTestId('pick-lane')
    tauri.calls = []
    fireEvent.click(screen.getByRole('radio', { name: 'SA·QAT' }))
    const folders = await screen.findByTestId('pick-folders')
    await waitFor(() => expect(within(folders).getAllByTestId('pick-folder').map((one) => one.dataset.folder)).toEqual(['team/', 'shared/']))
    await act(async () => { await new Promise((done) => setTimeout(done, 50)) })
    expect(listed()).toEqual([''])
  })

  it('at a place reached directly it walks the mount into lanes, as before', async () => {
    picker({ site: 'SA', env: 'UAT', mount: 'kv', path: '' })
    await screen.findAllByTestId('pick-lane')
    expect(screen.queryByTestId('pick-folders')).toBeNull()
    expect(listed().sort()).toEqual(['', 'shared/', 'team/', 'team/inner/'])
  })
})
