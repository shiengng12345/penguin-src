import { setLarkLoginForTests } from '../login/loginApi'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const unread = vi.hoisted(() => ({ count: 0, markSeen: vi.fn() }))
vi.mock('@/hooks/useErrorLogUnread', () => ({ useErrorLogUnread: () => ({ unread: unread.count, markSeen: unread.markSeen }) }))
// Rust's keep-awake switch, faked: a switch that changes something tells the page (runtime://transition), as
// runtime::commands::switch does; `fail` is the error code it answers with instead.
type Transition = { payload: { enabled: boolean; restored?: boolean } }
const runtime = vi.hoisted(() => ({ preventSleep: false, fail: null as string | null, switches: [] as boolean[], transition: null as ((event: Transition) => void) | null }))
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
  invoke: async (cmd: string, args: { enabled?: boolean } = {}) => {
    if (cmd === 'runtime_get_status') return { prevent_sleep: runtime.preventSleep, platform_supported: true }
    if (cmd === 'runtime_set_prevent_sleep') {
      runtime.switches.push(Boolean(args.enabled))
      if (runtime.fail) throw runtime.fail
      const was = runtime.preventSleep
      runtime.preventSleep = Boolean(args.enabled)
      if (was !== runtime.preventSleep) runtime.transition?.({ payload: { enabled: runtime.preventSleep } })
      return runtime.preventSleep
    }
    if (cmd === 'db_list_app_values') return {}
    if (cmd.startsWith('db_list_')) return []
    if (cmd.startsWith('db_count_')) return 0
    return null
  },
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: async (name: string, callback: (event: Transition) => void) => { if (name === 'runtime://transition') runtime.transition = callback; return () => undefined } }))
vi.mock('@/components/error-log/ErrorLogDialog', () => ({ ErrorLogDialog: () => <div data-testid="error-log-dialog">log</div> }))

import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { useAppStore } from '@/lib/store'
import { addNavigationGuard, dismissNotice } from '../components/page'
import { setLanguage } from '../lib/i18n'
import { LegacyModule } from './LegacyModule'
import { PenguinWorkbench, type PenguinWorkbenchProps } from './PenguinWorkbench'
import { PREVENT_SLEEP_SHORTCUT_KEY, setRecordingShortcut } from './preventSleep'

function shell(overrides: Partial<PenguinWorkbenchProps> = {}) {
  const props: PenguinWorkbenchProps = {
    active: 'client',
    onSelect: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenShortcuts: vi.fn(),
    children: <LegacyModule module="client"><p data-testid="client-inside">client</p></LegacyModule>,
    ...overrides,
  }
  const view = render(<PenguinWorkbench {...props} />)
  return { props, view, rerender: (next: Partial<PenguinWorkbenchProps>) => view.rerender(<PenguinWorkbench {...props} {...next} />) }
}

const frame = (): HTMLElement => screen.getByTestId('workbench')
const railLabels = (): string[] => Array.from(screen.getByTestId('app-sidebar').querySelectorAll('nav a')).map((link) => link.getAttribute('aria-label') ?? '')
const goTo = async (hash: string): Promise<void> => {
  await act(async () => {
    window.location.hash = hash
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await Promise.resolve()
  })
}

beforeEach(() => {
  useAppStore.setState({ theme: 'dark' })
  window.history.replaceState(null, '', '/#penguin')
  unread.count = 0
  runtime.preventSleep = false
  runtime.fail = null
  runtime.switches = []
  dismissNotice()
  deletePersistedValue(PREVENT_SLEEP_SHORTCUT_KEY)
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
})
afterEach(() => {
  setLanguage('en')
})

