// The Lark sign-in's window side: the gate renders no app while closed, each state its words and buttons, the
// waiting state Lark's own numbers, and Settings › Lark 登录 shows status only (no input, no app id, no secret).
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The app's storage reads answer empty; every sign-in command answers nothing (the page keeps the state it was given).
const invoke = vi.hoisted(() => vi.fn(async (command: string, _args?: unknown): Promise<unknown> => (command === 'db_list_app_values' ? {} : command.startsWith('db_list_') ? [] : null)))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))
const copied = vi.hoisted(() => vi.fn(async (_text: string) => undefined))
vi.mock('../lib/clipboard', () => ({ copyTextToClipboard: copied }))

import { LoginGate, LoginGatePage } from './LoginGate'
import { LarkLoginSection } from './LarkLoginSection'
import { resetLarkLoginForTests, setLarkLoginForTests, watchRefusals, type LoginStatus } from './loginApi'

const NOW = Date.UTC(2026, 10, 29, 9, 40)
const SCOPES = ['offline_access', 'contact:contact.base:readonly', 'contact:user.base:readonly', 'contact:user.email:readonly', 'contact:user.phone:readonly', 'contact:user.employee:readonly', 'contact:user.department:readonly', 'contact:user.department_path:readonly']
const value = (v: string) => ({ state: 'value' as const, value: v })

function status(patch: Partial<LoginStatus> = {}): LoginStatus {
  return { phase: 'signed_out', identity: null, tenantTail: null, validUntil: null, nextCheckAt: null, reason: null, transientCode: null, flow: null, requestedScopes: SCOPES, addedByLark: 'auth:user.id:read', ...patch }
}

const identity = (missing: string[] = []) => ({
  name: 'Zhang San', enName: null, avatar: null, scope: [...SCOPES.filter((s) => !missing.includes(s)), 'auth:user.id:read'].join(' '), missingScopes: missing, statusMessage: null, signedInAt: NOW - 86_400_000, verifiedAt: NOW - 7_200_000,
  profile: { email: value('zhang.san@example.invalid'), enterpriseEmail: { state: 'empty' as const }, employeeNo: value('100231'), mobile: missing.length ? { state: 'empty' as const } : value('+86 139 0000 1234'),
    department: missing.length ? { state: 'scope_missing' as const } : value('Payments / Backend'), departmentIds: ['od-1'], jobTitle: missing.length ? { state: 'scope_missing' as const } : value('Engineer'),
    manager: missing.length ? { state: 'scope_missing' as const } : value('Li Si'), fetchedAt: NOW, contactCode: null },
})

