// The Lark sign-in's words: the `larkLogin.*` entries of the workbench catalogs (lib/i18n/en.ts, zh.ts).
import { tOr, useLanguage, type KeysUnder } from '../lib/i18n'

export type LoginKey = KeysUnder<'larkLogin.'>

export function l(key: LoginKey, params?: Record<string, string | number>): string {
  return tOr(`larkLogin.${key}`, key, params)
}

export const useLoginLanguage = useLanguage

/** "2 小时前": how long ago, in the unit a person would say. */
export function ago(at: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - at) / 60_000))
  if (minutes < 1) return l('ago.now')
  if (minutes < 60) return l('ago.minutes', { count: minutes })
  const hours = Math.round(minutes / 60)
  return hours < 48 ? l('ago.hours', { count: hours }) : l('ago.days', { count: Math.round(hours / 24) })
}

/** "40 秒后": how long until. */
export function until(at: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((at - now) / 1000))
  if (seconds < 90) return l('in.seconds', { count: seconds })
  const minutes = Math.round(seconds / 60)
  return minutes < 90 ? l('in.minutes', { count: minutes }) : l('in.hours', { count: Math.round(minutes / 60) })
}
