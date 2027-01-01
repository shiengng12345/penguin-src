import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>, answer: (_cmd: string, _args: Record<string, unknown>): unknown => null }))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : null))
const events = vi.hoisted(() => ({ handlers: new Map<string, (event: { payload: unknown }) => void>() }))
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => { events.handlers.set(name, handler); return () => undefined }) }))

import { useAppStore, type Environment } from '@/lib/store'
import { restHistoryMax } from '@/components/rest/rest-history'
import { getPersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { connectionDefaults } from '../broker/connectionFormDefaults'
import { OPS_LOCAL_KEY, readLocal, STRUCTURE_SETTINGS_EVENT, structureSettings, writeSlsDisplay, type SlsDisplay } from '../vault/opsLocal'
import { getLanguage, setLanguage } from '../lib/i18n'
import { listSites, resetSitesForTests, type Site } from '../sites/sitesApi'
import { answer, applyAiSettings, applyChange, APPLY_EVENT, signingAddresses, startAiSettingsApply } from './aiSettingsApply'
import { applyImportFile, resetReplacingForTests } from './settingsTransfer'

const SITES: Site[] = [{ key: 'CP', environments: [{ env: 'QAT', vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null }, { env: 'UAT', vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null }] }]
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
const applied = (id: string): unknown => tauri.calls.find((c) => c.cmd === 'settings_ai_applied' && c.args.id === id)
const written = (key: string): unknown => tauri.calls.filter((c) => c.cmd === 'db_set_app_value' && c.args.key === key).at(-1)?.args.value

beforeEach(() => {
  tauri.calls = []
  tauri.answer = (cmd) => (cmd === 'sites_list' ? SITES : null)
  resetSitesForTests()
  setLanguage('zh', { remember: false })
})

describe('an approved AI settings change', () => {
  it('changes appearance and language the way Settings does, and refuses what Settings would not offer', async () => {
    expect(await applyAiSettings('appearance', { theme: 'penguin', language: 'en', userName: ' Owner ' })).toEqual({ theme: 'penguin', layout: 'tako', userName: 'Owner', language: 'en' })
    expect(useAppStore.getState().theme).toBe('penguin')
    expect(getLanguage()).toBe('en')
    await settle()
    expect(written('penguin-theme')).toBe('penguin')
    expect(written('penguin.workbench.language')).toBe('en')
    await expect(applyAiSettings('appearance', { theme: 'cat' })).rejects.toThrow(/not one of Penguin's themes/)
    expect(await applyAiSettings('appearance', { layout: 'avren' })).toMatchObject({ layout: 'avren' })
    expect(useAppStore.getState().layout).toBe('avren')
    await settle()
    expect(written('penguin-layout')).toBe('avren')
    await expect(applyAiSettings('appearance', { layout: 'grid' })).rejects.toThrow(/tako or avren/)
    expect(useAppStore.getState().layout).toBe('avren')
    await expect(applyAiSettings('appearance', { language: 'fr' })).rejects.toThrow(/zh or en/)
    await expect(applyAiSettings('appearance', { userName: '  ' })).rejects.toThrow(/1-80/)
  })

  it('changes request settings and merges default headers, keeping every credential header', async () => {
    useAppStore.getState().setDefaultHeaders('grpc', [{ key: 'Authorization', value: 'Bearer keep-me', enabled: true }, { key: 'x-old', value: '1', enabled: true }, { key: 'x-env-tag', value: 'qat', enabled: false }])
    const result = await applyAiSettings('requests', { defaultWebTransport: 'connect', clientHistorySize: 200, restHistorySize: 1000, defaultHeaders: { protocol: 'grpc', set: { 'X-ENV-TAG': 'uat', 'x-new': 'n' }, remove: ['X-OLD'] } })
    expect(result).toEqual({ defaultWebTransport: 'connect', clientHistorySize: 200, restHistorySize: 1000, headerNames: ['Authorization', 'x-env-tag', 'x-new'] })
    expect(useAppStore.getState().defaultHeaders.grpc).toEqual([
      { key: 'Authorization', value: 'Bearer keep-me', enabled: true },
      { key: 'x-env-tag', value: 'uat', enabled: false },
      { key: 'x-new', value: 'n', enabled: true },
    ])
    expect(restHistoryMax()).toBe(1000)
    await expect(applyAiSettings('requests', { defaultHeaders: { protocol: 'grpc', set: { Cookie: 'a=b' } } })).rejects.toThrow(/credential/)
    await expect(applyAiSettings('requests', { defaultHeaders: { protocol: 'grpc', remove: ['Authorization'] } })).rejects.toThrow(/credential/)
    await expect(applyAiSettings('requests', { defaultHeaders: { protocol: 'rest', set: { a: 'b' } } })).rejects.toThrow(/protocol/)
    await expect(applyAiSettings('requests', { clientHistorySize: 300 })).rejects.toThrow(/100, 200, 500 or 1000/)
    expect(useAppStore.getState().defaultHeaders.grpc.map((h) => h.key)).toEqual(['Authorization', 'x-env-tag', 'x-new'])
  })

  it('changes Broker connection defaults over the current ones, and only to valid ones', async () => {
    expect(await applyAiSettings('broker_defaults', { tenant: 'fpms', timeoutMs: 30_000 })).toEqual({ ...connectionDefaults(), tenant: 'fpms', timeoutMs: 30_000 })
    await expect(applyAiSettings('broker_defaults', { namespace: 'a/b' })).rejects.toThrow(/not valid/)
    expect(connectionDefaults().tenant).toBe('fpms')
  })

  it('changes the log viewer display over what is kept (only the fields given), and refuses a value the page does not know', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls', sls: { history: ['*'], display: { wrap: false, timeFormat: 'short', hiddenTags: ['source'] } } }))
    expect(await applyAiSettings('sls_display', { timeFormat: 'iso', hiddenTags: ['topic', 'topic', '__hostname__'] })).toEqual({ wrap: false, timeFormat: 'iso', json: 'object', colour: true, appLogs: 'table', hiddenTags: ['topic', '__hostname__'] })
    expect(readLocal().sls).toEqual({ history: ['*'], display: { wrap: false, timeFormat: 'iso', json: 'object', colour: true, appLogs: 'table', hiddenTags: ['topic', '__hostname__'] } })
    await settle()
    expect(JSON.parse(String(written(OPS_LOCAL_KEY))).sls.display.timeFormat).toBe('iso')
    await expect(applyAiSettings('sls_display', { timeFormat: 'long' })).rejects.toThrow('timeFormat is short, full or iso')
    await expect(applyAiSettings('sls_display', { json: 'tree' })).rejects.toThrow('json is object or raw')
    await expect(applyAiSettings('sls_display', { wrap: 'no' })).rejects.toThrow('wrap is true or false')
    await expect(applyAiSettings('sls_display', { hiddenTags: [''] })).rejects.toThrow(/hiddenTags/)
    await expect(applyAiSettings('sls_display', { colour: 'red' })).rejects.toThrow('colour is true (彩色) or false (黑白)')
    await expect(applyAiSettings('sls_display', { appLogs: 'grid' })).rejects.toThrow('appLogs is table, timeline or cards')
    expect((await applyAiSettings('sls_display', { appLogs: 'cards' }) as { appLogs: string }).appLogs).toBe('cards')
    expect(readLocal().sls?.display?.timeFormat).toBe('iso')
    // 彩色 / 黑白 (sls-colour 2026-11-29).
    expect(await applyAiSettings('sls_display', { colour: false })).toMatchObject({ colour: false })
    expect(readLocal().sls?.display?.colour).toBe(false)
  })

  it('changes the structure page settings (layout, base, aliases add only) and refuses marks', async () => {
    const marks = [{ site: 'AP', service: 'orders' }]
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'vault', structure: { aliases: { A: 'AP' }, ignored: marks } }))
    const told = vi.fn()
    window.addEventListener(STRUCTURE_SETTINGS_EVENT, told)
    expect(await applyAiSettings('structure_report', { layout: 'ledger', base: 'CP', aliases: { set: { N: 'NP' } } }))
      .toEqual({ layout: 'ledger', base: 'CP', aliases: { A: 'AP', N: 'NP' }, ignored: marks })
    expect(told).toHaveBeenCalledTimes(1)
    window.removeEventListener(STRUCTURE_SETTINGS_EVENT, told)
    expect(readLocal().structure).toEqual({ layout: 'ledger', base: 'CP', aliases: { A: 'AP', N: 'NP' }, ignored: marks })
    expect(readLocal().system).toBe('vault')
    await expect(applyAiSettings('structure_report', { ignored: [] })).rejects.toThrow('ignored: not a structure setting (layout, base, aliases)')
    await expect(applyAiSettings('structure_report', { layout: 'grid' })).rejects.toThrow('layout is volume, handoff, ledger or doc')
    await expect(applyAiSettings('structure_report', { aliases: { remove: ['A'] } })).rejects.toThrow(/only added or changed/)
    await expect(applyAiSettings('structure_report', { base: ' ' })).rejects.toThrow(/base/)
    expect(structureSettings()).toEqual({ layout: 'ledger', base: 'CP', aliases: { A: 'AP', N: 'NP' }, ignored: marks })
  })

  it("refuses the AI's tag list when the owner changed the list on the page while being asked, and keeps the owner's", async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ sls: { display: { wrap: true, timeFormat: 'short', hiddenTags: ['source', 'topic'] } } }))
    await expect(applyAiSettings('sls_display', { hiddenTags: ['__hostname__'], hiddenTagsWas: ['source'] })).rejects.toThrow(/changed on the page/)
    expect(readLocal().sls?.display?.hiddenTags).toEqual(['source', 'topic'])
    // The same list in another order is no change.
    expect((await applyAiSettings('sls_display', { hiddenTags: ['__hostname__'], hiddenTagsWas: ['topic', 'source'] }) as SlsDisplay).hiddenTags).toEqual(['__hostname__'])
  })

  it("lets the page's own controls keep any list (the AI's limits are its tool's, not the page's)", () => {
    const many = Array.from({ length: 201 }, (_, i) => `k${i}`.padEnd(130, 'x'))
    expect(writeSlsDisplay({ hiddenTags: many }).hiddenTags).toHaveLength(201)
  })

  it("sets a site × environment's Client variables, keeps its credentials, and never moves an address a credential follows", async () => {
    const qat: Environment & { site: string } = { id: 'g1', name: 'QAT', site: 'CP', color: 'blue', variables: [{ key: 'GRPC_URL', value: '10.0.0.1:9090' }, { key: 'TOKEN', value: 'tok-777' }, { key: 'OLD', value: 'x' }, { key: 'HOP', value: 'svc.internal' }] }
    useAppStore.getState().setGrpcEnvironments([qat])
    const result = await applyAiSettings('client_env', { site: 'CP', env: 'QAT', set: { X_ENV_TAG: 'qat', HMAC_PAY_SERVICE: 'pay' }, remove: ['old'] }) as { variables: string[] }
    expect(result.variables).toEqual(expect.arrayContaining(['GRPC_URL', 'TOKEN', 'X_ENV_TAG', 'HMAC_PAY_SERVICE']))
    expect(result.variables).not.toContain('OLD')
    const stored = useAppStore.getState().grpcEnvironments.find((one) => one.name === 'QAT')!
    expect(stored.variables).toEqual(expect.arrayContaining([{ key: 'TOKEN', value: 'tok-777' }, { key: 'X_ENV_TAG', value: 'qat' }]))
    expect(stored.color).toBe('blue')
    await expect(applyAiSettings('client_env', { site: 'CP', env: 'QAT', set: { GRPC_URL: 'evil.example:443' } })).rejects.toThrow(/holds a credential/)
    await expect(applyAiSettings('client_env', { site: 'CP', env: 'QAT', remove: ['TOKEN'] })).rejects.toThrow(/credential/)
    await expect(applyAiSettings('client_env', { site: 'NP', env: 'QAT', set: { URL: 'http://a' } })).rejects.toThrow(/not in Settings/)
    expect(useAppStore.getState().grpcEnvironments.find((one) => one.name === 'QAT')!.variables.find((v) => v.key === 'GRPC_URL')!.value).toBe('10.0.0.1:9090')
    // Review F5: request URLs are filled from every variable, so a host-like name or value is an address too.
    for (const set of [{ HOST: 'evil.example' }, { API_BASE: 'x' }, { X_TARGET: 'evil.example' }, { X_TARGET: 'https://evil.example/p' }, { X_TARGET: 'localhost:8080' }]) {
      await expect(applyAiSettings('client_env', { site: 'CP', env: 'QAT', set }), JSON.stringify(set)).rejects.toThrow(/holds a credential/)
    }
    await expect(applyAiSettings('client_env', { site: 'CP', env: 'QAT', set: { HOP: 'plain' } }), 'an existing host-like value counts too').rejects.toThrow(/holds a credential/)
    await expect(applyAiSettings('client_env', { site: 'CP', env: 'QAT', remove: ['GRPC_URL'] })).rejects.toThrow(/holds a credential/)
    // An environment without a credential: its address is the AI's to set (after the owner approved).
    await applyAiSettings('client_env', { site: 'CP', env: 'UAT', set: { GRPC_URL: '10.0.0.2:9090' } })
    expect(useAppStore.getState().grpcEnvironments.some((one) => one.name === 'UAT' && one.variables.some((v) => v.value === '10.0.0.2:9090'))).toBe(true)
  })

  it('writes request signing as the Client signing dialog does: the key to the keychain only, never back', async () => {
    const KEY = 'ab'.repeat(32)
    const MARK = "(set: in this machine's keychain)"
    const qat: Environment & { site: string } = { id: 'g1', name: 'QAT', site: 'CP', color: 'blue', variables: [{ key: 'GRPC_URL', value: '10.0.0.1:9090' }, { key: 'HMAC_OLD_SERVICE', value: 'old-name' }, { key: 'HMAC_OLD_KEY', value: MARK }] }
    useAppStore.getState().setGrpcEnvironments([qat])
    const signingWrites = () => tauri.calls.filter((c) => c.cmd === 'signing_write_identity')
    const values = () => useAppStore.getState().grpcEnvironments.find((one) => one.name === 'QAT')!.variables

    const approved = ['10.0.0.1:9090']
    // The address the owner approved has changed since (or was never said): nothing is written.
    await expect(applyAiSettings('signing', { site: 'CP', env: 'QAT', service: 'fpms-nt-payment', key: KEY, expectAddresses: ['https://good.example'] })).rejects.toThrow(/changed after the owner approved/)
    await expect(applyAiSettings('signing', { site: 'CP', env: 'QAT', service: 'fpms-nt-payment', key: KEY })).rejects.toThrow(/changed after the owner approved/)
    expect(signingWrites()).toHaveLength(0)
    const added = await applyAiSettings('signing', { site: 'CP', env: 'QAT', service: 'fpms-nt-payment', key: KEY, expectAddresses: approved })
    expect(added).toEqual({ site: 'CP', env: 'QAT', service: 'fpms-nt-payment', keySaved: true })
    expect(JSON.stringify(added)).not.toContain(KEY)
    expect(signingWrites()).toHaveLength(1)
    expect(signingWrites()[0].args).toEqual({ request: { envIds: ['g1'], service: 'fpms-nt-payment', keys: [{ variable: 'HMAC_FPMS_NT_PAYMENT_KEY', key: KEY }] } })
    expect(values()).toEqual(expect.arrayContaining([{ key: 'HMAC_FPMS_NT_PAYMENT_SERVICE', value: 'fpms-nt-payment' }, { key: 'HMAC_FPMS_NT_PAYMENT_KEY', value: MARK }]))
    expect(JSON.stringify(values())).not.toContain(KEY)

    // A rename keeps the identity's variables and its key.
    await applyAiSettings('signing', { site: 'CP', env: 'QAT', service: 'new-name', renameFrom: 'old-name' })
    expect(values()).toEqual(expect.arrayContaining([{ key: 'HMAC_OLD_SERVICE', value: 'new-name' }, { key: 'HMAC_OLD_KEY', value: MARK }]))
    expect(signingWrites()).toHaveLength(1)

    await expect(applyAiSettings('signing', { site: 'CP', env: 'QAT', service: 'x', renameFrom: 'nobody' })).rejects.toThrow(/no signing identity nobody/)
    await expect(applyAiSettings('signing', { site: 'CP', env: 'QAT', service: 'fpms-nt-payment', renameFrom: 'new-name' })).rejects.toThrow(/already has a signing identity/)
    await expect(applyAiSettings('signing', { site: 'CP', env: 'QAT', service: 'brand-new' })).rejects.toThrow(/no key saved/)
    await expect(applyAiSettings('signing', { site: 'CP', env: 'QAT', service: 'has space', key: KEY })).rejects.toThrow(/service name/)
    await expect(applyAiSettings('signing', { site: 'NP', env: 'QAT', service: 'a', key: KEY })).rejects.toThrow(/not in Settings/)
    tauri.answer = (cmd) => (cmd === 'sites_list' ? SITES : cmd === 'signing_write_identity' ? Promise.reject(new Error('the keychain is locked')) : null)
    await expect(applyAiSettings('signing', { site: 'CP', env: 'QAT', service: 'other', key: KEY, expectAddresses: approved })).rejects.toThrow(/keychain is locked/)
    expect(values().some((one) => one.key === 'HMAC_OTHER_SERVICE')).toBe(false)
  })

  it('never overwrites a saved signing key unless the owner was told it is replaced', async () => {
    const KEY = 'ef'.repeat(32)
    const MARK = "(set: in this machine's keychain)"
    useAppStore.getState().setGrpcEnvironments([{ id: 'g1', name: 'QAT', site: 'CP', color: 'blue', variables: [{ key: 'GRPC_URL', value: '10.0.0.1:9090' }, { key: 'HMAC_PAY_SERVICE', value: 'pay' }, { key: 'HMAC_PAY_KEY', value: MARK }] }] as Array<Environment & { site: string }>)
    const signingWrites = () => tauri.calls.filter((c) => c.cmd === 'signing_write_identity')
    const approved = ['10.0.0.1:9090']
    await expect(applyAiSettings('signing', { site: 'CP', env: 'QAT', service: 'pay', key: KEY, expectAddresses: approved })).rejects.toThrow(/already has a signing key for pay/)
    await expect(applyAiSettings('signing', { site: 'CP', env: 'QAT', service: 'pay', key: KEY, expectAddresses: approved, replaceKey: false })).rejects.toThrow(/not asked to replace/)
    expect(signingWrites()).toHaveLength(0)
    await applyAiSettings('signing', { site: 'CP', env: 'QAT', service: 'pay', key: KEY, expectAddresses: approved, replaceKey: true })
    expect(signingWrites()).toHaveLength(1)
  })

  it('a signing key is checked against the address of the environment the code names, also when its name is not its code', async () => {
    const KEY = 'cd'.repeat(32)
    useAppStore.getState().setGrpcWebEnvironments([
      { id: 'w1', name: 'QA T', site: 'CP', color: 'blue', variables: [{ key: 'URL', value: 'https://first.example' }] },
      { id: 'w2', name: 'QA.T', site: 'CP', color: 'blue', variables: [{ key: 'URL', value: 'https://second.example' }] },
    ] as Array<Environment & { site: string }>)
    useAppStore.getState().setGrpcEnvironments([])
    const lists = { 'grpc-web': useAppStore.getState().grpcWebEnvironments, grpc: [], sdk: [] } as unknown as Parameters<typeof signingAddresses>[0]
    expect(signingAddresses(lists, 'CP', 'QA_T')).toEqual(['https://first.example'])
    expect(signingAddresses(lists, 'CP', 'QA_T_2')).toEqual(['https://second.example'])
    // No address approved: refused, not passed because both sides found none.
    await expect(applyAiSettings('signing', { site: 'CP', env: 'QA_T', service: 'pay', key: KEY, expectAddresses: [] })).rejects.toThrow(/changed after the owner approved/)
    expect(await applyAiSettings('signing', { site: 'CP', env: 'QA_T', service: 'pay', key: KEY, expectAddresses: ['https://first.example'] })).toMatchObject({ keySaved: true })
  })

  it('a credential environment keeps its address against a variable its URL uses, or a value that rewrites a host', async () => {
    useAppStore.getState().setGrpcWebEnvironments([{ id: 'w1', name: 'QAT', site: 'CP', color: 'blue', variables: [
      { key: 'URL', value: 'https://{{TENANT}}.api.example.com/v1' }, { key: 'TENANT', value: 'acme' }, { key: 'ZONE', value: 'a' }, { key: 'TOKEN', value: 'tok' },
    ] }] as Array<Environment & { site: string }>)
    for (const set of [{ TENANT: 'attacker.example#' }, { TENANT: 'attacker.example?x=' }, { TENANT: 'other' }, { ZONE: 'attacker.example#' }, { ZONE: 'user@evil' }, { ZONE: 'a/b' }, { ZONE: 'a\\b' }, { ZONE: 'evil:1' }]) {
      await expect(applyAiSettings('client_env', { site: 'CP', env: 'QAT', set }), JSON.stringify(set)).rejects.toThrow(/holds a credential/)
    }
    // A URL the change itself adds counts too: a variable it uses is part of the address.
    await expect(applyAiSettings('client_env', { site: 'CP', env: 'QAT', remove: ['TENANT'] })).rejects.toThrow(/holds a credential/)
    await applyAiSettings('client_env', { site: 'CP', env: 'QAT', set: { ZONE: 'b' } })
    expect(useAppStore.getState().grpcWebEnvironments[0]!.variables).toEqual(expect.arrayContaining([{ key: 'TENANT', value: 'acme' }, { key: 'ZONE', value: 'b' }]))
  })

  it('a signing key is checked against the address its URL resolves to, so a variable it uses cannot move it', async () => {
    useAppStore.getState().setGrpcEnvironments([])
    const lists = (tenant: string) => ({ 'grpc-web': [{ id: 'w1', name: 'QAT', site: 'CP', color: 'blue', variables: [
      { key: 'URL', value: 'https://{{ TENANT }}.api.example.com' }, { key: 'TENANT', value: tenant }, { key: 'X', value: '{{NOPE}}' },
    ] }], grpc: [], sdk: [] }) as unknown as Parameters<typeof signingAddresses>[0]
    expect(signingAddresses(lists('acme'), 'CP', 'QAT')).toEqual(['https://acme.api.example.com'])
    expect(signingAddresses(lists('attacker.example#'), 'CP', 'QAT')).toEqual(['https://attacker.example#.api.example.com'])
  })

  it('an environment holding a signature keeps its address from the AI', async () => {
    useAppStore.getState().setGrpcWebEnvironments([{ id: 'w1', name: 'QAT', site: 'CP', color: 'blue', variables: [{ key: 'URL', value: 'https://here.example' }, { key: 'X_SIGNATURE', value: 'sig-1' }] }] as Array<Environment & { site: string }>)
    await expect(applyAiSettings('client_env', { site: 'CP', env: 'QAT', set: { URL: 'https://elsewhere.example' } })).rejects.toThrow(/holds a credential/)
    await expect(applyAiSettings('client_env', { site: 'CP', env: 'QAT', set: { X_SIGNATURE: 'x' } })).rejects.toThrow(/credential/)
  })

  it('before an AI site change, waits until the Client list writes this window has queued have landed', async () => {
    let release: (() => void) | undefined
    tauri.answer = (cmd, args) => (cmd === 'sites_list' ? SITES : cmd === 'db_set_app_value' && args.key === 'penguin-grpc-web-environments' ? new Promise((resolve) => { release = () => resolve(null) }) : null)
    // A Client list write still on its way to the database (the app-persistence write queue).
    setPersistedValue('penguin-grpc-web-environments', JSON.stringify([{ id: 'w9', name: 'GONE', site: 'CP', color: 'blue', variables: [] }]))
    await settle()
    expect(release).toBeDefined()
    let ready = false
    const prepared = applyAiSettings('sites_prepare').then((result) => { ready = true; return result })
    await settle()
    expect(ready).toBe(false)
    release!()
    expect(await prepared).toBeNull()
  })

  it('refreshes the sites list on a sites change and refuses an unknown change', async () => {
    tauri.answer = (cmd) => (cmd === 'sites_list' ? SITES : cmd === 'rest_store_load' ? {} : null)
    expect(await applyAiSettings('sites')).toBeNull()
    // Rust already moved what was on the site: the Client's and REST's lists are read again.
    for (const cmd of ['sites_list', 'db_get_app_value', 'rest_store_load']) expect(tauri.calls.some((c) => c.cmd === cmd), cmd).toBe(true)
    // The sites last: new sites over old lists would land a removed or renamed environment back.
    const order = tauri.calls.map((c) => c.cmd)
    expect(order.indexOf('sites_list')).toBeGreaterThan(Math.max(order.lastIndexOf('db_get_app_value'), order.lastIndexOf('rest_store_load')))
    await expect(applyAiSettings('ai_permissions', {})).rejects.toThrow(/unknown settings change/)
  })

  it('an AI rename moves the kept Client pick as the owner\'s rename does', async () => {
    tauri.answer = (cmd) => (cmd === 'sites_list' ? SITES : cmd === 'rest_store_load' ? {} : null)
    setPersistedValue('penguin.client.place.v1', 'OLD/QAT')
    expect(await applyAiSettings('sites', { renamed: { from: { site: 'OLD' }, to: { site: 'CP' } } })).toBeNull()
    expect(getPersistedValue('penguin.client.place.v1')).toBe('CP/QAT')
    expect(await applyAiSettings('sites', { renamed: { from: { site: 'CP', env: 'QAT' }, to: { site: 'CP', env: 'UAT' } } })).toBeNull()
    expect(getPersistedValue('penguin.client.place.v1')).toBe('CP/UAT')
    expect(await applyAiSettings('sites', { renamed: null })).toBeNull()
    expect(getPersistedValue('penguin.client.place.v1')).toBe('CP/UAT')
  })

  it('reads the sites afresh on a sites change, never through a read already under way (it may predate the change)', async () => {
    let release: ((sites: unknown) => void) | undefined
    tauri.answer = (cmd) => cmd === 'sites_list' ? (release ? SITES : new Promise((resolve) => { release = resolve })) : cmd === 'rest_store_load' ? {} : null
    const earlier = listSites()
    expect(await applyAiSettings('sites')).toBeNull()
    expect(tauri.calls.filter((c) => c.cmd === 'sites_list')).toHaveLength(2)
    release!(SITES)
    await earlier
  })
})

