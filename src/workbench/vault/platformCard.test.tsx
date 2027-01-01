// Settings › 连接与凭据 › 平台 on a stand-in of Rust's commands: the empty card, the form, the save that reads /me, the
// three tiles, the token running out and expired, a failed read, and the 平台环境 popup. Made-up values (example.net,
// pa_test_0000); the Rust side's own tests cover what /me means.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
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
    if (cmd.startsWith('db_')) return null
    throw new Error(`no stand-in for ${cmd}`)
  }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))

import { dismissNotice, noticesNow } from '../components/page'
import { setLanguage } from '../lib/i18n'
import { resetSitesForTests } from '../sites/sitesApi'
import { OpsCredentials } from './OpsCredentials'
import type { PlatformMe, PlatformState, TokenState } from './opsApi'

const ADDRESS = 'https://platform.example.net'
const TOKEN = 'pa_test_0000'
const place = (site: string, project: string, env: string, features: string[]) => ({ site, project, env, features, usable: features.length > 0 })
const me = (patch: Partial<PlatformMe> = {}): PlatformMe => ({
  expiresAt: '2027-01-20T06:05:42Z', daysLeft: 29, hoursLeft: 701, state: 'valid',
  systems: [{ system: 'argocd', canView: true, canChange: true }, { system: 'vault', canView: true, canChange: false }],
  environments: [
    place('alpha', 'alpha-shop', 'qat', ['argocd_read', 'argocd_logs', 'argocd_restart', 'vault_read', 'vault_edit']),
    place('alpha', 'alpha-shop', 'uat', ['argocd_read', 'argocd_sync']),
    place('alpha', 'alpha-pay', 'qat', []),
    place('alpha', 'alpha-shop', 'ext', ['argocd_read', 'future_feature']),
    place('beta', 'beta-shop', 'ext', ['vault_read']),
    place('beta', 'beta-shop', 'qat', ['vault_read']),
  ],
  ...patch,
})
const CHECKED_AT = 1_766_000_000_000

/** What Rust keeps: the address, the token, the /me read with them, and why the last read failed (kept until a read
 *  succeeds or the token changes). */
let saved: { address: string | null; token: string | null; me: PlatformMe | null; error: PlatformState['error'] }
/** What the next /me read gives (a refresh, or a passing 测试连接). */
let next: PlatformMe

const FAILED_AT = CHECKED_AT + 60_000
/** Rust's word for a failed read (`http::status_word`). */
const wordOf = (code: string): 'credentials_rejected' | 'unreachable' | 'error' => (code.startsWith('PLATFORM_TOKEN_') ? 'credentials_rejected' : code === 'UNREACHABLE' ? 'unreachable' : 'error')
/** Rust's judgement of the token (`ops/platform/mod.rs` judged): nothing saved; the kept end come, by the clock alone;
 *  the last read refused it; the kept /me by the clock; nothing kept. */
const tokenNow = (): TokenState => (saved.address === null || saved.token === null ? 'none'
  : saved.me?.state === 'expired' ? 'expired'
  : saved.error?.code === 'PLATFORM_TOKEN_REJECTED' ? 'rejected'
  : saved.me?.state ?? 'unread')
const stateNow = (): PlatformState => ({
  address: saved.address, tokenSaved: saved.token !== null, token: tokenNow(), routed: true, me: saved.me, checkedAt: saved.me ? CHECKED_AT : null, error: saved.error,
  status: saved.error ? { status: wordOf(saved.error.code), checkedAt: FAILED_AT } : saved.me ? { status: 'ok', checkedAt: CHECKED_AT } : null,
})
const REJECTED = { code: 'PLATFORM_TOKEN_REJECTED', message_zh: '平台不认这个令牌', message_en: 'The platform does not accept this token', retryable: false }
const sent = (command: string): Args[] => ipc.calls.filter(([cmd]) => cmd === command).map(([, args]) => args)
const card = (): HTMLElement => screen.getByTestId('creds-platform-card')
const said = (): string[] => noticesNow().map((notice) => notice.text)

