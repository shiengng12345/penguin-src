import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement, useEffect, useState } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  keychain: new Map<string, string>(),
  refuse: null as string | null,
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    tauri.calls.push({ cmd, args })
    if (cmd === 'signing_write_identity') {
      if (tauri.refuse) throw new Error(tauri.refuse)
      const { envIds, keys } = args.request as { envIds: string[]; keys: Array<{ variable: string; key: string }> }
      if (keys.some(({ key }) => !/^[0-9a-f]{64}$/.test(key))) throw new Error('the signing key must be 64 lowercase hex characters')
      for (const { variable, key } of keys) for (const id of envIds) tauri.keychain.set(`${id}/${variable.toLowerCase()}`, key)
      return null
    }
    if (cmd === 'signing_key_status') return tauri.keychain.has(`${args.envId as string}/${(args.variable as string).toLowerCase()}`)
    if (cmd === 'db_list_app_values') return {}
    if (cmd.startsWith('db_list_')) return []
    if (cmd.startsWith('db_count_')) return 0
    if (cmd.startsWith('db_')) return null
    throw new Error(`no stand-in for ${cmd}`)
  }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))

import { useAppStore } from '@/lib/store'
import type { ClientEnvironment } from './clientApi'
import { clientApi } from './penguinClientApi'
import { SIGNING_KEY_SET } from './requestSigning'
import type { SigningPlace } from './requestSigningForm'
import type { SiteLists } from './siteLists'
import { resetSitesForTests, setSitesForTests } from '../sites/sitesApi'
import { RequestSigningDialog, type RequestSigningDialogProps } from './RequestSigningDialog'

const KEY = 'a'.repeat(64)
const mine = (site: string, environment: string, variables: ClientEnvironment['variables'] = []): ClientEnvironment =>
  ({ id: `mine-${site}-${environment}`, name: null, site_code: site, environment_code: environment, color: 'green', variables, version: 1 })
const refs = { signing_service: '{{ HMAC_ADMIN_SERVICE }}', signing_key: { variable: '{{ HMAC_ADMIN_KEY }}' } }
const ADMIN = [{ key: 'HMAC_ADMIN_SERVICE', value: 'admin' }, { key: 'HMAC_ADMIN_KEY', value: KEY }]

function html(overrides: Partial<RequestSigningDialogProps> = {}): string {
  return renderToStaticMarkup(createElement(RequestSigningDialog, {
    definition: {}, environments: [], selected: '',
    onWriteIdentity: async () => false, onSave: () => undefined, onClose: () => undefined, ...overrides,
  }))
}
const disabledSave = /type="submit"[^>]* disabled=""/