describe('the frame', () => {
  it('is the workbench container, holding the module inside its legacy wrapper', () => {
    shell()
    expect(frame().classList.contains('pg-workbench')).toBe(true)
    const legacy = screen.getByTestId('legacy-module')
    expect(legacy.classList.contains('penguin-legacy')).toBe(true)
    expect(legacy.contains(screen.getByTestId('client-inside'))).toBe(true)
    expect(screen.getByTestId('module-content').contains(legacy)).toBe(true)
  })

  it('carries Penguin\'s theme itself, as the legacy wrapper does; dark sets the dark color-scheme, every other light', () => {
    const { rerender } = shell()
    expect(frame().getAttribute('data-theme')).toBe('dark')
    expect(frame().style.colorScheme).toBe('dark')
    for (const theme of ['light', 'penguin'] as const) {
      act(() => { useAppStore.setState({ theme }) })
      rerender({})
      expect(frame().getAttribute('data-theme'), theme).toBe(theme)
      expect(frame().style.colorScheme, theme).toBe('light')
      expect(screen.getByTestId('legacy-module').getAttribute('data-theme'), theme).toBe(theme)
    }
  })

  it('has no accent picker of its own: the theme is the colour', () => {
    shell()
    expect(frame().getAttribute('data-accent')).toBeNull()
    expect(frame().getAttribute('style')).not.toContain('--pg-accent')
  })
})