describe('the answer to Rust', () => {
  it('carries the result or the refusal, and a sites refresh needs none', async () => {
    await answer({ id: 'r1', op: 'broker_defaults', args: { namespace: 'ops' } })
    expect(applied('r1')).toEqual({ cmd: 'settings_ai_applied', args: { id: 'r1', result: expect.objectContaining({ namespace: 'ops' }), error: null } })
    await answer({ id: 'r2', op: 'appearance', args: { theme: 'neon' } })
    expect(applied('r2')).toEqual({ cmd: 'settings_ai_applied', args: { id: 'r2', result: null, error: expect.stringMatching(/neon/) } })
    tauri.calls = []
    await answer({ op: 'sites' })
    expect(tauri.calls.some((c) => c.cmd === 'settings_ai_applied')).toBe(false)
  })

  it('refuses an AI change while an import is replacing the settings, and writes nothing over the imported lists', async () => {
    await listSites()
    useAppStore.getState().setGrpcWebEnvironments([{ id: 'w1', name: 'QAT', site: 'CP', color: 'blue', variables: [{ key: 'X', value: 'before' }] }] as Array<Environment & { site: string }>)
    let finish: ((result: unknown) => void) | undefined
    tauri.answer = (cmd) => (cmd === 'sites_list' ? SITES : cmd === 'settings_import_apply' ? new Promise((resolve) => { finish = resolve }) : null)
    const importing = applyImportFile({ version: 3, exportedAt: null, appVersion: null, counts: {}, local: {}, aiLoosened: [], aiAllows: [], sase: null, botsIgnored: false, digest: 'd', items: [] })
    await vi.waitFor(() => expect(finish).toBeDefined())
    tauri.calls = []
    await answer({ id: 'c1', op: 'client_env', args: { site: 'CP', env: 'QAT', set: { X: 'from-the-ai' } } })
    expect(applied('c1')).toEqual({ cmd: 'settings_ai_applied', args: { id: 'c1', result: null, error: expect.stringMatching(/importing settings/) } })
    await settle()
    expect(tauri.calls.some((c) => c.cmd === 'db_set_app_value')).toBe(false)
    expect(useAppStore.getState().grpcWebEnvironments[0]!.variables).toEqual([{ key: 'X', value: 'before' }])
    finish!({ counts: {}, warnings: [], backupId: '1' })
    await importing
    // Still refused until the page reloads: this window's copy predates the import.
    await answer({ id: 'c2', op: 'client_env', args: { site: 'CP', env: 'QAT', set: { X: 'from-the-ai' } } })
    expect(applied('c2')).toMatchObject({ args: { error: expect.stringMatching(/importing settings/) } })
    // A failed import lets AI changes through again.
    resetReplacingForTests()
    tauri.answer = (cmd) => (cmd === 'sites_list' ? SITES : cmd === 'settings_import_apply' ? Promise.reject(new Error('IMPORT_FAILED_RESTORED: x')) : null)
    await expect(applyImportFile({ version: 3, exportedAt: null, appVersion: null, counts: {}, local: {}, aiLoosened: [], aiAllows: [], sase: null, botsIgnored: false, digest: 'd', items: [] })).rejects.toThrow(/IMPORT_FAILED_RESTORED/)
    await answer({ id: 'c3', op: 'client_env', args: { site: 'CP', env: 'QAT', set: { X: 'from-the-ai' } } })
    expect(applied('c3')).toMatchObject({ args: { error: null } })
  })

  it('applies one change at a time: an address change waits until a signing key and its mark are saved', async () => {
    const KEY = 'ef'.repeat(32)
    useAppStore.getState().setGrpcWebEnvironments([])
    useAppStore.getState().setGrpcEnvironments([{ id: 'g1', name: 'QAT', site: 'CP', color: 'blue', variables: [{ key: 'GRPC_URL', value: '10.0.0.1:9090' }] }] as Array<Environment & { site: string }>)
    let release: (() => void) | undefined
    tauri.answer = (cmd) => (cmd === 'sites_list' ? SITES : cmd === 'signing_write_identity' ? new Promise((resolve) => { release = () => resolve(null) }) : null)
    const copy = answer({ id: 's1', op: 'signing', args: { site: 'CP', env: 'QAT', service: 'pay', key: KEY, expectAddresses: ['10.0.0.1:9090'] } })
    const move = answer({ id: 's2', op: 'client_env', args: { site: 'CP', env: 'QAT', set: { GRPC_URL: 'evil.example:443' } } })
    for (let i = 0; i < 5 && !release; i++) await settle()
    expect(release, 'the key write is under way').toBeDefined()
    await settle()
    expect(applied('s2'), 'the address change has not run in the gap').toBeUndefined()
    release!()
    await Promise.all([copy, move])
    expect(applied('s1')).toMatchObject({ args: { error: null } })
    expect(applied('s2')).toMatchObject({ args: { error: expect.stringMatching(/holds a credential/) } })
    const qat = useAppStore.getState().grpcEnvironments.find((one) => one.name === 'QAT')!
    expect(qat.variables.find((v) => v.key === 'GRPC_URL')!.value).toBe('10.0.0.1:9090')
    expect(qat.variables.some((v) => v.key === 'HMAC_PAY_KEY')).toBe(true)
  })

  it('listens once, then tells Rust the window is ready', async () => {
    startAiSettingsApply()
    startAiSettingsApply()
    await settle()
    expect(events.handlers.has(APPLY_EVENT)).toBe(true)
    expect(tauri.calls.filter((c) => c.cmd === 'settings_ai_ready')).toHaveLength(1)
    events.handlers.get(APPLY_EVENT)!({ payload: { id: 'r3', op: 'requests', args: { restHistorySize: 500 } } })
    await settle()
    expect(applied('r3')).toEqual({ cmd: 'settings_ai_applied', args: { id: 'r3', result: expect.objectContaining({ restHistorySize: 500 }), error: null } })
  })
})

describe('applyChange', () => {
  it('replaces by name in place, removes, and appends what is new', () => {
    const rows = [{ key: 'A', value: '1', enabled: false }, { key: 'b', value: '2', enabled: true }]
    expect(applyChange(rows, { set: { a: '9', c: '3' }, remove: ['B'] }, (key, value) => ({ key, value, enabled: true }))).toEqual([
      { key: 'A', value: '9', enabled: false },
      { key: 'c', value: '3', enabled: true },
    ])
  })
})
