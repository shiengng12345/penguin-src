// 外观与更新, 请求与历史 and 键盘快捷键 as the owner sees them: a theme is picked from its picture, no header is
// shipped with the product (and one that is removed stays removed), and a shortcut finds its own row when pressed.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Args = Record<string, unknown>
const ipc = vi.hoisted(() => ({ calls: [] as Array<[string, Args]> }))
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
  invoke: vi.fn(async (cmd: string, args: Args = {}) => {
    ipc.calls.push([cmd, args])
    if (cmd === 'db_list_app_values') return {}
    if (cmd === 'terms_status') return { required: false, termsVersion: '2026-12', record: { termsVersion: '2026-12', acceptedAt: Date.UTC(2026, 11, 1, 9, 30), name: 'Zhang San', appVersion: '1.16.0' } }
    if (cmd === 'mcp_status') return { claude_code_configured: true, codex_configured: false, installed_clients: [] }
    if (cmd.startsWith('db_list_')) return []
    if (cmd.startsWith('db_count_')) return 0
    if (cmd.startsWith('db_')) return null
    throw new Error(`no stand-in for ${cmd}`)
  }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn(async () => '9.9.9') }))
// The update card reads the window's update controller (src/workbench/update): stood in for here.
const update = vi.hoisted(() => ({ snap: {} as Record<string, unknown>, checkNow: vi.fn(async () => undefined) }))
vi.mock('../update/updateApi', () => ({ useAppUpdate: () => ({ ...update.snap, checkNow: update.checkNow }) }))

