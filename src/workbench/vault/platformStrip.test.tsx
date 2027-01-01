// The platform token's strip (PLAN D17) on a stand-in of Rust's commands and events: what it says in each state of the
// token, that it follows Rust's `platform-token` event without a reload, × and the 平台 form putting it away, and its
// 换令牌 opening Settings › 连接与凭据 › 平台 with the new token's field from another module and from another Settings
// page (MOCK-LESSONS 1). Made-up values (example.net, pa_test_0000).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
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
    if (cmd.startsWith('db_list_')) return []
    if (cmd.startsWith('db_count_')) return 0
    // The frame's own reads (runtime, network, Lark login): nothing to say.
    return null
  }),
}))
// Rust's events: each listener is kept until it stops listening (`tell` plays one to all of them).
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: Heard[1]) => { const one: Heard = [name, handler]; ipc.heard.push(one); return () => { ipc.heard.splice(ipc.heard.indexOf(one), 1) } }),
}))
vi.mock('@/hooks/useErrorLogUnread', () => ({ useErrorLogUnread: () => ({ unread: 0, markSeen: vi.fn() }) }))

import { useAppStore } from '@/lib/store'
import { setLanguage } from '../lib/i18n'
import { SettingsPage } from '../settings/SettingsPage'
import { registerSettingsPanels } from '../settings/settingsPanels'
import type { MainModule } from '../shell/modules'
import { PenguinWorkbench } from '../shell/PenguinWorkbench'
import { resetSitesForTests } from '../sites/sitesApi'
import { OpsCredentials } from './OpsCredentials'
import type { PlatformMe, PlatformState, TokenState } from './opsApi'
import { PlatformCard } from './PlatformCard'
import { PlatformStrip } from './PlatformStrip'

registerSettingsPanels({ opsCredentials: OpsCredentials })

const ADDRESS = 'https://platform.example.net'
const TOKEN = 'pa_test_0000'
const me = (patch: Partial<PlatformMe> = {}): PlatformMe => ({
  expiresAt: '2026-12-29T06:05:42Z', daysLeft: 6, hoursLeft: 150, state: 'expiring',
  systems: [{ system: 'argocd', canView: true, canChange: true }, { system: 'vault', canView: true, canChange: true }],
  environments: [{ site: 'alpha', project: 'alpha-shop', env: 'qat', features: ['argocd_read'], usable: true }],
  ...patch,
})
/** What Rust answers `platform_state` with: a saved address and token, its state and the kept /me. */
let platform: PlatformState | null
const saved = (token: TokenState, patch: Partial<PlatformMe> = {}): PlatformState => ({
  address: ADDRESS, tokenSaved: true, token, me: token === 'unread' ? null : me(patch), checkedAt: 1_766_000_000_000, error: null, status: { status: 'ok', checkedAt: 1_766_000_000_000 }, routed: true,
})
const EXPIRED = { daysLeft: 0, hoursLeft: 0, state: 'expired' as const, expiresAt: '2026-12-21T06:05:42Z' }

/** Rust says the token's state changed, to everything listening. */
const tell = async (): Promise<void> => {
  await act(async () => { for (const [name, handler] of [...ipc.heard]) if (name === 'platform-token') handler({ payload: { token: platform?.token ?? 'none' } }) })
}
const strip = (): HTMLElement => screen.getByTestId('platform-strip')
const open = (): boolean => strip().hasAttribute('data-open')
const words = (): string | null => screen.queryByTestId('platform-strip-say')?.querySelector('span')?.textContent ?? null
const reads = (): Args[] => ipc.calls.filter(([cmd]) => cmd === 'platform_state').map(([, args]) => args)

beforeEach(() => {
  ipc.handlers.clear()
  ipc.calls.length = 0
  ipc.heard.length = 0
  resetSitesForTests()
  platform = null
  ipc.handlers.set('platform_state', () => platform)
})
afterEach(() => { cleanup(); setLanguage('en') })

/** The strip with Rust's state read. */
const shown = async (): Promise<void> => {
  render(<PlatformStrip />)
  await waitFor(() => expect(reads()).toHaveLength(1))
  await act(async () => { await Promise.resolve() })
}

