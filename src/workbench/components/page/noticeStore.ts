import { useSyncExternalStore } from 'react'

// Result toasts: a small store, so any page can call notify() without a provider.
// They stack, newest last; the same words again replace the old one rather than pile up.

export type NoticeTone = 'success' | 'error' | 'info'
export interface Notice { id: number; tone: NoticeTone; text: string; details?: string }

const MAX_NOTICES = 4
const NONE: readonly Notice[] = []
let current: readonly Notice[] = NONE
let nextId = 1
const listeners = new Set<() => void>()
const publish = (notices: readonly Notice[]): void => { current = notices; for (const listener of listeners) listener() }

export function notify(tone: NoticeTone, text: string, details?: string): void {
  publish([...current.filter((notice) => notice.tone !== tone || notice.text !== text), { id: nextId++, tone, text, ...(details ? { details } : {}) }].slice(-MAX_NOTICES))
}
export function dismissNotice(id?: number): void { publish(id === undefined ? NONE : current.filter((notice) => notice.id !== id)) }
export function noticesNow(): readonly Notice[] { return current }
export function useNotices(): readonly Notice[] {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => current, () => NONE)
}