import { deletePersistedValue, getPersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { DEFAULT_HEADERS_KEY, loadDefaultHeaders } from '@/lib/store-persistence-helpers'
import { useAppStore } from '@/lib/store'
import { expectPinnedIn, pinLook } from '@/test/pinned'
import { getLanguage, setLanguage } from '../lib/i18n'
import { AiSection, AppearanceSection, IntroAndTermsRows, RequestsSection, ShortcutsSection, pressedKeys } from './sections/GeneralSections'
import { PREVENT_SLEEP_SHORTCUT_KEY } from '../shell/preventSleep'

beforeEach(() => {
  ipc.calls.length = 0
  setLanguage('en', { remember: false })
  useAppStore.setState({ theme: 'penguin', layout: 'tako', userName: '', defaultHeaders: { 'grpc-web': [], grpc: [], sdk: [], rest: [] }, maxHistorySize: 500, historyTotal: 0 } as never)
})

describe('Settings › 外观与更新', () => {
  it('a theme is picked from its picture, each drawn in that theme\'s own colours, and applies at once', () => {
    render(<AppearanceSection />)
    const group = screen.getByRole('radiogroup', { name: 'Appearance' })
    const cards = within(group).getAllByRole('radio')
    expect(cards.map((card) => [card.textContent, card.getAttribute('aria-checked')])).toEqual([['Dark', 'false'], ['Light', 'false'], ['Penguin', 'true']])
    // Three pictures that differ: the canvas of each is its theme's, not the one the page is shown in.
    const canvas = (id: string): string => (screen.getByTestId(`theme-${id}`).firstElementChild as HTMLElement).style.background
    expect(new Set(['dark', 'light', 'penguin'].map(canvas)).size).toBe(3)
    fireEvent.click(screen.getByTestId('theme-dark'))
    expect(useAppStore.getState().theme).toBe('dark')
    expect(screen.getByTestId('theme-dark').getAttribute('aria-checked')).toBe('true')
    // Only the three: the themes that were taken away are not offered.
    expect(cards).toHaveLength(3)
  })

  it('the layout is picked from its picture (2 · Tako by default), saved, and applies at once', () => {
    render(<AppearanceSection />)
    const group = screen.getByRole('radiogroup', { name: 'Layout' })
    const cards = within(group).getAllByRole('radio')
    expect(cards.map((card) => [card.textContent, card.getAttribute('aria-checked')])).toEqual([['2 · Tako', 'true'], ['3 · Avren', 'false']])
    // The theme group is its own: the layout cards are not in it.
    expect(within(screen.getByRole('radiogroup', { name: 'Appearance' })).queryByTestId('layout-tako')).toBeNull()
    fireEvent.click(screen.getByTestId('layout-avren'))
    expect(useAppStore.getState().layout).toBe('avren')
    expect(screen.getByTestId('layout-avren').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('layout-tako').getAttribute('aria-checked')).toBe('false')
    expect(getPersistedValue('penguin-layout')).toBe('avren')
  })

  it('every sheet head\'s icon tile is grey: colour only says a state (REVIEW-1 #4)', () => {
    const page = render(<AppearanceSection />).container
    const marks = page.querySelectorAll('header > span[aria-hidden="true"]')
    expect(marks.length).toBeGreaterThan(2)
    for (const mark of marks) expect(mark.className).not.toMatch(/accent-soft|violet-soft|info-soft|warn-soft|ok-soft/)
  })

  it('language is one switch; the name is saved only when it changed and is not empty', () => {
    render(<AppearanceSection />)
    fireEvent.click(within(screen.getByTestId('settings-language')).getByRole('radio', { name: '中文' }))
    expect(getLanguage()).toBe('zh')
    act(() => setLanguage('en', { remember: false }))
    const card = within(screen.getByTestId('settings-name'))
    const field = card.getByRole('textbox') as HTMLInputElement
    // Nothing is filled in or hinted: the name is the owner's.
    expect([field.value, field.placeholder]).toEqual(['', ''])
    expect((card.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(field, { target: { value: '  Owner  ' } })
    fireEvent.click(card.getByRole('button', { name: 'Save' }))
    expect(useAppStore.getState().userName).toBe('Owner')
  })

  it('the update card: version, the last check in a few words and 立即检查; no switch, nothing to dismiss', () => {
    const base = { enabled: true, current: '9.9.9', required: null, notes: null, screen: { kind: 'open' }, mountApp: true, checking: false, lastCheckAt: null, lastCheckOk: null }
    update.snap = { ...base, lastCheckOk: false, lastCheckAt: 1 }
    const view = render(<AppearanceSection />)
    expect(screen.getByTestId('settings-update-state').textContent).toBe('Last check: failed, will retry soon')
    expect(screen.getByTestId('settings-updates').textContent).toContain('GitHub cannot be reached')
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }))
    expect(update.checkNow).toHaveBeenCalled()
    expect(screen.queryByRole('switch', { name: /update/i })).toBeNull()
    update.snap = { ...base, lastCheckOk: true, lastCheckAt: Date.UTC(2026, 10, 30, 6, 2) }
    view.rerender(<AppearanceSection />)
    expect(screen.getByTestId('settings-update-state').textContent).toMatch(/^Last check: .*, up to date$/)
    update.snap = { ...base, checking: true }
    view.rerender(<AppearanceSection />)
    expect(screen.getByTestId('settings-update-state').textContent).toBe('Checking…')
    expect((screen.getByRole('button', { name: 'Check now' }) as HTMLButtonElement).disabled).toBe(true)
    // Dev and test builds: no check at all, said so.
    update.snap = { ...base, enabled: false }
    view.rerender(<AppearanceSection />)
    expect(screen.queryByTestId('settings-update-state')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull()
    expect(screen.getByTestId('settings-updates').textContent).toContain('do not check for updates')
  })
})

describe('Settings › 请求与历史', () => {
  it('Penguin ships no header of its own: every protocol starts empty, and a removed header is not added back', () => {
    // A new install: nothing stored.
    setPersistedValue(DEFAULT_HEADERS_KEY, '')
    expect(loadDefaultHeaders()).toEqual({ 'grpc-web': [], grpc: [], sdk: [], rest: [] })
    // The owner's own list is kept exactly: no company header is appended to it on the next start.
    setPersistedValue(DEFAULT_HEADERS_KEY, JSON.stringify({ grpc: [{ key: 'x-mine', value: '1', enabled: true }] }))
    expect(loadDefaultHeaders()).toEqual({ 'grpc-web': [], grpc: [{ key: 'x-mine', value: '1', enabled: true }], sdk: [], rest: [] })
    setPersistedValue(DEFAULT_HEADERS_KEY, 'not json')
    expect(loadDefaultHeaders().grpc).toEqual([])
  })

  it('headers are kept per protocol: added, switched off and removed in place; the tab says how many each has', () => {
    render(<RequestsSection />)
    const card = within(screen.getByTestId('settings-headers'))
    expect(card.getByTestId('settings-headers-none').textContent).toBe('This protocol has no default header yet.')
    fireEvent.click(card.getByRole('button', { name: 'Add header' }))
    const name = card.getByLabelText('Header 1 name') as HTMLInputElement
    expect([name.value, name.placeholder, (card.getByLabelText('Header 1 value') as HTMLInputElement).placeholder]).toEqual(['', '', ''])
    fireEvent.change(name, { target: { value: 'x-tenant' } })
    fireEvent.change(card.getByLabelText('Header 1 value'), { target: { value: 'cp' } })
    expect(useAppStore.getState().defaultHeaders['grpc-web']).toEqual([{ key: 'x-tenant', value: 'cp', enabled: true }])
    fireEvent.click(card.getByRole('switch', { name: 'Use header 1' }))
    expect(useAppStore.getState().defaultHeaders['grpc-web']![0]!.enabled).toBe(false)
    const tabs = within(screen.getByTestId('settings-headers-protocol'))
    expect(tabs.getAllByRole('radio').map((tab) => tab.textContent)).toEqual(['gRPC-Web1', 'gRPC', 'JS-SDK'])
    // Another protocol has its own list.
    fireEvent.click(tabs.getByRole('radio', { name: 'gRPC' }))
    expect(card.getByTestId('settings-headers-none')).toBeTruthy()
    fireEvent.click(tabs.getByRole('radio', { name: /gRPC-Web/ }))
    fireEvent.click(card.getByRole('button', { name: 'Remove header 1' }))
    expect(useAppStore.getState().defaultHeaders['grpc-web']).toEqual([])
  })

  it('history says how many records are kept of how many may be, and the limit is one of a few sizes', () => {
    useAppStore.setState({ historyTotal: 120 } as never)
    render(<RequestsSection />)
    expect(screen.getByTestId('settings-history-client-kept').textContent).toBe('120 now, 500 at most')
    fireEvent.click(within(screen.getByTestId('settings-history-client')).getByRole('radio', { name: '200' }))
    expect(useAppStore.getState().maxHistorySize).toBe(200)
    expect(screen.getByTestId('settings-history-client-kept').textContent).toBe('120 now, 200 at most')
  })
})

describe('Settings › 键盘快捷键', () => {
  it('writes the keys just pressed the way the list writes them', () => {
    const press = (key: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods })
    expect(pressedKeys(press('Enter', { metaKey: true }), true)).toBe('⌘ + Enter')
    expect(pressedKeys(press('i', { metaKey: true, shiftKey: true }), true)).toBe('⌘ + Shift + I')
    expect(pressedKeys(press('n', { altKey: true }), true)).toBe('⌥ + N')
    expect(pressedKeys(press('Enter', { ctrlKey: true }), false)).toBe('Ctrl + Enter')
    expect(pressedKeys(press('Escape'), false)).toBe('Esc')
    // A modifier alone, or a plain letter, is not a shortcut.
    expect(pressedKeys(press('Meta', { metaKey: true }), true)).toBeNull()
    expect(pressedKeys(press('a'), true)).toBeNull()
    // ⌃ counts on macOS, and the physical key is read: ⌥S is ß there.
    expect(pressedKeys({ ...press('ß', { ctrlKey: true, altKey: true, metaKey: true }), code: 'KeyS' }, true)).toBe('⌃ + ⌥ + ⌘ + S')
    expect(pressedKeys({ ...press('ß', { ctrlKey: true, altKey: true }), code: 'KeyS' }, false)).toBe('Ctrl + Alt + S')
  })

  it('pressing a shortcut marks its row; keys that do nothing say so; typing in the search is not a press', () => {
    render(<ShortcutsSection />)
    const pressed = screen.getByTestId('shortcut-pressed')
    expect(pressed.textContent).toBe('Press any shortcut to try it')
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })
    expect(pressed.textContent).toBe('CtrlEnterMarked below')
    const hit = screen.getAllByTestId('shortcut-row').filter((row) => row.dataset.hit === 'true')
    expect(hit.map((row) => row.textContent)).toEqual(['Send requestCtrlEnter'])
    fireEvent.keyDown(window, { key: 'q', ctrlKey: true })
    expect(pressed.textContent).toBe('CtrlQThese keys do nothing here')
    expect(screen.getAllByTestId('shortcut-row').some((row) => row.dataset.hit === 'true')).toBe(false)
    const search = screen.getByTestId('shortcut-search') as HTMLInputElement
    expect(search.placeholder).toBe('')
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(pressed.textContent).toBe('CtrlQThese keys do nothing here')
  })

  it('lists each shortcut once: what works everywhere is not repeated under the Client', () => {
    render(<ShortcutsSection />)
    const rows = screen.getAllByTestId('shortcut-row').map((row) => row.textContent)
    expect(new Set(rows).size).toBe(rows.length)
    for (const name of ['Keyboard shortcuts', 'Network check']) expect(rows.filter((row) => row?.startsWith(name)), name).toHaveLength(1)
  })

  it('the search narrows the list to what matches, by what a shortcut does or by its keys', () => {
    pinLook()
    const page = render(<ShortcutsSection />).container
    // It stays at the page's top while the list scrolls under it (owner 2026-12-06).
    expectPinnedIn(screen.getByTestId('shortcut-search-bar'), page)
    const rows = (): string[] => screen.getAllByTestId('shortcut-row').map((row) => row.textContent ?? '')
    const all = rows().length
    expect(within(screen.getByTestId('shortcut-list')).getByText(String(all))).toBeTruthy()
    fireEvent.change(screen.getByTestId('shortcut-search'), { target: { value: 'settings' } })
    expect(rows()).toEqual(['Open SettingsCtrl,'])
    fireEvent.change(screen.getByTestId('shortcut-search'), { target: { value: 'nothing-like-this' } })
    expect(screen.getByTestId('shortcut-none').textContent).toBe('No shortcut matches.')
  })

  describe('the prevent sleep card', () => {
    const card = (): HTMLElement => screen.getByTestId('sleep-shortcut')
    const keysIn = (element: HTMLElement): string[] => Array.from(element.querySelectorAll('kbd')).map((key) => key.textContent ?? '')
    const mac = (): void => { vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel') }
    beforeEach(() => deletePersistedValue(PREVENT_SLEEP_SHORTCUT_KEY))

    it('sits on top with its keys (⌃⌥⌘S by default) and says the last on/off comes back; the list has it under Global', () => {
      mac()
      render(<ShortcutsSection />)
      expect(card().compareDocumentPosition(screen.getByTestId('shortcut-search')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(keysIn(card())).toEqual(['⌃', '⌥', '⌘', 'S'])
      expect(card().textContent).toContain('Next time Penguin opens, it starts the way you left it: on or off.')
      const row = screen.getAllByTestId('shortcut-row').find((one) => one.textContent?.startsWith('Turn prevent sleep on or off'))!
      expect(keysIn(row)).toEqual(['⌃', '⌥', '⌘', 'S'])
      // Pressing it on this page finds its row too.
      fireEvent.keyDown(window, { key: 'ß', code: 'KeyS', ctrlKey: true, altKey: true, metaKey: true })
      expect(screen.getByTestId('shortcut-pressed').textContent).toContain('Marked below')
    })

    it('records new keys, kept in Penguin\'s storage; refuses keys another shortcut has, or keys without ⌘ / ⌃; Esc cancels', async () => {
      mac()
      render(<ShortcutsSection />)
      fireEvent.click(within(card()).getByRole('button', { name: 'Change' }))
      expect(card().textContent).toContain('Press the new keys…')
      // Another shortcut's keys: refused, still listening.
      fireEvent.keyDown(window, { key: '/', code: 'Slash', metaKey: true })
      expect(within(card()).getByRole('alert').textContent).toBe('⌘ + / is already the shortcut for “Keyboard shortcuts”. Pick other keys.')
      fireEvent.keyDown(window, { key: '≈', code: 'KeyX', altKey: true })
      expect(within(card()).getByRole('alert').textContent).toBe('Include ⌘ or ⌃ so it never gets in the way of typing.')
      expect(getPersistedValue(PREVENT_SLEEP_SHORTCUT_KEY)).toBeNull()
      // A modifier on its own is not the end of a press.
      fireEvent.keyDown(window, { key: 'Control', code: 'ControlLeft', ctrlKey: true })
      fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true, metaKey: true })
      expect(getPersistedValue(PREVENT_SLEEP_SHORTCUT_KEY)).toBe('ctrl+meta+K')
      expect(keysIn(card())).toEqual(['⌃', '⌘', 'K'])
      await waitFor(() => expect(ipc.calls).toContainEqual(['db_set_app_value', { key: PREVENT_SLEEP_SHORTCUT_KEY, value: 'ctrl+meta+K' }]))
      // Esc: nothing changes.
      fireEvent.click(within(card()).getByRole('button', { name: 'Change' }))
      fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
      expect(keysIn(card())).toEqual(['⌃', '⌘', 'K'])
      expect(getPersistedValue(PREVENT_SLEEP_SHORTCUT_KEY)).toBe('ctrl+meta+K')
    })

    it('refuses keys typing or Penguin already uses (⌘C copy, ⌘Z undo, ⌘K SLS…): nothing is saved', () => {
      mac()
      render(<ShortcutsSection />)
      fireEvent.click(within(card()).getByRole('button', { name: 'Change' }))
      fireEvent.keyDown(window, { key: 'c', code: 'KeyC', metaKey: true })
      expect(within(card()).getByRole('alert').textContent).toBe('⌘ + C is already used by Penguin or for typing (copy, paste, undo…). Pick other keys.')
      for (const press of [{ key: 'Z', code: 'KeyZ', metaKey: true, shiftKey: true }, { key: 'k', code: 'KeyK', metaKey: true }, { key: '3', code: 'Digit3', metaKey: true }, { key: 'v', code: 'KeyV', metaKey: true }, { key: 'l', code: 'KeyL', ctrlKey: true }]) {
        fireEvent.keyDown(window, press)
        expect(within(card()).getByRole('alert').textContent).toContain('already used by Penguin or for typing')
      }
      expect(getPersistedValue(PREVENT_SLEEP_SHORTCUT_KEY)).toBeNull()
      expect(keysIn(card())).toEqual([])
    })

    it('clears the keys: none set, nothing in the list, and they can be set again', () => {
      mac()
      render(<ShortcutsSection />)
      fireEvent.click(within(card()).getByRole('button', { name: 'Clear' }))
      expect(getPersistedValue(PREVENT_SLEEP_SHORTCUT_KEY)).toBe('')
      expect(card().textContent).toContain('Not set')
      expect(within(card()).queryByRole('button', { name: 'Clear' })).toBeNull()
      expect(screen.getAllByTestId('shortcut-row').some((row) => row.textContent?.startsWith('Turn prevent sleep'))).toBe(false)
      fireEvent.click(within(card()).getByRole('button', { name: 'Change' }))
      fireEvent.keyDown(window, { key: 'ß', code: 'KeyS', ctrlKey: true, altKey: true, metaKey: true })
      expect(getPersistedValue(PREVENT_SLEEP_SHORTCUT_KEY)).toBe('ctrl+alt+meta+S')
    })

    it('is worded in Chinese too', () => {
      mac()
      setLanguage('zh', { remember: false })
      render(<ShortcutsSection />)
      expect(card().textContent).toContain('防止休眠')
      expect(card().textContent).toContain('下次打开 Penguin 时，会沿用上次的开关状态。')
      fireEvent.click(within(card()).getByRole('button', { name: '修改' }))
      expect(card().textContent).toContain('请按下新的组合键…')
      fireEvent.keyDown(window, { key: '/', code: 'Slash', metaKey: true })
      expect(within(card()).getByRole('alert').textContent).toBe('⌘ + / 已经是「快捷键一览」的快捷键，换一组吧。')
    })
  })
})