beforeEach(() => {
  ipc.handlers.clear()
  ipc.calls.length = 0
  resetSitesForTests()
  dismissNotice()
  window.location.hash = '#settings/connections'
  saved = { address: null, token: null, me: null, error: null }
  next = me()
  ipc.handlers.set('sites_list', () => [])
  ipc.handlers.set('jenkins_url_get', () => null)
  ipc.handlers.set('grafana_url_get', () => null)
  ipc.handlers.set('sls_settings_get', () => null)
  ipc.handlers.set('ops_credential_status', ({ system }) => (system === 'platform' && saved.token !== null
    ? { set: true, username: null, kind: 'token', secret: saved.token }
    : { set: false, username: null, kind: null, secret: null }))
  ipc.handlers.set('platform_state', ({ refresh }) => {
    // As Rust: a refresh reads /me when none is kept for this address and token (or it is old), never without both.
    if (refresh && saved.address !== null && saved.token !== null && saved.me === null) saved.me = next
    return stateNow()
  })
  ipc.handlers.set('platform_url_set', ({ url }) => {
    if (url !== null && !String(url).startsWith('http')) throw 'The platform address must start with http:// or https://'
    if (url !== saved.address) { saved.me = null; saved.error = null }
    saved.address = url as string | null
    return saved.address
  })
  ipc.handlers.set('ops_credential_set', ({ system, secret }) => {
    expect(system).toBe('platform')
    saved.token = String(secret)
    saved.me = null
    saved.error = null
    return { set: true, username: null, kind: 'token', secret }
  })
  ipc.handlers.set('ops_credential_clear', () => { saved.token = null; saved.me = null; saved.error = null; return null })
  ipc.handlers.set('ops_check', () => { saved.me = next; saved.error = null; return { status: 'ok', error: null } })
})

/** The page with the 平台 card read. */
const open = async (): Promise<HTMLElement> => {
  render(<OpsCredentials />)
  return screen.findByTestId('creds-platform-card')
}
const connected = (patch: Partial<PlatformMe> = {}): void => { saved = { address: ADDRESS, token: TOKEN, me: me(patch), error: null } }
const type = (form: HTMLElement, label: string, value: string): void => { fireEvent.change(within(form).getByLabelText(label), { target: { value } }) }
const TOKEN_LABEL = 'Token'