beforeEach(() => {
  invoke.mockClear()
  copied.mockClear()
  ;(window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
})
afterEach(() => {
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  setLarkLoginForTests(null)
})

describe('the gate', () => {
  it('the_locked_gate_mounts_no_workbench: closed, the app is not rendered at all; signed in, it is', () => {
    setLarkLoginForTests(status())
    const view = render(<LoginGate><div data-testid="app">app</div></LoginGate>)
    expect(screen.queryByTestId('app')).toBeNull()
    expect(screen.getByTestId('lark-gate-backdrop')).toBeInTheDocument()
    expect(screen.getByTestId('lark-gate-title').textContent).toBe('Sign in to Penguin with Lark')
    act(() => setLarkLoginForTests(status({ phase: 'signed_in', identity: identity() })))
    view.rerender(<LoginGate><div data-testid="app">app</div></LoginGate>)
    expect(screen.getByTestId('app')).toBeInTheDocument()
  })

  it('renders nothing of the app before Rust first answers, and the app in a build without the sign-in', () => {
    setLarkLoginForTests(null)
    const view = render(<LoginGate><div data-testid="app">app</div></LoginGate>)
    expect(screen.queryByTestId('app')).toBeNull()
    act(() => setLarkLoginForTests(status({ phase: 'not_set_up' })))
    view.rerender(<LoginGate><div data-testid="app">app</div></LoginGate>)
    expect(screen.getByTestId('app')).toBeInTheDocument()
  })

  it('a page without Penguin behind it (a harness) shows the app: the Rust filter is the gate', () => {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
    setLarkLoginForTests(status())
    render(<LoginGate><div data-testid="app">app</div></LoginGate>)
    expect(screen.getByTestId('app')).toBeInTheDocument()
  })

  it('signed out: one Lark button, the stop row and the AI line; it asks Rust to begin', async () => {
    render(<LoginGatePage status={status()} now={NOW} />)
    expect(screen.getByText('Alert push, bot @ commands')).toBeInTheDocument()
    expect(screen.getByText(/AI tools are told/)).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByTestId('lark-gate-browser')) })
    expect(invoke).toHaveBeenCalledWith('lark_login_begin')
  })

  it('waiting: the code as text, the countdown from expiresAt, the interval from Lark, and the three actions', async () => {
    const flow = { userCode: 'KQ7M-3XPA', verificationUrl: 'https://accounts.larksuite.com/oauth/v1/device/verify?flow_id=f&user_code=KQ7M-3XPA', expiresAt: NOW + 592_000, interval: 7 }
    render(<LoginGatePage status={status({ phase: 'waiting', flow })} now={NOW} />)
    expect(screen.getByTestId('lark-gate-code').textContent).toBe('KQ7M-3XPA')
    expect(screen.getByTestId('lark-gate-left').textContent).toContain('9:52')
    expect(screen.getByTestId('lark-gate-asking').textContent).toContain('7 seconds')
    expect(document.querySelector('canvas')).toBeNull()
    expect(document.body.textContent).not.toMatch(/QR|二维码/)
    expect(screen.queryByText('Alert push, bot @ commands')).toBeNull()
    await act(async () => { fireEvent.click(screen.getByTestId('lark-gate-copy')) })
    expect(copied).toHaveBeenCalledWith(flow.verificationUrl)
    await act(async () => { fireEvent.click(screen.getByTestId('lark-gate-reopen')) })
    await act(async () => { fireEvent.click(screen.getByTestId('lark-gate-new-link')) })
    await act(async () => { fireEvent.click(screen.getByTestId('lark-gate-cancel')) })
    expect(invoke.mock.calls.map(([command]) => command).filter((c) => c.startsWith('lark_'))).toEqual(['lark_login_open_browser', 'lark_login_begin', 'lark_login_cancel'])
  })

  it.each([
    ['not_allowed', 20010, 'This Lark account cannot sign in to this Penguin'],
    ['secret_changed', 20002, 'Lark no longer accepts this version\'s app secret'],
    ['other_tenant', null, 'This account belongs to another company'],
    ['token_reused', 20073, 'Your sign-in may have been copied elsewhere'],
    ['session_expired', null, 'Sign in again'],
    ['denied', null, 'You pressed “Deny” in Lark'],
    ['something_new', 12345, 'The sign-in did not work'],
  ])('%s: its own words, and the stop row on every locked state', (code, larkCode, title) => {
    render(<LoginGatePage status={status({ reason: { code, larkCode, scopes: [], lastName: 'Zhang San' } })} now={NOW} />)
    expect(screen.getByTestId('lark-gate-title').textContent).toBe(title)
    expect(screen.getByText('Alert push, bot @ commands')).toBeInTheDocument()
    if (larkCode !== null) expect(document.body.textContent).toContain(String(larkCode))
  })

  it('extra scope: names the scope', () => {
    render(<LoginGatePage status={status({ reason: { code: 'extra_scope', larkCode: null, scopes: ['im:message:readonly'], lastName: null } })} now={NOW} />)
    expect(screen.getByText('im:message:readonly')).toBeInTheDocument()
    expect(screen.getByText('Nothing from this sign-in was saved')).toBeInTheDocument()
  })

  it('offline past the grace: retry, no new sign-in', async () => {
    render(<LoginGatePage status={status({ phase: 'offline', identity: identity(), nextCheckAt: NOW + 40_000 })} now={NOW} />)
    expect(screen.getByTestId('lark-gate-title').textContent).toBe('Cannot reach Lark')
    await act(async () => { fireEvent.click(screen.getByTestId('lark-gate-recheck')) })
    expect(invoke).toHaveBeenCalledWith('lark_login_recheck')
  })
})