describe('the token strip: what it says', () => {
  it('says nothing (folded, nothing to tab to) with no platform, a token not read yet, a valid one, or no answer at all', async () => {
    for (const state of [null, { ...saved('none'), address: null, tokenSaved: false, me: null }, saved('unread'), saved('valid', { daysLeft: 29, hoursLeft: 701, state: 'valid' })]) {
      platform = state
      await shown()
      expect(open()).toBe(false)
      expect(strip().firstElementChild!.hasAttribute('inert')).toBe(true)
      expect(screen.queryByRole('status')).toBeNull()
      cleanup()
      ipc.calls.length = 0
    }
    // Read once, from what Rust keeps: never a read of the platform itself.
    ipc.handlers.set('platform_state', () => { throw { code: 'INTERNAL', message_zh: '内部错误', message_en: 'Internal error', retryable: false } })
    await shown()
    expect(open()).toBe(false)
  })

  it('running out: the days left, hours on the last day, under an hour in the last one; 换令牌 is the 平台 form\'s address', async () => {
    for (const [patch, said] of [
      [{}, 'The platform token expires in 6 days'],
      [{ daysLeft: 1, hoursLeft: 5 }, 'The platform token expires in 5 hours'],
      [{ daysLeft: 1, hoursLeft: 1 }, 'The platform token expires in 1 hour'],
      [{ daysLeft: 1, hoursLeft: 0 }, 'The platform token expires in under an hour'],
    ] as const) {
      platform = saved('expiring', patch)
      await shown()
      expect(open()).toBe(true)
      expect(strip().firstElementChild!.hasAttribute('inert')).toBe(false)
      expect(words()).toBe(said)
      expect(screen.getByRole('status').hasAttribute('data-stopped')).toBe(false)
      expect(screen.getByTestId('platform-strip-renew').textContent).toBe('Replace token')
      expect(screen.getByTestId('platform-strip-renew').getAttribute('href')).toBe('#settings/connections/platform')
      cleanup()
      ipc.calls.length = 0
    }
  })

  it('expired or refused: some functions have stopped, said in the colour of what stopped, in Chinese too', async () => {
    for (const [state, en, zh] of [
      [saved('expired', EXPIRED), 'The platform token has expired: some functions have stopped', '平台令牌已过期，部分功能已停'],
      // Refused before its end: the clock still has days, Rust's state is what is said.
      [saved('rejected', { daysLeft: 29, hoursLeft: 701, state: 'valid' }), 'The platform refused its token: some functions have stopped', '平台令牌被拒绝，部分功能已停'],
    ] as const) {
      platform = state
      await shown()
      expect(words()).toBe(en)
      expect(screen.getByRole('status').hasAttribute('data-stopped')).toBe(true)
      await act(async () => { setLanguage('zh') })
      expect(words()).toBe(zh)
      expect(screen.getByTestId('platform-strip-renew').textContent).toBe('换令牌')
      expect(screen.getByTestId('platform-strip-close').getAttribute('aria-label')).toBe('关闭')
      cleanup()
      ipc.calls.length = 0
      setLanguage('en')
    }
  })

  it('stopped with nothing going through the platform: it says the token stopped, not that something did, in Chinese too', async () => {
    for (const [state, en, zh] of [
      [{ ...saved('expired', EXPIRED), routed: false }, 'The platform token has expired', '平台令牌已过期'],
      [{ ...saved('rejected', { daysLeft: 29, hoursLeft: 701, state: 'valid' }), routed: false }, 'The platform refused its token', '平台令牌被拒绝'],
    ] as const) {
      platform = state
      await shown()
      expect(words()).toBe(en)
      await act(async () => { setLanguage('zh') })
      expect(words()).toBe(zh)
      cleanup()
      ipc.calls.length = 0
      setLanguage('en')
    }
  })

  it('carries the layered look itself (the shell is outside Settings\' layers), as a flat row of its own: a hairline, no shadow, no pill', async () => {
    platform = saved('expired', EXPIRED)
    await shown()
    expect(strip().className.split(' ')).toEqual(expect.arrayContaining(['pg-layered', 'bg-[var(--pg-main)]', 'border-b', 'grid', 'grid-rows-[1fr]', 'shrink-0']))
    expect(strip().outerHTML).not.toMatch(/shadow-|ring-1|pg-ly-nav/)
    // The warning's meaning is its icon's colour: stopped is the error colour.
    expect(screen.getByTestId('platform-strip-say').querySelector('svg')!.getAttribute('class')).toContain('text-[var(--pg-err)]')
  })
})

