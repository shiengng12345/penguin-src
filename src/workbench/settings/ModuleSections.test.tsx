// Client › 请求与套件 and 请求签名, Broker › 连接默认值: stored values are shown in full and changed in place, and
// nothing is filled in or hinted beforehand.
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

import { useAppStore } from '@/lib/store'
import { setPersistedValue } from '@/lib/app-persistence'
import { connectionDefaults } from '../broker/connectionFormDefaults'
import { setLanguage } from '../lib/i18n'
import { resetSitesForTests } from '../sites/sitesApi'
import { BrokerDefaultsSection, ClientRequestsSection, ClientSigningSection, registryProblem } from './sections/ModuleSections'

const MARKER = "(set: in this machine's keychain)"
const sent = (command: string): Args[] => ipc.calls.filter(([cmd]) => cmd === command).map(([, args]) => args)

beforeEach(() => {
  ipc.calls.length = 0
  ipc.handlers.clear()
  resetSitesForTests()
  setLanguage('en', { remember: false })
  setPersistedValue('penguin.broker.connectionDefaults', '')
  useAppStore.setState({ grpcWebEnvironments: [], grpcEnvironments: [], sdkEnvironments: [], defaultWebTransport: 'grpc-web' } as never)
})

describe('Client › 请求与套件', () => {
  it('the registry is shown as it is saved, in full, each value with a copy button', async () => {
    ipc.handlers.set('read_registry_npmrc_status', () => ({ configured: true, username: 'team-read', registry_url: 'https://npm.example.test/repository/npm/', password: 'pw-42' }))
    render(<ClientRequestsSection />)
    await waitFor(() => expect(screen.getByTestId('registry-state').textContent).toBe('Set up'))
    expect(screen.getByTestId('registry-address').textContent).toBe('Addresshttps://npm.example.test/repository/npm/')
    expect(screen.getByTestId('registry-username').textContent).toBe('User nameteam-read')
    expect(screen.getByTestId('registry-password').textContent).toBe('Passwordpw-42')
    for (const name of ['Copy Address', 'Copy User name', 'Copy Password']) expect(screen.getByRole('button', { name })).toBeTruthy()
    // 修改 starts from what is saved, the password as it is.
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const form = within(screen.getByTestId('registry-form'))
    const password = form.getByLabelText('Password') as HTMLInputElement
    expect([(form.getByLabelText('Address') as HTMLInputElement).value, (form.getByLabelText('User name') as HTMLInputElement).value, password.value, password.type]).toEqual(['https://npm.example.test/repository/npm/', 'team-read', 'pw-42', 'text'])
    fireEvent.keyDown(form.getByLabelText('Address'), { key: 'Escape' })
    expect(screen.queryByTestId('registry-form')).toBeNull()
  })

  it('with no registry yet nothing is filled in or hinted; saving writes the three values and shows them', async () => {
    let saved: Args | null = null
    ipc.handlers.set('read_registry_npmrc_status', () => (saved ? { configured: true, username: saved.username, registry_url: saved.registryUrl, password: saved.password } : { configured: false, username: null, registry_url: null, password: null }))
    ipc.handlers.set('write_registry_npmrc', (args) => { saved = args; return 'ok' })
    render(<ClientRequestsSection />)
    expect((await screen.findByTestId('registry-none')).textContent).toContain('No package registry yet')
    expect(screen.getByTestId('registry-state').textContent).toBe('Not set up')
    fireEvent.click(screen.getByRole('button', { name: 'Fill in' }))
    const form = within(screen.getByTestId('registry-form'))
    // The product names no registry: three empty fields with no hint text inside them.
    for (const field of form.getAllByRole('textbox') as HTMLInputElement[]) expect([field.value, field.placeholder]).toEqual(['', ''])
    const save = form.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.change(form.getByLabelText('Address'), { target: { value: 'npm.example.test' } })
    fireEvent.change(form.getByLabelText('User name'), { target: { value: 'me' } })
    fireEvent.change(form.getByLabelText('Password'), { target: { value: 'pw' } })
    expect(screen.getByTestId('registry-hint').textContent).toBe('The address must start with http:// or https://.')
    expect(save.disabled).toBe(true)
    fireEvent.change(form.getByLabelText('Address'), { target: { value: ' https://npm.example.test/ ' } })
    await act(async () => { fireEvent.click(save) })
    expect(sent('write_registry_npmrc')).toEqual([{ registryUrl: 'https://npm.example.test/', username: 'me', password: 'pw' }])
    await waitFor(() => expect(screen.getByTestId('registry-password').textContent).toBe('Passwordpw'))
    expect(screen.queryByTestId('registry-form')).toBeNull()
  })

  it('a whole npm command pasted into the address is taken apart; what Rust refuses is said and the form stays', async () => {
    ipc.handlers.set('read_registry_npmrc_status', () => ({ configured: false, username: null, registry_url: null, password: null }))
    ipc.handlers.set('write_registry_npmrc', () => { throw new Error('could not write ~/.npmrc') })
    render(<ClientRequestsSection />)
    fireEvent.click(await screen.findByRole('button', { name: 'Fill in' }))
    const form = within(screen.getByTestId('registry-form'))
    const auth = btoa('team:secret')
    fireEvent.change(form.getByLabelText('Address'), { target: { value: `npm config set //npm.example.test/repository/npm/:_auth=${auth}` } })
    expect([(form.getByLabelText('Address') as HTMLInputElement).value, (form.getByLabelText('User name') as HTMLInputElement).value, (form.getByLabelText('Password') as HTMLInputElement).value])
      .toEqual(['http://npm.example.test/repository/npm/', 'team', 'secret'])
    expect(screen.getByTestId('registry-parsed').textContent).toContain('taken from the command')
    await act(async () => { fireEvent.click(form.getByRole('button', { name: 'Save' })) })
    expect(screen.getByTestId('settings-error').textContent).toContain('could not write ~/.npmrc')
    expect(screen.getByTestId('registry-form')).toBeTruthy()
  })

  it('a draft is refused before it is sent: every field, an http(s) address, no colon or line break in a credential', () => {
    const draft = { url: 'https://npm.example.test/', username: 'me', password: 'pw' }
    expect(registryProblem(draft)).toBeNull()
    expect(registryProblem({ ...draft, password: '' })).toBe('empty')
    expect(registryProblem({ ...draft, url: 'ftp://npm.example.test/' })).toBe('url')
    expect(registryProblem({ ...draft, url: 'https://a\nb' })).toBe('url')
    expect(registryProblem({ ...draft, username: 'a:b' })).toBe('credential')
    expect(registryProblem({ ...draft, password: 'a\nb' })).toBe('credential')
  })

  it('the default transport is one of two, chosen with one click', () => {
    ipc.handlers.set('read_registry_npmrc_status', () => ({ configured: false, username: null, registry_url: null, password: null }))
    render(<ClientRequestsSection />)
    fireEvent.click(within(screen.getByTestId('client-transport')).getByRole('radio', { name: 'Connect (newer services)' }))
    expect(useAppStore.getState().defaultWebTransport).toBe('connect')
  })
})