describe('Settings › AI 接入: the MCP intro and the terms', () => {
  it('再看一次 MCP 介绍 opens the MCP page alone, closable; the terms row is read-only with the full text in a popup', async () => {
    render(<IntroAndTermsRows />)
    await waitFor(() => expect(screen.getByTestId('settings-terms-line').textContent).toMatch(/^You accepted version 2026-12 on /))
    // Read-only: nothing to tick or untick here.
    expect(screen.getByTestId('settings-terms').querySelector('input')).toBeNull()
    fireEvent.click(screen.getByTestId('settings-terms-view'))
    const full = screen.getByTestId('terms-full')
    expect(full.textContent).toContain('Terms of use · version 2026-12')
    expect(full.textContent).toContain('Use at your own risk')
    expect(full.textContent).toContain('Breaking these rules is handled per company policy')
    expect(full.querySelector('input')).toBeNull()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('terms-full')).toBeNull())
    fireEvent.click(screen.getByTestId('settings-mcp-intro-open'))
    const intro = screen.getByTestId('mcp-intro')
    expect(screen.queryByTestId('first-run-dots')).toBeNull()
    expect(screen.getByTestId('mcp-intro-done')).toBeEnabled()
    fireEvent.click(intro.querySelector('[data-pg-close]')!)
    expect(screen.queryByTestId('mcp-intro')).toBeNull()
  })
})

describe('Settings › AI 接入: the scene', () => {
  it('draws this computer as a plain icon in the colour of how MCP stands, never a penguin (RULES.md: mascot only twice)', async () => {
    render(<AiSection />)
    const scene = screen.getByTestId('ai-scene')
    // The AI tools keep their own logos; no picture of the penguin.
    expect([...scene.querySelectorAll('img')].map((img) => img.getAttribute('src')).filter((src) => /mascot/.test(src ?? ''))).toEqual([])
    const computer = screen.getByTestId('ai-scene-computer')
    expect(computer.querySelector('svg')).not.toBeNull()
    // The server's health has no stand-in here: MCP reads as a problem, in the error colour.
    await waitFor(() => expect(screen.getByTestId('ai-scene-computer').getAttribute('data-tone')).toBe('problem'))
    expect(screen.getByTestId('ai-scene-computer').className).toContain('text-[var(--pg-err)]')
  })
})
