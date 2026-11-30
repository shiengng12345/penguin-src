// 防止休眠's shortcut: one key combination switches prevent sleep on or off anywhere in Penguin while it is in front.
// The owner changes or clears it in Settings › 键盘快捷键; it is kept in Penguin's storage (SQLite) as
// `ctrl+alt+meta+S`: the modifiers held, then the physical key.
import { useEffect } from 'react'

import { getPersistedValue } from '@/lib/app-persistence'
import { togglePreventSleep } from '@/lib/runtime-store'
import { currentPlatform, isMacPlatform } from '../client/clientShortcuts'

export const PREVENT_SLEEP_SHORTCUT_KEY = 'penguin.shortcuts.preventSleep'
// The same defaults as the AI's prevent_sleep_get (src-tauri/src/ai_bridge/tools/settings.rs).
const DEFAULT_MAC = 'ctrl+alt+meta+S' // ⌃⌥⌘S
const DEFAULT_OTHER = 'ctrl+alt+S' // Ctrl+Alt+S: ⌘ and ⌃ are both Ctrl there
const MODIFIER_KEYS = ['Meta', 'Control', 'Alt', 'Shift', 'CapsLock', 'OS'] // i18n-ignore: key names

export interface KeyPress { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }

/** The key itself: a letter or digit from the physical key (⌥ on macOS turns S into ß), else the key's name. */
export function keyName(press: KeyPress): string {
  if (/^Key[A-Z]$/.test(press.code ?? '')) return press.code!.slice(3)
  if (/^Digit\d$/.test(press.code ?? '')) return press.code!.slice(5)
  return press.key === 'Escape' ? 'Esc' : press.key.length === 1 ? press.key.toUpperCase() : press.key // i18n-ignore: key names
}

/** A press as it is kept; null for a modifier on its own. */
export function comboOf(press: KeyPress): string | null {
  if (MODIFIER_KEYS.includes(press.key)) return null
  return [press.ctrlKey && 'ctrl', press.altKey && 'alt', press.shiftKey && 'shift', press.metaKey && 'meta', keyName(press)].filter(Boolean).join('+') // i18n-ignore: key names
}

/** A kept combination the way Settings lists keys: `⌃ + ⌥ + ⌘ + S` on macOS, `Ctrl + Alt + S` elsewhere. */
export function keysLabel(combo: string, mac: boolean): string {
  const parts = combo.split('+')
  const key = combo.endsWith('++') ? '+' : parts.pop()
  const has = (name: string): boolean => parts.includes(name)
  const held = mac ? [has('ctrl') && '⌃', has('alt') && '⌥', has('meta') && '⌘', has('shift') && 'Shift'] : [has('ctrl') && 'Ctrl', has('alt') && 'Alt', has('shift') && 'Shift'] // i18n-ignore: key names
  return [...held, key].filter(Boolean).join(' + ')
}

// Keys typing or Penguin already uses with ⌘ (Ctrl off macOS) alone: copy, paste, cut, select all, undo, quit, close,
// hide, minimise, and the shortcuts Settings does not list (REST ⌘H ⌘L ⌘F ⌘T ⌘R ⌘↩, SLS ⌘K ⌘1-9). The window
// listener swallows its keys everywhere, so taking one of these would break it in every field.
const RESERVED_KEYS = ['C', 'V', 'X', 'A', 'Z', 'Q', 'W', 'H', 'M', 'L', 'F', 'T', 'R', 'Enter', 'K', '1', '2', '3', '4', '5', '6', '7', '8', '9'] // i18n-ignore: key names

/** A combination (as kept) the prevent sleep shortcut may not take. On macOS ⌃ counts too: App.tsx and text fields read it. */
export function reservedCombo(combo: string, mac: boolean): boolean {
  return (mac ? ['meta', 'ctrl'] : ['ctrl']).some((mod) => combo === (mod === 'meta' ? 'shift+meta+Z' : 'ctrl+shift+Z') || RESERVED_KEYS.some((key) => combo === `${mod}+${key}`)) // i18n-ignore: key names
}

export function isMac(): boolean {
  return isMacPlatform(currentPlatform())
}

/** The shortcut now: the default until the owner changes it, null once cleared. */
export function preventSleepShortcut(mac = isMac()): string | null {
  const kept = getPersistedValue(PREVENT_SLEEP_SHORTCUT_KEY)
  if (kept === null) return mac ? DEFAULT_MAC : DEFAULT_OTHER
  return kept === '' ? null : kept
}

// While Settings listens for new keys, a press is the new shortcut, not a switch.
let recording = false
export function setRecordingShortcut(on: boolean): void {
  recording = on
}

/** The shortcut, anywhere in the window (typing too: it always holds ⌘ or ⌃, so it is never text). */
export function usePreventSleepShortcut(): void {
  useEffect(() => {
    const mac = isMac()
    const onKey = (event: KeyboardEvent): void => {
      const combo = preventSleepShortcut(mac)
      if (recording || combo === null || comboOf(event) !== combo) return
      // First, at the window: no page's own shortcut (REST's ⌘S save) sees it.
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) void togglePreventSleep()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
}