describe('the rail', () => {
  it('lists Client, Broker, REST and Ops for everyone, and Settings alone at its foot', () => {
    shell()
    expect(railLabels()).toEqual(['Client', 'Broker', 'REST', 'Ops', 'Bots', 'Settings'])
    const footer = screen.getByTestId('rail-footer')
    expect(footer.querySelector('a')?.getAttribute('href')).toBe('#settings')
    expect(screen.queryByRole('link', { name: /Docs|Wiki|Extras/ })).toBeNull()
  })

  it('shows the penguin tiles in every theme, the Broker included', () => {
    const { rerender } = shell({ active: 'rest' })
    const tile = (name: string): HTMLImageElement | null => screen.getByRole('link', { name }).querySelector('img')
    expect(tile('Client')?.getAttribute('src')).toBe('/nav/client.png')
    expect(tile('REST')?.className).toContain('ring-primary')
    expect(tile('Ops')?.className).not.toContain('ring-primary')
    expect(tile('Settings')?.getAttribute('src')).toBe('/nav/settings.png')
    expect(tile('Broker')?.getAttribute('src')).toBe('/nav/broker.png')
    act(() => { useAppStore.setState({ theme: 'dark' }) })
    rerender({})
    expect(tile('Client')?.getAttribute('src')).toBe('/nav/client.png')
  })

  it('marks the module shown, Settings included', () => {
    const { rerender } = shell({ active: 'broker' })
    expect(screen.getByRole('link', { name: 'Broker' }).getAttribute('aria-current')).toBe('page')
    rerender({ active: 'settings' })
    expect(screen.getByRole('link', { name: 'Settings' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('link', { name: 'Broker' }).getAttribute('aria-current')).toBeNull()
  })

  it('a module link asks to switch, and the address stays on the shown module until App switches', async () => {
    const { props, rerender } = shell()
    expect(screen.getByRole('link', { name: 'Broker' }).getAttribute('href')).toBe('#broker')
    await goTo('#broker')
    await waitFor(() => expect(props.onSelect).toHaveBeenCalledWith('broker'))
    expect(window.location.hash).toBe('#penguin')
    rerender({ active: 'broker' })
    expect(window.location.hash).toBe('#broker')
  })

  it('a link into Settings keeps its own path once the switch happens', async () => {
    const { props, rerender } = shell()
    await goTo('#settings/mcp')
    await waitFor(() => expect(props.onSelect).toHaveBeenCalledWith('settings'))
    expect(window.location.hash).toBe('#penguin')
    const heard: string[] = []
    const listen = (): void => { heard.push(window.location.hash) }
    window.addEventListener('hashchange', listen)
    try {
      rerender({ active: 'settings' })
    } finally {
      window.removeEventListener('hashchange', listen)
    }
    expect(window.location.hash).toBe('#settings/mcp')
    // The page that mounted with the old address hears the link's path (it routes on hashchange).
    expect(heard).toEqual(['#settings/mcp'])
  })

  it('unsaved work refused: no switch, the address back on the module shown', async () => {
    const { props } = shell()
    const remove = addNavigationGuard(() => false)
    await goTo('#rest')
    await act(async () => { await Promise.resolve() })
    expect(props.onSelect).not.toHaveBeenCalled()
    expect(window.location.hash).toBe('#penguin')
    remove()
  })

  it('a removed module\'s address (Docs, Wiki, Extras) switches nothing', async () => {
    const { props } = shell()
    for (const hash of ['#docs', '#wiki', '#extras']) {
      await goTo(hash)
      await act(async () => { await Promise.resolve() })
    }
    expect(props.onSelect).not.toHaveBeenCalled()
  })

  it('a sub-route inside the shown module is the module\'s own', async () => {
    const { props } = shell({ active: 'broker' })
    await goTo('#broker/c1/topics')
    expect(props.onSelect).not.toHaveBeenCalled()
    expect(window.location.hash).toBe('#broker/c1/topics')
  })
})

describe('the avatar menu', () => {
  const open = (): void => { fireEvent.click(screen.getByTestId('profile-entry')) }

  it('holds settings, shortcuts, the error log, prevent sleep and reload, with no account, role or organization', () => {
    const { props } = shell()
    open()
    const menu = screen.getByTestId('account-menu')
    for (const id of ['menu-settings', 'menu-shortcuts', 'menu-error-log', 'menu-runtime', 'menu-reload', 'language-row', 'theme-row']) expect(menu.querySelector(`[data-testid="${id}"]`), id).not.toBeNull()
    expect(menu.textContent).not.toMatch(/sign out|organization|admin|member|profile/i)
    fireEvent.click(screen.getByTestId('menu-settings'))
    expect(props.onOpenSettings).toHaveBeenCalledTimes(1)
    open()
    fireEvent.click(screen.getByTestId('menu-shortcuts'))
    expect(props.onOpenShortcuts).toHaveBeenCalledTimes(1)
  })

  it('shows unread errors on the avatar and in the menu; opening the log marks them seen', async () => {
    unread.count = 3
    shell()
    expect(screen.getByTestId('profile-attention')).toBeTruthy()
    open()
    expect(screen.getByTestId('menu-error-count').textContent).toBe('3')
    expect(screen.getByTestId('menu-error-count').getAttribute('aria-label')).toBe('3 new errors since you last looked')
    fireEvent.click(screen.getByTestId('menu-error-log'))
    expect(unread.markSeen).toHaveBeenCalledTimes(1)
    expect(await screen.findByTestId('error-log-dialog')).toBeTruthy()
    expect(screen.getByTestId('legacy-layer').contains(screen.getByTestId('error-log-dialog'))).toBe(true)
  })

  const state = (): string | null => screen.getByTestId('menu-prevent-sleep-state').textContent
  const toasts = (): string[] => screen.queryAllByTestId('notification').map((notice) => notice.textContent ?? '')
  // ⌃⌥⌘S as macOS sends it: ⌥ turns the S into ß, the physical key stays KeyS.
  const sleepKeys = { key: 'ß', code: 'KeyS', ctrlKey: true, altKey: true, metaKey: true }

  it('keeps prevent sleep in sight: on the avatar while it is on, and on its menu row as On / Off with its shortcut', async () => {
    shell()
    open()
    await waitFor(() => expect(state()).toBe('Off'))
    expect(screen.queryByTestId('profile-prevent-sleep')).toBeNull()
    expect(screen.getByTestId('menu-runtime').getAttribute('aria-checked')).toBe('false')
    expect(screen.getByTestId('menu-runtime').textContent).toContain('⌃⌥⌘S')
    cleanup()
    runtime.preventSleep = true
    shell()
    await waitFor(() => expect(screen.getByTestId('profile-prevent-sleep')).toBeTruthy())
    open()
    expect(state()).toBe('On')
    expect(screen.getByTestId('menu-runtime').getAttribute('aria-checked')).toBe('true')
  })

  it('the menu row switches prevent sleep at once, says so top-right, and the menu stays open; no panel any more', async () => {
    shell()
    open()
    await waitFor(() => expect(state()).toBe('Off'))
    fireEvent.click(screen.getByTestId('menu-runtime'))
    await waitFor(() => expect(state()).toBe('On'))
    expect(runtime.switches).toEqual([true])
    expect(toasts()).toEqual(['Computer stays awake'])
    expect(screen.getByTestId('account-menu')).toBeTruthy()
    expect(screen.queryByTestId('runtime-panel')).toBeNull()
    fireEvent.click(screen.getByTestId('menu-runtime'))
    await waitFor(() => expect(state()).toBe('Off'))
    expect(runtime.switches).toEqual([true, false])
    expect(toasts()).toContain('Computer can sleep again')
  })

  it('⌃⌥⌘S switches it from anywhere in Penguin, also while typing, and never reaches ⌘S (REST save)', async () => {
    shell({ children: <LegacyModule module="client"><input data-testid="typing" /></LegacyModule> })
    await waitFor(() => expect(screen.getByTestId('profile-avatar')).toBeTruthy())
    const app = vi.fn()
    document.addEventListener('keydown', app)
    try {
      fireEvent.keyDown(screen.getByTestId('typing'), sleepKeys)
      await waitFor(() => expect(screen.getByTestId('profile-prevent-sleep')).toBeTruthy())
      expect(runtime.switches).toEqual([true])
      expect(toasts()).toEqual(['Computer stays awake'])
      expect(app).not.toHaveBeenCalled()
      // ⌘S alone, ⌃⌘S, and ⌃⌥⌘⇧S are other keys.
      for (const other of [{ key: 's', code: 'KeyS', metaKey: true }, { key: 's', code: 'KeyS', metaKey: true, ctrlKey: true }, { ...sleepKeys, shiftKey: true }]) fireEvent.keyDown(window, other)
      expect(runtime.switches).toEqual([true])
      // Held down: one switch, not one per repeat.
      fireEvent.keyDown(window, { ...sleepKeys, repeat: true })
      expect(runtime.switches).toEqual([true])
      fireEvent.keyDown(window, sleepKeys)
      await waitFor(() => expect(screen.queryByTestId('profile-prevent-sleep')).toBeNull())
      expect(runtime.switches).toEqual([true, false])
    } finally {
      document.removeEventListener('keydown', app)
    }
  })

  it('follows the shortcut Settings keeps: a changed one works and the old one does not; cleared, none does; recording one switches nothing', async () => {
    shell()
    await waitFor(() => expect(screen.getByTestId('profile-avatar')).toBeTruthy())
    setPersistedValue(PREVENT_SLEEP_SHORTCUT_KEY, 'ctrl+meta+K')
    fireEvent.keyDown(window, sleepKeys)
    expect(runtime.switches).toEqual([])
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true, metaKey: true })
    expect(runtime.switches).toEqual([true])
    open()
    expect(screen.getByTestId('menu-runtime').textContent).toContain('⌃⌘K')
    setPersistedValue(PREVENT_SLEEP_SHORTCUT_KEY, '')
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true, metaKey: true })
    fireEvent.keyDown(window, sleepKeys)
    deletePersistedValue(PREVENT_SLEEP_SHORTCUT_KEY)
    setRecordingShortcut(true)
    fireEvent.keyDown(window, sleepKeys)
    setRecordingShortcut(false)
    expect(runtime.switches).toEqual([true])
  })

  it('a switch the Mac refuses says why, in English and in Chinese', async () => {
    runtime.fail = 'PREVENT_SLEEP_FAILED'
    shell()
    open()
    fireEvent.click(screen.getByTestId('menu-runtime'))
    await waitFor(() => expect(toasts()).toEqual(['Could not keep the computer awake. Penguin keeps running normally.']))
    setLanguage('zh')
    runtime.fail = 'PREVENT_SLEEP_UNSUPPORTED'
    fireEvent.click(screen.getByTestId('menu-runtime'))
    await waitFor(() => expect(toasts()).toContain('这台电脑的系统不支持防止休眠。'))
    expect(state()).toBe('已关闭')
  })

  it('a switch the AI makes shows on the open page (toast, menu, avatar); one a launch brings back shows without a toast', async () => {
    setLanguage('zh')
    shell()
    open()
    await waitFor(() => expect(state()).toBe('已关闭'))
    // Rust switched it for the AI (prevent_sleep_set) and told the page.
    runtime.preventSleep = true
    act(() => runtime.transition?.({ payload: { enabled: true } }))
    await waitFor(() => expect(state()).toBe('已开启'))
    expect(toasts()).toEqual(['已防止休眠'])
    expect(screen.getByTestId('profile-prevent-sleep')).toBeTruthy()
    runtime.preventSleep = false
    act(() => runtime.transition?.({ payload: { enabled: false } }))
    await waitFor(() => expect(state()).toBe('已关闭'))
    expect(toasts()).toContain('已恢复休眠')
    dismissNotice()
    runtime.preventSleep = true
    act(() => runtime.transition?.({ payload: { enabled: true, restored: true } }))
    await waitFor(() => expect(state()).toBe('已开启'))
    expect(toasts()).toEqual([])
  })

  it('switches the language for the workbench only: the rail\'s words and the container\'s lang', () => {
    document.documentElement.lang = 'en'
    shell({ overlays: <p>dialog</p> })
    const before = document.documentElement.lang
    open()
    fireEvent.click(screen.getByTestId('language-row'))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /中文/ }))
    // One language at a time; product names stay as they are.
    expect(railLabels()).toEqual(['Client', 'Broker', 'REST', 'Ops', '机器人', '设置'])
    expect(frame().getAttribute('lang')).toBe('zh-CN')
    expect(document.documentElement.lang).toBe(before)
    // A legacy module and Penguin's own dialogs keep the document's lang (CJK fallback and punctuation unchanged).
    expect(screen.getByTestId('legacy-module').getAttribute('lang')).toBe('en')
    expect(screen.getByTestId('legacy-layer').getAttribute('lang')).toBe('en')
  })

  it('sets Penguin\'s theme, and the workbench follows it', () => {
    shell()
    open()
    fireEvent.click(screen.getByTestId('theme-row'))
    expect(screen.getAllByRole('menuitemradio').map((item) => item.textContent)).toEqual(['Dark', 'Light', 'Penguin'])
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Penguin' }))
    expect(useAppStore.getState().theme).toBe('penguin')
    expect(frame().getAttribute('data-theme')).toBe('penguin')
    expect(screen.queryByTestId('theme-choices')?.querySelector('[data-theme-colour]')).toBeNull()
  })
})