describe('Client › 请求签名', () => {
  it('lists every identity by site and environment with its key in full, and says where one has none', async () => {
    ipc.handlers.set('sites_list', () => [{ key: 'CP', environments: [{ env: 'QAT', vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null }, { env: 'UAT', vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null }] }])
    ipc.handlers.set('signing_key_value', ({ envId, variable }) => (variable === 'HMAC_PAY_KEY' ? `key-${envId}` : null))
    useAppStore.setState({ grpcWebEnvironments: [
      { id: 'w1', name: 'QAT', color: 'green', site: 'CP', variables: [{ key: 'HMAC_PAY_SERVICE', value: 'payment' }, { key: 'HMAC_PAY_KEY', value: MARKER }, { key: 'HMAC_CMS_SERVICE', value: 'cms' }] },
      { id: 'w2', name: 'UAT', color: 'blue', site: 'CP', variables: [{ key: 'HMAC_PAY_SERVICE', value: 'payment-uat' }, { key: 'HMAC_PAY_KEY', value: MARKER }] },
    ] } as never)
    render(<ClientSigningSection />)
    const site = await screen.findByTestId('signing-site-CP')
    await waitFor(() => expect(within(site).getByTestId('signing-identity-CP/QAT|PAY').textContent).toBe('paymentPAYkey-w1'))
    expect(within(site).getByTestId('signing-identity-CP/UAT|PAY').textContent).toBe('payment-uatPAYkey-w2')
    // No key kept for it: said, in the colour of something to do, with nothing to copy.
    const bare = within(site).getByTestId('signing-identity-CP/QAT|CMS')
    await waitFor(() => expect(bare.textContent).toBe('cmsCMSNo key yet'))
    expect(within(bare).queryByRole('button')).toBeNull()
    expect(screen.getByTestId('signing-summary').textContent).toBe('3 identities1 without a key')
    // Each environment leads to the place where its identities are changed.
    expect(within(screen.getByTestId('signing-env-CP-UAT')).getByRole('link', { name: 'Edit there' }).getAttribute('href')).toBe('#settings/sites/CP/UAT')
    // The page claims nothing about where keys are kept beyond this computer.
    expect(screen.getByTestId('settings-client-signing').textContent).not.toMatch(/keychain/i)
  })

  it('with no identity anywhere it says where one is added', () => {
    render(<ClientSigningSection />)
    const empty = screen.getByTestId('signing-none')
    expect(empty.textContent).toContain('No signing identity yet')
    expect(within(empty).getByRole('link').getAttribute('href')).toBe('#settings/sites')
  })
})