describe('Settings › 连接与凭据 › 平台: nothing saved yet', () => {
  it('shows what the platform is for (no penguin: the page has data), the three steps and 添加平台 right there; no form, no field, no edit', async () => {
    await open()
    const empty = await screen.findByTestId('creds-platform-empty')
    expect(within(card()).getByRole('heading', { name: 'Platform' })).toBeTruthy()
    expect(screen.getByTestId('creds-platform-state').textContent).toBe('Not added')
    expect(empty.querySelector('img')).toBeNull()
    expect(within(empty).getByText('No platform yet')).toBeTruthy()
    expect(empty.textContent).toContain('the Vault and Argo CD of many environments can connect through it')
    expect(within(empty).getAllByRole('listitem').map((step) => step.textContent)).toEqual(['1Create a token on the platform\'s web page', '2Enter the address and the token here', '3In an environment below, choose "Through platform"'])
    expect(within(card()).queryByRole('textbox')).toBeNull()
    expect(within(card()).queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(within(card()).queryByRole('button', { name: 'Test connection' })).toBeNull()
    // Opened, the card asks Rust once for a /me that is old (here: none, so nothing goes out).
    expect(sent('platform_state')[0]).toEqual({ refresh: true })
    expect(sent('platform_url_get')).toEqual([])
  })

  it('添加平台 waits until the store has said whether a token is saved', async () => {
    const waiting: Array<(value: unknown) => void> = []
    ipc.handlers.set('ops_credential_status', () => new Promise((resolve) => { waiting.push(resolve) }))
    await open()
    const add = await screen.findByRole('button', { name: 'Add platform' }) as HTMLButtonElement
    expect(add.disabled).toBe(true)
    await act(async () => { for (const answer of waiting) answer({ set: false, username: null, kind: null, secret: null }) })
    expect(add.disabled).toBe(false)
  })

  it('a card that could not be read says so with 重试, never as "nothing saved"', async () => {
    ipc.handlers.set('platform_state', () => { throw { code: 'INTERNAL', message_zh: '内部错误', message_en: 'Internal error', retryable: false } })
    await open()
    expect((await screen.findByTestId('platform-state-failed')).textContent).toContain('Could not read the address')
    expect(screen.queryByTestId('creds-platform-empty')).toBeNull()
    ipc.handlers.set('platform_state', () => stateNow())
    await act(async () => { fireEvent.click(within(card()).getByRole('button', { name: 'Retry' })) })
    expect(await screen.findByTestId('creds-platform-empty')).toBeTruthy()
    // The first read never came back: 重试 is still the read that may refresh an old /me.
    expect(sent('platform_state').map((args) => args.refresh)).toEqual([true, true])
  })
})

describe('Settings › 连接与凭据 › 平台: the form', () => {
  it('添加平台 opens the form in place with the focus in 地址, both fields empty and with no hint text; 取消 and Esc go back with the focus on 添加平台', async () => {
    await open()
    fireEvent.click(await screen.findByRole('button', { name: 'Add platform' }))
    const form = screen.getByTestId('creds-platform-form')
    const address = within(form).getByLabelText('Address') as HTMLInputElement
    const token = within(form).getByLabelText(TOKEN_LABEL) as HTMLInputElement
    expect(document.activeElement).toBe(address)
    expect([address.value, token.value]).toEqual(['', ''])
    expect(form.querySelector('[placeholder]')).toBeNull()
    expect(form.className).toContain('pg-ly-open')
    expect(screen.getByTestId('creds-platform-state').textContent).toBe('Not added')
    expect(within(form).queryByRole('button', { name: 'Clear credential' })).toBeNull()
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add platform' })))
    expect(screen.getByTestId('creds-platform-empty')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Add platform' }))
    fireEvent.keyDown(screen.getByTestId('creds-platform-form'), { key: 'Escape' })
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add platform' })))
    expect(sent('platform_url_set')).toEqual([])
    expect(sent('ops_credential_set')).toEqual([])
  })

  it('an address Rust refuses is said under the fields, and no token is saved; plain http is warned about while typing', async () => {
    await open()
    fireEvent.click(await screen.findByRole('button', { name: 'Add platform' }))
    const form = screen.getByTestId('creds-platform-form')
    type(form, 'Address', 'http://platform.example.net')
    expect(form.textContent).toContain('This is http (not encrypted)')
    type(form, 'Address', 'platform.example.net')
    type(form, TOKEN_LABEL, TOKEN)
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })) })
    expect(screen.getByTestId('creds-platform-error').textContent).toBe('The platform address must start with http:// or https://')
    expect(screen.getByTestId('creds-platform-form')).toBeTruthy()
    expect(sent('ops_credential_set')).toEqual([])
    expect(said()).toEqual([])
  })

  it('保存 stores the address, then the token for that address, reads /me, and says how many 平台环境 it read', async () => {
    await open()
    fireEvent.click(await screen.findByRole('button', { name: 'Add platform' }))
    const form = screen.getByTestId('creds-platform-form')
    type(form, 'Address', ` ${ADDRESS} `)
    type(form, TOKEN_LABEL, TOKEN)
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })) })
    const order = ipc.calls.map(([cmd]) => cmd).filter((cmd) => ['platform_url_set', 'ops_credential_set', 'platform_state'].includes(cmd))
    expect(order.slice(1, 4)).toEqual(['platform_url_set', 'ops_credential_set', 'platform_state'])
    expect(sent('platform_url_set')).toEqual([{ url: ADDRESS }])
    expect(sent('ops_credential_set')).toEqual([{ system: 'platform', site: null, env: null, username: null, secret: TOKEN, kind: 'token', expectedAddress: ADDRESS }])
    expect(sent('platform_state')[1]).toEqual({ refresh: true })
    expect(said()).toEqual(['Saved; 6 platform environments read'])
    // The values in full, as saved, and what was read under them.
    await waitFor(() => expect(screen.queryByTestId('creds-platform-form')).toBeNull())
    expect(screen.getByTestId('creds-platform-address').textContent).toContain(ADDRESS)
    expect(screen.getByTestId('creds-platform-secret').textContent).toContain(TOKEN)
    expect(screen.getByTestId('creds-platform-tiles')).toBeTruthy()
    expect(screen.getByTestId('creds-platform-state').textContent).toBe('Connected')
  })

  it('a save whose /me read fails is still saved, and the card says why it read nothing, after the page reads again too', async () => {
    // As Rust: the refused read is kept, and every later read says it until one succeeds.
    ipc.handlers.set('platform_state', ({ refresh }) => {
      if (refresh && saved.address !== null && saved.token !== null && saved.me === null) saved.error = REJECTED
      return stateNow()
    })
    await open()
    fireEvent.click(await screen.findByRole('button', { name: 'Add platform' }))
    const form = screen.getByTestId('creds-platform-form')
    type(form, 'Address', ADDRESS)
    type(form, TOKEN_LABEL, TOKEN)
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })) })
    expect(said()).toEqual(['Saved'])
    expect(sent('ops_credential_set')).toHaveLength(1)
    await waitFor(() => expect(screen.queryByTestId('creds-platform-form')).toBeNull())
    // The page read again after the save (refresh: false): the reason is still there, in Rust's word for it.
    expect(sent('platform_state').at(-1)).toEqual({ refresh: false })
    expect(screen.getByTestId('creds-platform-read-error').textContent).toBe('The platform could not be read this time. The platform does not accept this token')
    expect(screen.queryByTestId('creds-platform-unread')).toBeNull()
    // Rust's state of the token: refused (P4), said in the card's own words.
    expect(screen.getByTestId('creds-platform-state').textContent).toBe('Token refused')
    // A refused token can be replaced right here.
    expect(within(card()).getByRole('button', { name: 'Replace token' })).toBeTruthy()
  })
})

