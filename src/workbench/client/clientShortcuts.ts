import { t } from '../lib/i18n'
// The Client's keyboard shortcuts, without ⌘H / ⌘O / ⌘⇧S (the Client has no history or saved requests). ⌘ on
// macOS, Ctrl elsewhere. They work everywhere on the page, also while typing in the body editor. A few keys are
// kept by the webview for itself (they never reach the page), so those have an Alt/⌥ alternative in the cheat sheet.

export type ShortcutAction =
  | 'cheatSheet'
  | 'networkCheck'
  | 'curlImport'
  | 'send'
  | 'requestDoc'
  | 'proto'
  | 'cycleProtocol'
  | 'search'
  | 'newTab'
  | 'closeTab'
  | 'resetTab'
  | 'packageInstaller'

export interface ShortcutKeyEvent {
  key: string
  code: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}

export function isMacPlatform(platform: string | undefined): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform ?? '')
}

/**
 * The keyboard's platform (macOS uses ⌘, everything else Ctrl):
 * `navigator.platform` follows the real OS even when the user agent is
 * emulated; `userAgentData.platform` is the fallback.
 */
export function currentPlatform(): string {
  if (typeof navigator === 'undefined') return ''
  const data = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData
  return navigator.platform || data?.platform || ''
}

function letterOf(event: ShortcutKeyEvent): string | null {
  // `code` is the physical key: ⌥ on macOS changes `key` (⌥N is "˜").
  if (/^Key[A-Z]$/.test(event.code)) return event.code.slice(3).toLowerCase()
  return /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() : null
}

/** Which Client action a key press asks for, or `null`. */
/**
 * The settings view hides the request: only what cannot touch it works there
 * (⌘R would reset a tab nobody can see, ⌥W close it).
 */
export function allowedInSettings(action: ShortcutAction): boolean {
  return action === 'cheatSheet' || action === 'packageInstaller'
}

export function resolveShortcut(event: ShortcutKeyEvent, mac: boolean): ShortcutAction | null {
  const mod = mac ? event.metaKey : event.ctrlKey
  const other = mac ? event.ctrlKey : event.metaKey
  const letter = letterOf(event)
  // The alternatives for keys the browsers keep (Alt/⌥, no ⌘/Ctrl).
  if (event.altKey && !mod && !other) {
    if (letter === 'n' && !event.shiftKey) return 'newTab'
    if (letter === 'w' && !event.shiftKey) return 'closeTab'
    if (letter === 'i' && event.shiftKey) return 'curlImport'
    return null
  }
  if (!mod || other || event.altKey) return null
  if (event.key === 'Enter' || event.code === 'Enter' || event.code === 'NumpadEnter') return 'send'
  if (event.code === 'Slash' || event.key === '/') return 'cheatSheet'
  switch (letter) {
    case 'i':
      return event.shiftKey ? 'curlImport' : 'networkCheck'
    case 'd':
      return event.shiftKey ? null : 'requestDoc'
    case 'p':
      return event.shiftKey ? null : 'proto'
    case 'e':
      return event.shiftKey ? null : 'cycleProtocol'
    case 'f':
      return event.shiftKey ? null : 'search'
    case 'n':
      return event.shiftKey ? null : 'newTab'
    case 'w':
      return event.shiftKey ? null : 'closeTab'
    case 'r':
      return event.shiftKey ? null : 'resetTab'
    case 's':
      // ⌘⇧S saved a request in the old Client: there are no saved requests here.
      return event.shiftKey ? null : 'packageInstaller'
    default:
      return null
  }
}

export interface ShortcutItem {
  action: ShortcutAction | 'cancel'
  keys: string
  description: string
  /** Shown when the browser keeps the main key for itself. */
  alternative?: string
}

export interface ShortcutCategory {
  category: string
  items: ShortcutItem[]
}

/** The cheat sheet in the platform's own key names. */
export function shortcutSections(mac: boolean): ShortcutCategory[] {
  const mod = mac ? '⌘' : 'Ctrl' // i18n-ignore
  const alt = mac ? '⌥' : 'Alt' // i18n-ignore
  return [
    {
      category: t('keys.universal'),
      items: [
        { action: 'cheatSheet', keys: `${mod} + /`, description: t('keys.cheatSheet') },
        { action: 'networkCheck', keys: `${mod} + I`, description: t('keys.network') },
        { action: 'curlImport', keys: `${mod} + Shift + I`, description: t('keys.curl'), ...(mac ? {} : { alternative: `${alt} + Shift + I` }) },
      ],
    },
    {
      category: t('keys.request'),
      items: [
        { action: 'send', keys: `${mod} + Enter`, description: t('keys.send') },
        { action: 'cancel', keys: 'Esc', description: t('keys.cancel') },
        { action: 'requestDoc', keys: `${mod} + D`, description: t('keys.doc') },
        { action: 'proto', keys: `${mod} + P`, description: t('keys.proto') },
        { action: 'cycleProtocol', keys: `${mod} + E`, description: t('keys.cycle') },
      ],
    },
    {
      category: t('keys.navigation'),
      items: [{ action: 'search', keys: `${mod} + F`, description: t('keys.search') }],
    },
    {
      category: t('keys.tabs'),
      items: [
        { action: 'newTab', keys: `${mod} + N`, description: t('tabs.new'), alternative: `${alt} + N` },
        { action: 'closeTab', keys: `${mod} + W`, description: t('tabs.close'), alternative: `${alt} + W` },
        { action: 'resetTab', keys: `${mod} + R`, description: t('keys.resetTab') },
      ],
    },
    {
      category: t('sidebar.packages'),
      items: [{ action: 'packageInstaller', keys: `${mod} + S`, description: t('keys.installer') }],
    },
  ]
}