describe('the token strip: following Rust', () => {
  it('opens, changes and folds as Rust says the state changed, without a reload, reading only what Rust keeps', async () => {
    platform = saved('valid', { daysLeft: 29, hoursLeft: 701, state: 'valid' })
    await shown()
    expect(open()).toBe(false)
    platform = saved('expiring')
    await tell()
    await waitFor(() => expect(open()).toBe(true))
    expect(words()).toBe('The platform token expires in 6 days')
    platform = saved('expired', EXPIRED)
    await tell()
    await waitFor(() => expect(words()).toBe('The platform token has expired: some functions have stopped'))
    // A new token: it folds away, its last words kept while it does.
    platform = saved('valid', { daysLeft: 90, hoursLeft: 2160, state: 'valid' })
    await tell()
    await waitFor(() => expect(open()).toBe(false))
    expect(words()).toBe('The platform token has expired: some functions have stopped')
    expect(reads()).toEqual([{ refresh: false }, { refresh: false }, { refresh: false }, { refresh: false }])
    expect(ipc.calls.map(([cmd]) => cmd).filter((cmd) => !cmd.startsWith('db_'))).toEqual(['platform_state', 'platform_state', 'platform_state', 'platform_state'])
  })

  it('× puts it away until the state changes: told the same state again it stays away, a new one brings it back', async () => {
    platform = saved('expiring')
    await shown()
    fireEvent.click(screen.getByTestId('platform-strip-close'))
    expect(open()).toBe(false)
    expect(strip().firstElementChild!.hasAttribute('inert')).toBe(true)
    await tell()
    expect(open()).toBe(false)
    platform = saved('expired', EXPIRED)
    await tell()
    await waitFor(() => expect(open()).toBe(true))
    expect(words()).toBe('The platform token has expired: some functions have stopped')
  })

  it('told a new count while it runs out, it says the new one', async () => {
    platform = saved('expiring')
    await shown()
    expect(words()).toBe('The platform token expires in 6 days')
    platform = saved('expiring', { daysLeft: 4, hoursLeft: 100 })
    await tell()
    await waitFor(() => expect(words()).toBe('The platform token expires in 4 days'))
    platform = saved('expiring', { daysLeft: 1, hoursLeft: 3 })
    await tell()
    await waitFor(() => expect(words()).toBe('The platform token expires in 3 hours'))
  })

  it('× is for that one state: after another (a new token, one not read yet), the same state again brings it back', async () => {
    for (const between of [saved('valid', { daysLeft: 90, hoursLeft: 2160, state: 'valid' }), saved('unread')]) {
      platform = saved('expiring')
      await shown()
      fireEvent.click(screen.getByTestId('platform-strip-close'))
      expect(open()).toBe(false)
      platform = between
      await tell()
      await waitFor(() => expect(reads()).toHaveLength(2))
      await act(async () => { await Promise.resolve() })
      platform = saved('expiring', { daysLeft: 4, hoursLeft: 100 })
      await tell()
      await waitFor(() => expect(open()).toBe(true))
      expect(words()).toBe('The platform token expires in 4 days')
      cleanup()
      ipc.calls.length = 0
    }
  })

  it('steps aside while the 平台 form is open, and comes back when it closes', async () => {
    platform = saved('expired', EXPIRED)
    const held = { set: true, username: null, kind: 'token' as const, secret: TOKEN }
    render(<><PlatformStrip /><PlatformCard state={platform} held={held} onRetry={vi.fn()} onSaved={vi.fn(async () => 'Saved')} onChanged={vi.fn()} /></>)
    await waitFor(() => expect(open()).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: 'Replace token' }))
    expect(screen.getByTestId('creds-platform-form')).toBeTruthy()
    expect(open()).toBe(false)
    fireEvent.click(within(screen.getByTestId('creds-platform-form')).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(open()).toBe(true))
  })
})

describe('the token strip: 换令牌 from any page (MOCK-LESSONS 1)', () => {
  /** The real frame with the strip, Settings for `settings` and a plain page for any other module; App switches. */
  function Shell(props: { first: MainModule }) {
    const [active, setActive] = useState<MainModule>(props.first)
    return (
      <PenguinWorkbench active={active} onSelect={setActive} onOpenSettings={vi.fn()} onOpenShortcuts={vi.fn()}>
        {active === 'settings' ? <SettingsPage /> : <p data-testid="other-module">{active}</p>}
      </PenguinWorkbench>
    )
  }
  beforeEach(() => {
    useAppStore.setState({ theme: 'penguin' })
    platform = saved('expired', EXPIRED)
    ipc.handlers.set('sites_list', () => [])
    ipc.handlers.set('ops_credential_status', ({ system }) => (system === 'platform' ? { set: true, username: null, kind: 'token', secret: TOKEN } : { set: false, username: null, kind: null, secret: null }))
  })
  /** The new token's field, focused, in the 平台 card's form. */
  const renewing = async (): Promise<void> => {
    const form = await screen.findByTestId('creds-platform-form', undefined, { timeout: 3000 })
    const fresh = within(form).getByLabelText('New token') as HTMLInputElement
    await waitFor(() => expect(document.activeElement).toBe(fresh))
    expect(fresh.value).toBe('')
    expect(within(form).getByLabelText('Address')).toHaveProperty('value', ADDRESS)
  }

  it('from another module: Settings opens on 连接与凭据 with the 平台 form open in the new token\'s field', async () => {
    window.history.replaceState(null, '', '/#broker')
    render(<Shell first="broker" />)
    await waitFor(() => expect(open()).toBe(true))
    expect(screen.getByTestId('module-content').firstElementChild).toBe(strip())
    fireEvent.click(screen.getByTestId('platform-strip-renew'))
    await waitFor(() => expect(screen.getByTestId('settings-page')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('settings-nav-connections').getAttribute('aria-current')).toBe('page'))
    await renewing()
    // The form is open: the strip has stepped aside.
    expect(open()).toBe(false)
  })

  it('from another Settings page (where the mock\'s button did nothing): it moves to 连接与凭据 and opens the form', async () => {
    window.history.replaceState(null, '', '/#settings/shortcuts')
    render(<Shell first="settings" />)
    await waitFor(() => expect(open()).toBe(true))
    expect(screen.getByTestId('settings-nav-shortcuts').getAttribute('aria-current')).toBe('page')
    fireEvent.click(screen.getByTestId('platform-strip-renew'))
    await waitFor(() => expect(screen.getByTestId('settings-nav-connections').getAttribute('aria-current')).toBe('page'))
    await renewing()
  })
})
