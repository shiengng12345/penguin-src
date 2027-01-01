import { Fragment, createElement, useSyncExternalStore, type ReactElement, type ReactNode } from 'react'

import { getPersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { en } from './en'
import { zh } from './zh'

// The workbench's two languages, Chinese first: a small store (like noticeStore), so helpers outside React can call t() too.
// The shell subscribes once, so a switch re-renders every workbench page at once; no reload, no remount.
// Remembered in Penguin's app storage, which main.tsx reads before the app's modules load.

export type Language = 'en' | 'zh'
export type MessageKey = keyof typeof en
/** The keys under one prefix, without it (`KeysUnder<'ops.'>` for the Vault module's `o()`). */
export type KeysUnder<P extends string, K = MessageKey> = K extends `${P}${infer Rest}` ? Rest : never
export const LANGUAGE_STORAGE_KEY = 'penguin.workbench.language'

// `{name}` in the English text is a required parameter of that key.
type Slots<S extends string> = S extends `${string}{${infer Name}}${infer Rest}` ? Name | Slots<Rest> : never
type Params<K extends MessageKey> = [Slots<(typeof en)[K]>] extends [never] ? [] : [Record<Slots<(typeof en)[K]>, string | number>]
export type PluralKey = { [K in MessageKey]: K extends `${infer Base}_other` ? Base : never }[MessageKey]

const CATALOGS: Record<Language, Record<MessageKey, string>> = { en, zh }

/** The language chosen (Settings › 外观, the gates' 中文 / EN switch); never chosen or unreadable: Chinese. */
export function readStoredLanguage(read: (key: string) => string | null = getPersistedValue, system: string = typeof navigator === 'undefined' ? '' : navigator.language ?? ''): Language {
  let stored: string | null
  try { stored = read(LANGUAGE_STORAGE_KEY) } catch { return 'zh' }
  if (stored === 'en' || stored === 'zh') return stored
  // Never chosen: Chinese (owner 2026-11-30: an English Mac must not turn Penguin English after an update).
  void system
  return 'zh'
}

let language: Language = readStoredLanguage()
const listeners = new Set<() => void>()

export function getLanguage(): Language { return language }

/** The workbench container's `lang` (the legacy modules keep the document's own). */
export function languageTag(): string { return language === 'zh' ? 'zh-CN' : 'en' }

/** `remember: false` switches without writing app storage (the UI tests' setup, which runs before any database). */
export function setLanguage(next: Language, options: { remember?: boolean } = {}): void {
  if (next === language) return
  language = next
  if (options.remember !== false) {
    try { setPersistedValue(LANGUAGE_STORAGE_KEY, next) } catch { /* not remembered: it still works for this run */ }
  }
  for (const listener of listeners) listener()
}

export function useLanguage(): Language {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, getLanguage, getLanguage)
}

function fill(text: string, params?: Record<string, string | number>): string {
  return params === undefined ? text : text.replace(/\{(\w+)\}/g, (slot, name: string) => String(params[name] ?? slot))
}

export function t<K extends MessageKey>(key: K, ...params: Params<K>): string {
  return fill(CATALOGS[language][key], params[0])
}

/** A sentence with elements in it (a bold name, a code path): `{name}` slots take nodes, wherever the language puts them. */
export function tx<K extends MessageKey>(key: K, nodes: Record<Slots<(typeof en)[K]>, ReactNode>): ReactElement {
  const parts = CATALOGS[language][key].split(/\{(\w+)\}/).map((part, index) => (index % 2 === 0 ? part : (nodes as Record<string, ReactNode>)[part]))
  return createElement(Fragment, null, ...parts)
}

/** A key built from a server's word (an error code, a status): `fallback` when the catalogs don't know it. */
export function tOr(key: string, fallback: string, params?: Record<string, string | number>): string {
  const text = (CATALOGS[language] as Record<string, string | undefined>)[key]
  return text === undefined ? fallback : fill(text, params)
}

/** A count: `key_one` for a single one in English, otherwise `key_other` (Chinese has one form). `{count}` is filled. */
export function tn(key: PluralKey, count: number, params?: Record<string, string | number>): string {
  const form = language === 'en' && count === 1 ? 'one' : 'other'
  return fill((CATALOGS[language] as Record<string, string>)[`${key}_${form}`]!, { count, ...params })
}

/** The English text, whatever the language: for messages kept in state and compared; show them with tText. */
export function english<K extends MessageKey>(key: K): string { return en[key] }

let keysByEnglish: Map<string, MessageKey> | null = null

/** A message kept as `english()` in the page's language now, so one already on screen follows a switch; other text as it is. */
export function tText(text: string): string {
  keysByEnglish ??= new Map((Object.keys(en) as MessageKey[]).map((key) => [en[key], key]))
  const key = keysByEnglish.get(text)
  return key === undefined ? text : CATALOGS[language][key]
}

const locale = (): string => (language === 'zh' ? 'zh-CN' : 'en-US')

export function formatNumber(value: number): string { return value.toLocaleString(locale()) }

/** A date or time in the page's language; the time zone stays the browser's unless `options` says otherwise. */
export function formatDate(value: Date, options: Intl.DateTimeFormatOptions): string { return value.toLocaleString(locale(), options) }