describe('Settings › Lark sign-in', () => {
  it('status only: no input, no placeholder, no app id or secret; every requested scope ticked', () => {
    setLarkLoginForTests(status({ phase: 'signed_in', identity: identity(), tenantTail: 'c1651', nextCheckAt: NOW + 14_400_000 }))
    render(<LarkLoginSection now={NOW} />)
    expect(document.querySelector('input, textarea, select, [placeholder]')).toBeNull()
    expect(document.body.textContent).not.toMatch(/cli_|secret:|app_secret/i)
    for (const scope of SCOPES) expect(screen.getByTestId(`lark-scope-${scope}`).textContent).not.toContain('Not granted')
    expect(screen.getByText('auth:user.id:read')).toBeInTheDocument()
    expect(screen.getByText('Who may use it')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/allowlist|Base/)
    expect(screen.getByText('+86 139 0000 1234')).toBeInTheDocument()
  })

  it('a missing scope: its fields say no permission, the scope says not granted', () => {
    const missing = ['contact:contact.base:readonly', 'contact:user.department_path:readonly']
    setLarkLoginForTests(status({ phase: 'signed_in', identity: identity(missing), tenantTail: 'c1651' }))
    render(<LarkLoginSection now={NOW} />)
    expect(screen.getAllByText('No permission').length).toBeGreaterThanOrEqual(3)
    expect(screen.getByText('Lark gave none')).toBeInTheDocument()
    expect(screen.getByTestId('lark-scope-contact:contact.base:readonly').textContent).toContain('Not granted')
  })

  it('sign out asks first, in a centred popup, then calls Rust', async () => {
    setLarkLoginForTests(status({ phase: 'signed_in', identity: identity(), tenantTail: 'c1651' }))
    render(<LarkLoginSection now={NOW} />)
    fireEvent.click(screen.getByTestId('lark-settings-sign-out'))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(invoke).not.toHaveBeenCalledWith('lark_login_sign_out')
    await act(async () => { fireEvent.click(screen.getByTestId('lark-sign-out-confirm')) })
    expect(invoke).toHaveBeenCalledWith('lark_login_sign_out')
  })
})

describe('the security review of 2026-11-29', () => {
  it('m6: a failed status call shows the gate with a retry, never the app', async () => {
    resetLarkLoginForTests()
    invoke.mockImplementation(async (command: string) => {
      if (command === 'lark_login_status') throw new Error('no answer')
      return command === 'db_list_app_values' ? {} : command.startsWith('db_list_') ? [] : null
    })
    render(<LoginGate><div data-testid="app">app</div></LoginGate>)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(screen.queryByTestId('app')).toBeNull()
    expect(screen.getByTestId('lark-gate-page').getAttribute('data-reason')).toBe('status_failed')
    expect(screen.getByTestId('lark-gate-browser')).toBeInTheDocument()
    invoke.mockImplementation(async (command: string) => (command === 'db_list_app_values' ? {} : command.startsWith('db_list_') ? [] : null))
  })

  it('M2: a command Rust refuses with LOGIN_REQUIRED brings the gate up at once', async () => {
    setLarkLoginForTests(status({ phase: 'signed_in', identity: identity() }))
    const internals = { invoke: vi.fn(async (command: string): Promise<unknown> => { if (command === 'vault_read') throw { code: 'LOGIN_REQUIRED', message_zh: 'x', message_en: 'x', retryable: true }; return null }) }
    invoke.mockImplementation(async (command: string) => (command === 'lark_login_status' ? status({ phase: 'offline', identity: identity() }) : null))
    watchRefusals(internals as never)
    const view = render(<LoginGate><div data-testid="app">app</div></LoginGate>)
    expect(screen.getByTestId('app')).toBeInTheDocument()
    await act(async () => { await (internals.invoke as (c: string) => Promise<unknown>)('vault_read').catch(() => undefined); await new Promise((resolve) => setTimeout(resolve, 0)) })
    view.rerender(<LoginGate><div data-testid="app">app</div></LoginGate>)
    expect(screen.queryByTestId('app')).toBeNull()
    expect(screen.getByTestId('lark-gate')).toBeInTheDocument()
    invoke.mockImplementation(async (command: string) => (command === 'db_list_app_values' ? {} : command.startsWith('db_list_') ? [] : null))
  })

  it('the real app freezes Tauri internals: watching them must not crash the page (11-29 release crash)', () => {
    const internals = Object.freeze({ invoke: async (): Promise<unknown> => null })
    expect(() => watchRefusals(internals as never)).not.toThrow()
  })
})