describe('the HMAC form', () => {
  it('names the tab’s site and environment, and no table', () => {
    const page = html({ environments: [mine('CP', 'QAT'), mine('CP', 'UAT')], selected: 'CP/QAT' })
    expect(page).toContain('CP · QAT')
    expect(page).not.toContain('CP · UAT')
    expect(page).not.toContain('<table')
  })

  it('a pair with nothing yet opens on adding: a name and a key in plain text', () => {
    const page = html({ selected: 'CP/QAT' })
    expect(page).toContain('New service')
    expect(page).toContain('aria-pressed="true"')
    expect(page).toContain('aria-label="Service name"')
    // What a key must be is said under the box: nothing is written inside it.
    expect(page).not.toContain('placeholder=')
    expect(page).toContain('A key is 64 hexadecimal characters (0-9, a-f).')
    expect(page).toContain('type="text"')
    expect(page).not.toContain('type="password"')
    expect(page).toContain('data-testid="client-hmac-own-note"')
    expect(page).toMatch(disabledSave)
  })

  it('a stored key is shown in full once it has been read, and said to be set until then or when it cannot be read', async () => {
    const shown = render(createElement(RequestSigningDialog, {
      definition: refs, environments: [mine('CP', 'QAT', ADMIN)], selected: 'CP/QAT',
      onWriteIdentity: async () => false, onSave: () => undefined, onClose: () => undefined, keyValue: async () => KEY,
    }))
    await waitFor(() => expect(screen.getByTestId('client-hmac-key-state').textContent).toBe(KEY))
    shown.unmount()
    render(createElement(RequestSigningDialog, {
      definition: refs, environments: [mine('CP', 'QAT', ADMIN)], selected: 'CP/QAT',
      onWriteIdentity: async () => false, onSave: () => undefined, onClose: () => undefined, keyValue: async () => null,
    }))
    await waitFor(() => expect(screen.getByTestId('client-hmac-key-state').textContent).toBe('Set'))
  })

  it('an identity of the pair\'s values shows its service and that a key is set: the list of values never holds the key', () => {
    const page = html({ definition: refs, environments: [mine('CP', 'QAT', ADMIN)], selected: 'CP/QAT' })
    expect(page).toContain('value="admin"')
    expect(page).toContain('Ready')
    expect(page).toContain('data-testid="client-hmac-key-state"')
    expect(page).toContain('Replace')
    expect(page).not.toContain(KEY)
    expect(page).not.toMatch(disabledSave)
  })

  it('this pair lacks the request’s identity: it offers the name used elsewhere and asks for the key', () => {
    const page = html({ definition: refs, environments: [mine('CP', 'QAT', ADMIN)], selected: 'NP/QAT' })
    expect(page).toContain('value="admin"')
    expect(page).toContain('Missing key')
    expect(page).toContain('aria-label="Secret key"')
    expect(page).not.toContain(KEY)
  })

  it('the environment row is a site · environment picker, and another pair starts the form over', () => {
    const lists: SiteLists = {
      environments: [{ code: 'QAT', name: 'QAT' }, { code: 'UAT', name: 'UAT' }] as SiteLists['environments'],
      sites: [{ code: 'CP', name: 'CP', active: true }] as SiteLists['sites'],
      pairs: [
        { site: 'CP', environment: 'QAT', environment_name: 'QAT', active: true },
        { site: 'CP', environment: 'UAT', environment_name: 'UAT', active: true },
      ] as SiteLists['pairs'],
    }
    const picked = vi.fn()
    const props = { definition: refs, environments: [mine('CP', 'QAT', ADMIN)], selected: 'CP/QAT', lists, onPickEnvironment: picked, onWriteIdentity: async () => false, onSave: () => undefined, onClose: () => undefined }
    const { rerender } = render(createElement(RequestSigningDialog, props))
    expect(screen.getByTestId('client-hmac-place')).toHaveTextContent('CP')
    expect(screen.getByTestId('client-hmac-place')).toHaveTextContent('QAT')
    expect(screen.queryByTestId('client-hmac-environment')).toBeNull()
    expect(screen.getByLabelText('Service name')).toHaveValue('admin')
    fireEvent.change(screen.getByLabelText('Service name'), { target: { value: 'typed-on-qat' } })
    // The tab switched to CP · UAT from here: what was typed for QAT is gone, and UAT has the request's identity to fill.
    rerender(createElement(RequestSigningDialog, { ...props, selected: 'CP/UAT' }))
    expect(screen.getByTestId('client-hmac-place')).toHaveTextContent('UAT')
    expect(screen.getByLabelText('Service name')).toHaveValue('admin')
    expect(screen.getByLabelText('Secret key')).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: /CP \/ UAT/ }))
    fireEvent.click(screen.getByRole('option', { name: 'QAT' }))
    expect(picked).toHaveBeenCalledWith('CP/QAT')
  })

  it('a pair removed in Settings is not offered: the picker is blank and so is the form', () => {
    setSitesForTests([{ key: 'CP', environments: [] }])
    const lists: SiteLists = {
      environments: [] as SiteLists['environments'],
      sites: [{ code: 'CP', name: 'CP', active: true }] as SiteLists['sites'],
      pairs: [] as SiteLists['pairs'],
    }
    render(createElement(RequestSigningDialog, { definition: refs, environments: [mine('CP', 'QAT', ADMIN)], selected: 'CP/QAT', lists, onPickEnvironment: vi.fn(), onWriteIdentity: async () => false, onSave: () => undefined, onClose: () => undefined }))
    expect(screen.getByTestId('client-hmac-blocked')).toBeTruthy()
    expect(screen.queryByLabelText('Secret key')).toBeNull()
    expect(screen.getByRole('button', { name: 'Save and turn on' })).toBeDisabled()
    resetSitesForTests()
  })

  it('with no site and environment there is nowhere to keep a key: it says so and saves nothing', () => {
    const page = html({ definition: refs })
    expect(page).toContain('data-testid="client-hmac-blocked"')
    expect(page).not.toContain('aria-label="Secret key"')
    expect(page).toMatch(disabledSave)
  })

  it('with sites, asks to pick one above in plain words; with none, points to Settings › Sites to add one', () => {
    setSitesForTests([{ key: 'CP', environments: [] }])
    const { unmount } = render(createElement(RequestSigningDialog, { definition: refs, environments: [], selected: '', onWriteIdentity: async () => false, onSave: () => undefined, onClose: () => undefined }))
    expect(screen.getByTestId('client-hmac-blocked').textContent).toBe('Pick a site and environment above first; the key is saved in that environment.')
    unmount()
    setSitesForTests([])
    const onClose = vi.fn()
    render(createElement(RequestSigningDialog, { definition: refs, environments: [], selected: '', onWriteIdentity: async () => false, onSave: () => undefined, onClose }))
    expect(screen.getByTestId('client-hmac-blocked').textContent).toContain('There are no sites yet.')
    const go = screen.getByTestId('client-hmac-go-sites')
    expect(go.getAttribute('href')).toBe('#settings/sites')
    fireEvent.click(go)
    expect(onClose).toHaveBeenCalled()
    resetSitesForTests()
  })

})

