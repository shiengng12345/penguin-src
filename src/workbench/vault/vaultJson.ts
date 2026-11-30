// A Vault secret as the person reads and edits it: one JSON object, values in full. The field-level diff the review
// shows before every save, the line marks for the side-by-side views, and the cross-site compare (which keys the
// right side lacks, the one-key copy, and the flat "missing config" object).

export type Fields = Record<string, unknown>

export const pretty = (data: Fields): string => JSON.stringify(data, null, 2)

export type Parsed = { ok: true; data: Fields } | { ok: false; error: string }

/** The editor's text as a secret: a JSON object (a Vault secret is never a list or a bare value). */
export function parseSecret(text: string): Parsed {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, error: 'object' }
  return { ok: true, data: value as Fields }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

export interface FieldDiff { changed: string[]; added: string[]; removed: string[] }

export function fieldDiff(before: Fields, after: Fields): FieldDiff {
  const changed: string[] = []
  const added: string[] = []
  const removed: string[] = []
  for (const key of Object.keys(after)) {
    if (!(key in before)) added.push(key)
    else if (!same(before[key], after[key])) changed.push(key)
  }
  for (const key of Object.keys(before)) if (!(key in after)) removed.push(key)
  return { changed, added, removed }
}

export const hasChanges = (diff: FieldDiff): boolean => diff.changed.length + diff.added.length + diff.removed.length > 0

/** The 1-based lines each top-level field spans in `pretty(data)`. */
export function fieldLines(data: Fields): Map<string, number[]> {
  const lines = pretty(data).split('\n')
  const keys = Object.keys(data)
  const starts = keys.map((key) => lines.findIndex((line) => line.startsWith(`  ${JSON.stringify(key)}:`)))
  const out = new Map<string, number[]>()
  keys.forEach((key, i) => {
    const from = starts[i]!
    if (from < 0) return
    const to = (starts[i + 1] ?? lines.length - 1) - 1
    out.set(key, Array.from({ length: to - from + 1 }, (_, n) => from + n + 1))
  })
  return out
}

export type Mark = 'removed' | 'changed' | 'added'

/** Which lines to tint on each side: the left (current) shows changed and removed fields, the right changed and added. */
export function diffMarks(before: Fields, after: Fields): { left: Map<number, Mark>; right: Map<number, Mark> } {
  const diff = fieldDiff(before, after)
  const left = new Map<number, Mark>()
  const right = new Map<number, Mark>()
  const beforeLines = fieldLines(before)
  const afterLines = fieldLines(after)
  for (const key of diff.changed) {
    for (const line of beforeLines.get(key) ?? []) left.set(line, 'changed')
    for (const line of afterLines.get(key) ?? []) right.set(line, 'changed')
  }
  for (const key of diff.removed) for (const line of beforeLines.get(key) ?? []) left.set(line, 'removed')
  for (const key of diff.added) for (const line of afterLines.get(key) ?? []) right.set(line, 'added')
  return { left, right }
}

/** Only the fields that change, for the "只看改动" view. */
export function changedOnly(before: Fields, after: Fields): { before: Fields; after: Fields } {
  const diff = fieldDiff(before, after)
  const pick = (data: Fields, keys: string[]): Fields => Object.fromEntries(keys.filter((key) => key in data).map((key) => [key, data[key]]))
  const keys = [...diff.changed, ...diff.removed, ...diff.added]
  return { before: pick(before, keys), after: pick(after, keys) }
}

// --- comparing one secret on two sites --------------------------------------------------------------

export type RowState = 'both' | 'missing' | 'extra'

export interface CompareRow {
  key: string
  left: unknown
  right: unknown
  /** `missing`: only the left (base) site has it; `extra`: only the right. */
  state: RowState
}

/** One row per field: the left's order first, then what only the right has. */
export function compareRows(left: Fields | null, right: Fields | null): CompareRow[] {
  const l = left ?? {}
  const r = right ?? {}
  const rows: CompareRow[] = Object.keys(l).map((key) => ({ key, left: l[key], right: r[key], state: key in r ? 'both' : 'missing' }))
  for (const key of Object.keys(r)) if (!(key in l)) rows.push({ key, left: undefined, right: r[key], state: 'extra' })
  return rows
}

export const missingKeys = (left: Fields | null, right: Fields | null): string[] => compareRows(left, right).filter((row) => row.state === 'missing').map((row) => row.key)

/** The right side after copying keys over: its own fields, plus each copied one with the value given for it. */
export function withCopies(right: Fields | null, copies: ReadonlyMap<string, unknown>): Fields {
  const out: Fields = { ...(right ?? {}) }
  for (const [key, value] of copies) out[key] = value
  return out
}

/**
 * "查看缺少的配置": what the right side lacks as ONE flat object `{ key: value }` (no path layer), to set up another
 * environment by hand. Values empty (default) or the left's; all missing keys, or only those not copied over yet.
 */
export function missingObject(left: Fields | null, right: Fields | null, values: 'empty' | 'left', include: 'all' | 'notCopied', copied: ReadonlySet<string>): Fields {
  const out: Fields = {}
  for (const key of missingKeys(left, right)) {
    if (include === 'notCopied' && copied.has(key)) continue
    out[key] = values === 'left' ? (left ?? {})[key] : ''
  }
  return out
}

/** A value as it sits in one JSON line (`"text"`, `5000`, `{…}`). */
export const valueText = (value: unknown): string => JSON.stringify(value) ?? 'null'
