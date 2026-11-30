// The update gate's words: the `appUpdate.*` entries of the workbench catalogs (lib/i18n/en.ts, zh.ts).
import { tOr, type KeysUnder } from '../lib/i18n'

export type UpdateKey = KeysUnder<'appUpdate.'>

export function u(key: UpdateKey, params?: Record<string, string | number>): string {
  return tOr(`appUpdate.${key}`, key, params)
}

/** "2026-11-30 14:02:11", Malaysia time (as every time Penguin shows). */
export function mytStamp(at: number): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kuala_Lumpur', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(at))
}

/** Release notes as lines: the feed's markdown list without its bullets, headings or blank lines. */
export function noteLines(body: string | null): string[] {
  if (!body) return []
  return body.split(/\r?\n/).map((line) => line.replace(/^\s*(?:[-*•+]|\d+[.)]|#{1,6})\s*/, '').trim()).filter(Boolean)
}

/** MB with one decimal, as the mock shows (38.4 / 61.9 MB). */
export function mb(bytes: number): string {
  return (bytes / 1_048_576).toFixed(1)
}