// The form on the real adapter (penguinClientApi.ts) and Penguin's store: only Tauri's invoke is stood in, with a
// keychain that answers like client_signing.rs.
describe('the form on this machine\'s keychain', () => {
  const KEY = '0123456789abcdef'.repeat(4)
  beforeEach(() => {
    tauri.keychain.clear()
    tauri.calls.length = 0
    useAppStore.setState({
      grpcWebEnvironments: [{ id: 'w', name: 'QAT', color: 'blue', site: 'CP', variables: [{ key: 'URL', value: 'https://qat' }] }],
      sdkEnvironments: [],
      grpcEnvironments: [{ id: 'g', name: 'QAT', color: 'blue', site: 'CP', variables: [{ key: 'URL', value: 'qat:50051' }] }],
    })
  })
  const rows = async (): Promise<ClientEnvironment[]> => {
    const listed = await clientApi.listEnvironments()
    return listed.ok ? listed.data : []
  }
  function Wired(props: { onSave: RequestSigningDialogProps['onSave'] }) {
    const [environments, setEnvironments] = useState<ClientEnvironment[]>([])
    useEffect(() => { void rows().then(setEnvironments) }, [])
    if (environments.length === 0) return null
    return createElement(RequestSigningDialog, {
      definition: {}, environments, selected: 'CP/QAT', onSave: props.onSave, onClose: () => undefined,
      onWriteIdentity: async (place, names, service, key) => {
        const written = await clientApi.saveSigningIdentity(place.pair, names, service, key)
        if (written.ok) setEnvironments(await rows())
        return written.ok
      },
      keySet: (place, keyName) => clientApi.signingKeySet(place.pair, keyName),
    })
  }

  it('a new identity: the key goes to the keychain once, the values keep the service and only a "set" mark', async () => {
    const onSave = vi.fn()
    render(createElement(Wired, { onSave }))
    fireEvent.change(await screen.findByLabelText('Service name'), { target: { value: 'payment' } })
    fireEvent.change(screen.getByLabelText('Secret key'), { target: { value: KEY } })
    fireEvent.click(screen.getByRole('button', { name: 'Save and turn on' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ hmac_enabled: true, signing_service: '{{ HMAC_PAYMENT_SERVICE }}', signing_key: { variable: '{{ HMAC_PAYMENT_KEY }}' } }))
    expect(tauri.calls.filter((call) => call.cmd === 'signing_write_identity')).toEqual([
      { cmd: 'signing_write_identity', args: { request: { envIds: ['w', 'g'], service: 'payment', keys: [{ variable: 'HMAC_PAYMENT_KEY', key: KEY }] } } },
    ])
    expect(tauri.keychain.get('g/hmac_payment_key')).toBe(KEY)
    const stored = JSON.stringify([useAppStore.getState().grpcWebEnvironments, useAppStore.getState().grpcEnvironments])
    expect(stored).not.toContain(KEY)
    expect(stored).toContain(SIGNING_KEY_SET)
    expect(tauri.calls.filter((call) => call.cmd === 'db_set_app_value').map((call) => JSON.stringify(call.args)).join()).not.toContain(KEY)
    // The form no longer holds the key either.
    expect(document.body.innerHTML).not.toContain(KEY)
  })

  it('a key pasted in capitals, with spaces around it, is the same key: saved in lowercase', async () => {
    const onSave = vi.fn()
    render(createElement(Wired, { onSave }))
    fireEvent.change(await screen.findByLabelText('Service name'), { target: { value: 'payment' } })
    fireEvent.change(screen.getByLabelText('Secret key'), { target: { value: ` ${KEY.toUpperCase()}\n` } })
    expect(screen.queryByText('The key must be 64 hex characters (0-9, a-f).')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Save and turn on' }))
    await waitFor(() => expect(onSave).toHaveBeenCalled())
    expect(tauri.keychain.get('w/hmac_payment_key')).toBe(KEY)
  })

  it('a key the keychain refuses saves nothing, and the form stays open on what was typed', async () => {
    tauri.refuse = 'secure credential write failed: User interaction is not allowed.'
    const onSave = vi.fn()
    render(createElement(Wired, { onSave }))
    fireEvent.change(await screen.findByLabelText('Service name'), { target: { value: 'payment' } })
    fireEvent.change(screen.getByLabelText('Secret key'), { target: { value: KEY } })
    fireEvent.click(screen.getByRole('button', { name: 'Save and turn on' }))
    await waitFor(() => expect(tauri.calls.some((call) => call.cmd === 'signing_write_identity')).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onSave).not.toHaveBeenCalled()
    expect(JSON.stringify(useAppStore.getState().grpcEnvironments)).not.toContain('HMAC_PAYMENT')
    expect(screen.getByLabelText('Service name')).toHaveValue('payment')
    tauri.refuse = null
  })

  it('an adapter that throws instead of answering false says so, and 保存 works again', async () => {
    const onWriteIdentity = vi.fn(async () => { throw new Error('ipc closed') })
    const onSave = vi.fn()
    render(createElement(RequestSigningDialog, { definition: {}, environments: await rows(), selected: 'CP/QAT', onWriteIdentity, onSave, onClose: () => undefined }))
    fireEvent.change(await screen.findByLabelText('Service name'), { target: { value: 'payment' } })
    fireEvent.change(screen.getByLabelText('Secret key'), { target: { value: KEY } })
    fireEvent.click(screen.getByRole('button', { name: 'Save and turn on' }))
    expect(await screen.findByTestId('client-hmac-write-failed')).toHaveTextContent('It could not be saved. Try again.')
    expect(screen.getByRole('button', { name: 'Save and turn on' })).toBeEnabled()
    expect(onSave).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Service name')).toHaveValue('payment')
  })

  it('a "set" mark with no key in the keychain shows as missing, and asks for the key', async () => {
    const identity = [{ key: 'HMAC_PAYMENT_SERVICE', value: 'payment' }, { key: 'HMAC_PAYMENT_KEY', value: SIGNING_KEY_SET }]
    useAppStore.setState({ grpcEnvironments: [{ id: 'g', name: 'QAT', color: 'blue', site: 'CP', variables: identity }], grpcWebEnvironments: [] })
    const environments = await rows()
    const props = { definition: { signing_service: '{{ HMAC_PAYMENT_SERVICE }}', signing_key: { variable: '{{ HMAC_PAYMENT_KEY }}' } }, environments, selected: 'CP/QAT', onWriteIdentity: async () => false, onSave: () => undefined, onClose: () => undefined, keySet: (place: SigningPlace, keyName: string) => clientApi.signingKeySet(place.pair, keyName) }
    const { unmount } = render(createElement(RequestSigningDialog, props))
    expect(await screen.findByLabelText('Secret key')).toBeInTheDocument()
    expect(screen.queryByTestId('client-hmac-key-state')).toBeNull()
    expect(tauri.calls).toContainEqual({ cmd: 'signing_key_status', args: { envId: 'g', variable: 'HMAC_PAYMENT_KEY' } })
    unmount()
    // With the key in the keychain it is "Set", and never shown.
    tauri.keychain.set('g/hmac_payment_key', KEY)
    render(createElement(RequestSigningDialog, props))
    expect(await screen.findByTestId('client-hmac-key-state')).toHaveTextContent('Set')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.getByTestId('client-hmac-key-state')).toHaveTextContent('Set')
    expect(document.body.innerHTML).not.toContain(KEY)
  })
})