describe('Settings › 连接与凭据 › 平台: connected', () => {
  it('shows the address and the token in full, then the three tiles: the token\'s life, what it may do, and its 平台环境', async () => {
    connected()
    await open()
    await waitFor(() => expect(screen.getByTestId('creds-platform-state').textContent).toBe('Connected'))
    expect(screen.getByTestId('creds-platform-address').textContent).toContain(ADDRESS)
    expect(screen.getByTestId('creds-platform-secret').textContent).toContain(TOKEN)
    expect(screen.getByTestId('creds-platform-read').textContent).toContain('What Penguin read from the platform')
    const life = screen.getByTestId('creds-platform-life')
    expect(within(life).getByRole('heading').textContent).toBe('Token validity')
    expect(screen.getByTestId('creds-platform-ring').textContent).toBe('29days')
    // 29 of the 90 days the longest token lives.
    expect(screen.getByTestId('creds-platform-ring').dataset.fill).toBe('0.32')
    expect(screen.getByTestId('creds-platform-life-word').textContent).toBe('Valid')
    expect(life.textContent).toMatch(/Expires .*2027/)
    const rights = screen.getByTestId('creds-platform-rights')
    expect(within(rights).getByRole('heading').textContent).toBe('What the token may do')
    expect(screen.getByTestId('creds-platform-can-argocd').textContent).toBe('Argo CDCan viewCan operate')
    expect(screen.getByTestId('creds-platform-can-vault').textContent).toBe('VaultCan view')
    expect(rights.textContent).toContain('Can operate = restart, change secrets')
    const envs = screen.getByTestId('creds-platform-envs')
    expect(within(envs).getByRole('heading').textContent).toBe('Platform environments')
    expect(screen.getByTestId('creds-platform-usable').textContent).toBe('5 of 6 usable')
    const ticks = within(envs).getByTestId('creds-platform-ticks').children
    expect(ticks).toHaveLength(6)
    expect([...ticks].map((tick) => tick.className.includes('bg-success'))).toEqual([true, true, true, true, true, false])
    expect(screen.getByTestId('creds-platform-note').textContent).toBe('Saving changes no environment: it is used only where you choose "Through platform" below.')
    expect(within(card()).queryByRole('button', { name: 'Replace token' })).toBeNull()
    expect(within(card()).getByRole('button', { name: 'Test connection' })).toBeTruthy()
  })

  it('a system the token may not use says 没有权限 in its row', async () => {
    connected({ systems: [{ system: 'argocd', canView: false, canChange: false }, { system: 'vault', canView: true, canChange: true }] })
    await open()
    expect((await screen.findByTestId('creds-platform-can-argocd')).textContent).toBe('Argo CDNo access')
    expect(screen.getByTestId('creds-platform-can-vault').textContent).toBe('VaultCan viewCan operate')
  })

  it('a token that sees no 平台环境 shows 0 of 0 and no list to open', async () => {
    connected({ environments: [] })
    await open()
    expect((await screen.findByTestId('creds-platform-usable')).textContent).toBe('0 of 0 usable')
    expect(screen.queryByTestId('creds-platform-list')).toBeNull()
  })

  it('a saved token never read yet says how to read it; 测试连接 reads /me and the tiles come', async () => {
    saved = { address: ADDRESS, token: TOKEN, me: null, error: null }
    ipc.handlers.set('platform_state', () => stateNow())
    await open()
    expect((await screen.findByTestId('creds-platform-unread')).textContent).toBe('What this token may do has not been read yet: choose Test connection to read it.')
    expect(screen.getByTestId('creds-platform-state').textContent).toBe('Saved, not tested')
    await act(async () => { fireEvent.click(within(card()).getByRole('button', { name: 'Test connection' })) })
    expect(sent('ops_check')).toEqual([{ system: 'platform', site: null, env: null }])
    expect(await screen.findByTestId('creds-platform-tiles')).toBeTruthy()
    expect(sent('platform_state').at(-1)).toEqual({ refresh: false })
    expect(screen.getByTestId('creds-platform-state').textContent).toBe('Connected')
  })

  it('a read that failed says why, and keeps showing the last good /me', async () => {
    saved = { address: ADDRESS, token: TOKEN, me: me(), error: { code: 'UNREACHABLE', message_zh: '连不上平台', message_en: 'The platform did not answer', retryable: true } }
    await open()
    expect((await screen.findByTestId('creds-platform-read-error')).textContent).toBe('The platform could not be read this time. The platform did not answer')
    expect(screen.getByTestId('creds-platform-tiles')).toBeTruthy()
    expect(screen.getByTestId('creds-platform-state').textContent).toBe('Unreachable')
    // The tiles are what was read last time, and say so.
    expect(within(screen.getByTestId('creds-platform-rights')).getByRole('heading').textContent).toBe('Rights read last time')
    expect(within(screen.getByTestId('creds-platform-envs')).getByRole('heading').textContent).toBe('Environments read last time')
    // Not the token's fault: no 换令牌.
    expect(within(card()).queryByRole('button', { name: 'Replace token' })).toBeNull()
  })

  it('a token the platform refuses before its end: the card says 被拒绝 in red, keeps its days and date, says what stopped and offers 换令牌', async () => {
    saved = { address: ADDRESS, token: TOKEN, me: me(), error: REJECTED }
    await open()
    expect((await screen.findByTestId('creds-platform-state')).textContent).toBe('Token refused')
    expect(screen.getByTestId('creds-platform-state').dataset.tone).toBe('bad')
    // The clock still says valid; Rust's state is what is shown.
    expect(screen.getByTestId('creds-platform-life-word').textContent).toBe('Refused')
    expect(screen.getByTestId('creds-platform-ring').textContent).toBe('29days')
    expect(screen.getByTestId('creds-platform-ring').className).toContain('text-destructive')
    expect(screen.getByTestId('creds-platform-ring').dataset.fill).toBe('0.32')
    expect(screen.getByTestId('creds-platform-life').textContent).toMatch(/Expires .*2027/)
    expect(within(screen.getByTestId('creds-platform-rights')).getByRole('heading').textContent).toBe('Rights read last time')
    expect(screen.getByTestId('creds-platform-note').textContent).toBe('Only what goes through the platform has stopped: the environments are fine, direct connections work as before, and Penguin does not switch back to direct by itself.')
    // The pill, the ring and the note say it: no read error beside them sends the owner to the page he is on.
    expect(screen.queryByTestId('creds-platform-read-error')).toBeNull()
    fireEvent.click(within(card()).getByRole('button', { name: 'Show these 6' }))
    expect(screen.getByRole('dialog', { name: 'Platform environments' }).textContent).toContain('The 6 read last time: the token was refused')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(within(card()).getByRole('button', { name: 'Replace token' }))
    expect(document.activeElement).toBe(within(screen.getByTestId('creds-platform-form')).getByLabelText('New token'))
  })

  it('a read that failed with nothing kept says only why', async () => {
    saved = { address: ADDRESS, token: TOKEN, me: null, error: { code: 'PLATFORM_ADDRESS_WRONG', message_zh: '这个地址不是平台', message_en: 'This address is not the platform', retryable: false } }
    ipc.handlers.set('platform_state', () => stateNow())
    await open()
    expect((await screen.findByTestId('creds-platform-read-error')).textContent).toContain('This address is not the platform')
    expect(screen.queryByTestId('creds-platform-unread')).toBeNull()
    expect(screen.queryByTestId('creds-platform-tiles')).toBeNull()
  })

  it('清除凭据 asks first, then removes the token through the credential command and the card reads again', async () => {
    connected()
    await open()
    fireEvent.click(await within(card()).findByRole('button', { name: 'Edit' }))
    fireEvent.click(within(screen.getByTestId('creds-platform-form')).getByRole('button', { name: 'Clear credential' }))
    const dialog = screen.getByRole('dialog', { name: 'Clear the Platform credential?' })
    expect(dialog.textContent).toContain('The saved Platform credential is deleted from this computer')
    await act(async () => { fireEvent.click(screen.getByTestId('creds-clear-confirm')) })
    expect(sent('ops_credential_clear')).toEqual([{ system: 'platform', site: null, env: null }])
    expect(said()).toContain('Cleared')
    await waitFor(() => expect(screen.getByTestId('creds-platform-state').textContent).toBe('Token missing'))
    expect(screen.queryByTestId('creds-platform-read')).toBeNull()
  })
})

