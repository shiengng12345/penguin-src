// The confirm dialog's generic view for a request Rust sent without `readable` (an older build, or a capability with
// no builder of its own): the JSON the AI sent, as the same label | value rows. Keys keep their own name (never a
// guessed label); every value is shown in full. Not JSON, or not an object: null, and the dialog shows the text as is.
import type { ReadableRow, ReadableValue } from './aiApi'

/** A row as drawn: `depth` indents the keys of a nested object; `group` is that object's own heading row. */
export interface ShownRow extends ReadableRow { depth: number; group?: boolean; testId?: string }

const MAX_DEPTH = 3

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

export function humanValue(v: unknown): ReadableValue {
  if (typeof v === 'boolean') return { kind: 'bool', value: v }
  // A string stays one string ("a,b" is not a list here: only Rust knows which fields are lists).
  if (typeof v === 'string') return v.includes('\n') ? { kind: 'code', text: v } : { kind: 'text', text: v }
  if (Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object')) return { kind: 'list', items: v.map((x) => String(x)) }
  if (Array.isArray(v) || isObject(v)) return { kind: 'code', text: JSON.stringify(v, null, 2) }
  return { kind: 'code', text: String(v) } // numbers (exact: see losesDigits) and null
}

/** A number a double cannot hold as written (an id past 2^53, more than 15 significant digits): as rows it would read
 *  differently from what is sent. `source` is its text, where the webview gives it (JSON.parse source text access). */
export function losesDigits(v: number, source: string | undefined): boolean {
  if (Number.isInteger(v) && !Number.isSafeInteger(v)) return true
  if (source === undefined || /^-?\d+$/.test(source)) return false
  const digits = (source.toLowerCase().split('e')[0] ?? '').replace(/[-+.]/g, '').replace(/^0+/, '').replace(/0+$/, '')
  return digits.length > 15
}

function rowsOf(object: Record<string, unknown>, depth: number, out: ShownRow[]): ShownRow[] {
  for (const [key, v] of Object.entries(object)) {
    const base = { label: { zh: key, en: key }, rawKey: key, change: null, source: 'ai' as const, depth }
    const empty = isObject(v) && Object.keys(v).length === 0
    if (isObject(v) && !empty && depth < MAX_DEPTH) {
      out.push({ ...base, value: { kind: 'text', text: '' }, group: true })
      rowsOf(v, depth + 1, out)
    } else {
      out.push({ ...base, value: empty ? { kind: 'text', text: '{}' } : humanValue(v) })
    }
  }
  return out
}

/** `payloadPreview` as rows, or null when it is not a JSON object, or holds a number rows would not show exactly
 *  (then it is shown as it is). */
export function humanizePayload(preview: string): ShownRow[] | null {
  let parsed: unknown
  let lost = false
  const reviver = (_key: string, v: unknown, context?: { source?: string }): unknown => {
    if (typeof v === 'number' && losesDigits(v, context?.source)) lost = true
    return v
  }
  try { parsed = JSON.parse(preview, reviver) } catch { return null }
  if (lost || !isObject(parsed) || Object.keys(parsed).length === 0) return null
  return rowsOf(parsed, 0, [])
}