describe('Broker › 连接默认值', () => {
  it('a change is saved with the bar or put back; no field carries hint text', () => {
    render(<BrokerDefaultsSection />)
    const card = within(screen.getByTestId('broker-defaults-card'))
    const tenant = card.getByLabelText('Default tenant') as HTMLInputElement
    expect([tenant.value, tenant.placeholder, (card.getByLabelText('Default namespace') as HTMLInputElement).placeholder]).toEqual(['public', '', ''])
    const bar = screen.getByTestId('broker-defaults-save')
    expect(bar.closest('[inert]')).not.toBeNull()
    fireEvent.change(tenant, { target: { value: 'team-a' } })
    expect(bar.closest('[inert]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(tenant.value).toBe('public')
    fireEvent.change(tenant, { target: { value: 'team-a' } })
    fireEvent.change(card.getByLabelText('Timeout'), { target: { value: '30' } })
    fireEvent.click(bar)
    expect(connectionDefaults()).toEqual({ tenant: 'team-a', namespace: 'default', timeoutMs: 30_000, tlsVerify: true })
    expect(bar.closest('[inert]')).not.toBeNull()
    // Back to what Pulsar itself starts with, in one click (then saved like any change).
    fireEvent.click(screen.getByTestId('broker-defaults-reset'))
    expect(tenant.value).toBe('public')
    expect(screen.queryByTestId('broker-defaults-reset')).toBeNull()
  })

  it('a name Pulsar would refuse cannot be saved, and says why', () => {
    render(<BrokerDefaultsSection />)
    fireEvent.change(within(screen.getByTestId('broker-defaults-card')).getByLabelText('Default tenant'), { target: { value: 'not a name' } })
    expect(screen.getByTestId('settings-error').textContent).toContain('letters, digits')
    expect((screen.getByTestId('broker-defaults-save') as HTMLButtonElement).disabled).toBe(true)
    expect(connectionDefaults().tenant).toBe('public')
  })
})