describe('the avatar menu signed in with Lark (11-29 owner: 「优化这个」)', () => {
  afterEach(() => setLarkLoginForTests(null))
  const me = (name: string, enName: string | null): void => setLarkLoginForTests({
    phase: 'signed_in', tenantTail: null, validUntil: null, nextCheckAt: null, reason: null, transientCode: null, flow: null, requestedScopes: [], addedByLark: '',
    identity: { name, enName, avatar: null, scope: '', missingScopes: [], statusMessage: null, signedInAt: Date.now(), verifiedAt: Date.now() - 4 * 3_600_000,
      profile: { department: { state: 'value', value: 'Platform' }, jobTitle: { state: 'value', value: 'Software Engineer' } } as never },
  } as never)

  it('shows the name once when the English name is the same, and both when they differ', () => {
    me('Shi Eng', 'Shi Eng')
    shell()
    fireEvent.click(screen.getByTestId('profile-entry'))
    expect(screen.getByTestId('account-menu-name').textContent).toBe('Shi Eng')
    act(() => me('师恩', 'Shi Eng'))
    expect(screen.getByTestId('account-menu-name').textContent).toBe('师恩Shi Eng')
  })

  it('keeps the status on one line and the version beside it, not inside the wrapped text', () => {
    me('Shi Eng', null)
    shell()
    fireEvent.click(screen.getByTestId('profile-entry'))
    const status = screen.getByTestId('account-menu-status')
    expect(status.className).toMatch(/whitespace-nowrap/)
    expect(status.querySelector('[data-testid="account-menu-version"]')).toBeNull()
    expect(screen.getByTestId('account-menu-version').textContent).toMatch(/^v\S+/)
  })
})
