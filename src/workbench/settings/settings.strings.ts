// Settings' words: the `settingsPage.*` entries of the workbench catalogs (lib/i18n/en.ts, zh.ts), one language at a time.
import { tOr, useLanguage, type KeysUnder } from '../lib/i18n'

export type SettingsKey = KeysUnder<'settingsPage.'>

/** One of Settings' words in the language now, `{name}` slots filled. */
export function s(key: SettingsKey, params?: Record<string, string | number>): string {
  return tOr(`settingsPage.${key}`, key, params)
}

/** Re-renders a component when the language switches. */
export const useSettingsLanguage = useLanguage