describe('Settings › 连接与凭据 › 平台: the token running out', () => {
  it('7 days or less: the pill says how many days, the ring turns amber, 换令牌 is there with how to get a new token', async () => {
    connected({ daysLeft: 6, hoursLeft: 150, state: 'expiring', expiresAt: '2026-12-29T06:05:42Z' })
    await open()
    expect((await screen.findByTestId('creds-platform-state')).textContent).toBe('Token expires in 6 days')
    expect(screen.getByTestId('creds-platform-state').dataset.tone).toBe('warn')
    expect(screen.getByTestId('creds-platform-life-word').textContent).toBe('Expires soon')
    expect(screen.getByTestId('creds-platform-ring').className).toContain('warn')
    expect(screen.getByTestId('creds-platform-note').textContent).toBe('Create a new token on the platform\'s web page, then choose Replace token and paste it in; Penguin cannot renew it by itself.')
    expect(within(card()).getByRole('button', { name: 'Replace token' })).toBeTruthy()
    expect(within(screen.getByTestId('creds-platform-rights')).getByRole('heading').textContent).toBe('What the token may do')
  })

  it('on its last day it counts hours, in the ring and in the pill', async () => {
    // Rust counts days up: the last day is day 1.
    connected({ daysLeft: 1, hoursLeft: 5, state: 'expiring' })
    await open()
    expect((await screen.findByTestId('creds-platform-state')).textContent).toBe('Token expires in 5 hours')
    expect(screen.getByTestId('creds-platform-ring').textContent).toBe('5hours')
    expect(screen.getByTestId('creds-platform-ring').dataset.fill).toBe('0.01')
  })

  it('with 1 hour left it says 1 hour, not 1 hours', async () => {
    connected({ daysLeft: 1, hoursLeft: 1, state: 'expiring' })
    await open()
    expect((await screen.findByTestId('creds-platform-state')).textContent).toBe('Token expires in 1 hour')
    expect(screen.getByTestId('creds-platform-ring').textContent).toBe('1hour')
    await act(async () => { setLanguage('zh') })
    expect(screen.getByTestId('creds-platform-state').textContent).toBe('令牌还有 1 小时过期')
    setLanguage('en')
  })

  it('in its last hour it says under an hour, never 0 hours', async () => {
    connected({ daysLeft: 1, hoursLeft: 0, state: 'expiring' })
    await open()
    expect((await screen.findByTestId('creds-platform-state')).textContent).toBe('Token expires in under an hour')
    expect(screen.getByTestId('creds-platform-ring').textContent).toBe('<1hour')
    expect(screen.getByTestId('creds-platform-life-word').textContent).toBe('Expires soon')
  })

  it('expired: the tiles say what was read last time, the ring is empty and red, and one sentence says only the platform part stopped', async () => {
    connected({ daysLeft: 0, hoursLeft: 0, state: 'expired', expiresAt: '2026-12-21T06:05:42Z' })
    await open()
    expect((await screen.findByTestId('creds-platform-state')).textContent).toBe('Token expired')
    expect(screen.getByTestId('creds-platform-state').dataset.tone).toBe('bad')
    expect(screen.getByTestId('creds-platform-ring').textContent).toBe('0days')
    expect(screen.getByTestId('creds-platform-ring').querySelectorAll('circle')).toHaveLength(1)
    expect(screen.getByTestId('creds-platform-life-word').textContent).toBe('Expired')
    expect(screen.getByTestId('creds-platform-life').textContent).toMatch(/Expired .*2026/)
    expect(within(screen.getByTestId('creds-platform-rights')).getByRole('heading').textContent).toBe('Rights read last time')
    expect(within(screen.getByTestId('creds-platform-envs')).getByRole('heading').textContent).toBe('Environments read last time')
    expect(screen.getByTestId('creds-platform-note').textContent).toBe('Only what goes through the platform has stopped: the environments are fine, direct connections work as before, and Penguin does not switch back to direct by itself.')
  })

  it('换令牌 opens the form with the focus in an empty 新令牌 field; the new token is read, and the card is valid again', async () => {
    connected({ daysLeft: 0, hoursLeft: 0, state: 'expired', expiresAt: '2026-12-21T06:05:42Z' })
    await open()
    fireEvent.click(await within(card()).findByRole('button', { name: 'Replace token' }))
    const form = screen.getByTestId('creds-platform-form')
    const token = within(form).getByLabelText('New token') as HTMLInputElement
    expect(document.activeElement).toBe(token)
    expect(token.value).toBe('')
    expect(form.querySelector('[placeholder]')).toBeNull()
    expect((within(form).getByLabelText('Address') as HTMLInputElement).value).toBe(ADDRESS)
    // Nothing typed yet: nothing to save (an empty field here never reads as "remove the token").
    expect((within(form).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    // 取消 hands the focus back to 换令牌.
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(document.activeElement).toBe(within(card()).getByRole('button', { name: 'Replace token' })))
    fireEvent.click(within(card()).getByRole('button', { name: 'Replace token' }))
    // Pasted where the caret is, as a person does: the field holds the new token alone.
    await userEvent.setup().paste('pa_test_0001')
    expect((within(screen.getByTestId('creds-platform-form')).getByLabelText('New token') as HTMLInputElement).value).toBe('pa_test_0001')
    await act(async () => { fireEvent.click(within(screen.getByTestId('creds-platform-form')).getByRole('button', { name: 'Save' })) })
    expect(sent('ops_credential_set')).toEqual([{ system: 'platform', site: null, env: null, username: null, secret: 'pa_test_0001', kind: 'token', expectedAddress: ADDRESS }])
    expect(said()).toEqual(['Saved; 6 platform environments read'])
    await waitFor(() => expect(screen.getByTestId('creds-platform-state').textContent).toBe('Connected'))
    expect(within(card()).queryByRole('button', { name: 'Replace token' })).toBeNull()
    expect(screen.getByTestId('creds-platform-life-word').textContent).toBe('Valid')
    // 换令牌 is gone with the old token: the focus is on 修改.
    await waitFor(() => expect(document.activeElement).toBe(within(card()).getByRole('button', { name: 'Edit' })))
  })
})

describe('Settings › 连接与凭据 › 平台: the 平台环境 popup', () => {
  it('看这 N 个 opens a centred popup listing each 平台环境 with what it may do in plain words, 没有权限 where nothing', async () => {
    connected()
    await open()
    const opener = await screen.findByRole('button', { name: 'Show these 6' })
    opener.focus()
    fireEvent.click(opener)
    const dialog = screen.getByRole('dialog', { name: 'Platform environments' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.hasAttribute('data-pg-popup')).toBe(true)
    expect(dialog.textContent).toContain('The 6 this token can see on the platform')
    expect(dialog.textContent).toContain('5 usable')
    expect(dialog.textContent).toContain('1 without access')
    const rows = within(screen.getByTestId('creds-platform-env-list')).getAllByRole('listitem')
    expect(rows.map((row) => row.textContent)).toEqual([
      'alpha / alpha-shop / qatView Argo CDRead logsRestart DeploymentRead secretsChange secrets',
      'alpha / alpha-shop / uatView Argo CDSync',
      'alpha / alpha-pay / qatNo access',
      // A feature Penguin has no words for yet is shown as the platform names it.
      'alpha / alpha-shop / extView Argo CDfuture_feature',
      'beta / beta-shop / extRead secrets',
      'beta / beta-shop / qatRead secrets',
    ])
    // Escape closes it, and the focus is back on what opened it.
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(opener)
  })

  it('关闭 closes it; after the token ended it says the list is the one read last time', async () => {
    connected({ daysLeft: 0, hoursLeft: 0, state: 'expired' })
    await open()
    fireEvent.click(await screen.findByRole('button', { name: 'Show these 6' }))
    const dialog = screen.getByRole('dialog', { name: 'Platform environments' })
    expect(dialog.textContent).toContain('The 6 read last time: the token has expired')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})
