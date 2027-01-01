// A Vault secret as the person reads and edits it: one JSON object, values in full. The diff the review shows before
// every save (as deep as the change goes), the line marks for the side-by-side views, and the cross-site compare
// (which keys the right side lacks, the one-key copy, and the flat "missing config" object).

import { across, alignJson, changedMark, jsonLines, kindChanges, onlyRuns, pathOf, type Json, type Ln, type Pair, type Side, type Step } from '../components/json/jsonLines'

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

export type Mark = 'removed' | 'changed' | 'added'

/** One difference, at its path (`at`): a value changed, or a value only one side has. */
export interface Change {
  mark: Mark
  /** Its place on the left (a value only the right has: where the left would have it). */
  at: Step[]
  /** Its place on the right when that is another: inside a list's item that stands across from one at another place
   *  (an entry changed after one put in or taken out before it, jsonLines). */
  there?: Step[]
}

/** Where a change is: on the right (what is saved); a removed value where the left had it. */
export const placeOf = (one: Change): Step[] => (one.mark === 'removed' ? one.at : one.there ?? one.at)

/** Every difference between two secrets, in the order the panes show them, read from the compare page's alignment
 *  (jsonLines.alignJson), so the review and the compare page never disagree (owner, 2026-12-24: one line changed inside
 *  a block is that line, not the block): keys matched by name, as deep as they go; a list's alike items matched, so one
 *  item put in or taken out is that item. A value that changed kind is one changed value (the compare page draws it as
 *  the old lines and the new lines: the same lines; counted once here, because the key is still there). */
export function changes(before: Fields, after: Fields): Change[] {
  const pairs = alignJson(before as Json, after as Json)
  const kinds = kindChanges(pairs)
  // Only where an item stands across from one at another place do the two sides' paths differ (null: nowhere).
  const to = across(pairs)
  const placed = (i: number, mark: Mark, at: Step[], there: Step[]): Change & { i: number } => (to && JSON.stringify(there) !== JSON.stringify(at) ? { i, mark, at, there } : { i, mark, at })
  const lone = (side: Side, mark: Mark) => onlyRuns(pairs, side).flatMap((run) => run.items.map((item) => {
    const one = kinds.has(JSON.stringify(item.at)) ? 'changed' as const : mark
    return side === 'L' ? placed(run.start, one, item.at, to ? to.R(item.at) : item.at) : placed(run.start, one, to ? to.L(item.at) : item.at, item.at)
  }))
  return [
    ...pairs.flatMap((p, i) => (p.kind === 'diff' ? [placed(i, 'changed', p.L!.at, p.R!.at)] : [])),
    ...lone('L', 'removed'),
    ...lone('R', 'added').filter((one) => one.mark === 'added'),
  ].sort((a, b) => a.i - b.i).map((one): Change => (one.there ? { mark: one.mark, at: one.at, there: one.there } : { mark: one.mark, at: one.at }))
}

/** What differs, by path (`A.b[0]`; a top-level key is its name): what the review counts, one per value it marks. */
export interface FieldDiff { changed: string[]; added: string[]; removed: string[] }

export function fieldDiff(before: Fields, after: Fields, list = changes(before, after)): FieldDiff {
  const out: FieldDiff = { changed: [], added: [], removed: [] }
  for (const one of list) out[one.mark].push(pathOf(placeOf(one)))
  return out
}

export const hasChanges = (diff: FieldDiff): boolean => diff.changed.length + diff.added.length + diff.removed.length > 0

/** Each value's 1-based line in `pretty(data)` (jsonLines gives its lines, one for one), by its path. One pass: a
 *  3,000-key secret's review must not pause (final check F10: looked for from the top per key, it made millions of strings). */
function linesOf(data: Fields): Map<string, { line: number; ln: Ln }> {
  const out = new Map<string, { line: number; ln: Ln }>()
  jsonLines(data as Json).forEach((ln, i) => { if (!ln.close) out.set(JSON.stringify(ln.at), { line: i + 1, ln }) })
  return out
}

/** A value's 1-based line in `pretty(data)`, by its path (the review's jump to one change). */
export const lineOf = (data: Fields, at: readonly Step[]): number | undefined => linesOf(data).get(JSON.stringify(at))?.line

/** A step as `changedOnly` writes it: a list's item is the key `[n]`. `onlyAt`: a change's path so, the same on both
 *  sides; an item that stands across from one at another place is `[n→m]`, the left's place then the right's; an item
 *  removed and another added under one name (`clash`, from `clashes`) each by its side, `[n]−` / `[n]+`. */
const onlyKey = (step: Step): string => (typeof step === 'number' ? `[${step}]` : step)
export function onlyAt(one: Change, clash?: ReadonlySet<string>): string[] {
  const out = one.at.map((step, i) => {
    const there = one.there?.[i]
    return typeof step === 'number' && typeof there === 'number' && there !== step ? `[${step}→${there}]` : onlyKey(step)
  })
  return clash?.size && clash.has(JSON.stringify(out)) ? [...out.slice(0, -1), `${out.at(-1)}${one.mark === 'removed' ? '−' : '+'}`] : out
}

/** The names (onlyAt) a removed item and an added item share: a lone item keeps its own place on each side, so the
 *  changes-only view would write both under one key and draw them as one changed value (RECHECK-KP2 N1). */
export function clashes(list: readonly Change[]): Set<string> {
  const named = (mark: Mark): string[] => list.filter((one) => one.mark === mark).map((one) => JSON.stringify(onlyAt(one)))
  const removed = new Set(named('removed'))
  return new Set(named('added').filter((name) => removed.has(name)))
}

/** Where a line's value starts: its indent, then `"key": ` when it has one. */
const valueStart = (ln: Ln): number => ln.depth * 2 + (ln.key === undefined ? 0 : JSON.stringify(ln.key).length + 2)

export type Span = [number, number]
export interface Marks {
  left: Map<number, Mark>
  right: Map<number, Mark>
  /** On a changed one-line value: the characters that differ, [from, to) in its line (as the compare page marks them). */
  spans: { left: Map<number, Span>; right: Map<number, Span> }
}

/** Which lines to tint on each side: the left (current) shows changed and removed values, the right changed and added;
 *  a block's own lines only when the block itself is what changed (added, removed, or another kind of value). */
export function diffMarks(before: Fields, after: Fields): Marks {
  const out: Marks = { left: new Map(), right: new Map(), spans: { left: new Map(), right: new Map() } }
  const list = changes(before, after)
  if (list.length === 0) return out
  const lines = { L: linesOf(before), R: linesOf(after) }
  const tint = (marks: Map<number, Mark>, at: { line: number; ln: Ln } | undefined, mark: Mark): void => {
    if (at) for (let n = at.line; n <= at.line + (at.ln.size === undefined ? 0 : at.ln.size + 1); n += 1) marks.set(n, mark)
  }
  for (const one of list) {
    const l = one.mark === 'added' ? undefined : lines.L.get(JSON.stringify(one.at))
    const r = one.mark === 'removed' ? undefined : lines.R.get(JSON.stringify(one.there ?? one.at))
    tint(out.left, l, one.mark)
    tint(out.right, r, one.mark)
    if (!l || !r || l.ln.size !== undefined || r.ln.size !== undefined) continue
    const pair: Pair = { kind: 'diff', path: l.ln.path, L: l.ln, R: r.ln }
    for (const [side, at, spans] of [['L', l, out.spans.left], ['R', r, out.spans.right]] as const) {
      const span = changedMark(pair, side)
      if (span) spans.set(at.line, [valueStart(at.ln) + span[0], valueStart(at.ln) + span[1]])
    }
  }
  return out
}

/** Only what changes, for the "只看改动" view: each changed, added or removed value inside the blocks that hold it, nothing
 *  else; each side's own values (an item put into a list has the place of another item on the other side). A list
 *  on the way to one keeps its items' places: shown as `{ "[3]": … }`, as the paths are written. */
export function changedOnly(before: Fields, after: Fields): { before: Fields; after: Fields } {
  const list = changes(before, after)
  const clash = clashes(list)
  // The blocks on the way to any difference, on both sides (so the rows stay level); the differences, each side's own.
  // Each by the side's own path, under the name both sides show it by (onlyAt).
  const side = (data: Fields, skip: Mark, own: (one: Change) => Step[]): Fields => {
    const way = new Set<string>()
    const hit = new Set<string>()
    const names = new Map<string, string>()
    for (const one of list) {
      const at = own(one)
      const shown = onlyAt(one, clash)
      const named = one.there !== undefined || clash.size > 0
      for (let n = 1; n <= at.length; n += 1) {
        const id = JSON.stringify(at.slice(0, n))
        // The other side's change names no value of this side (a removed and an added item may share a place).
        if (n < at.length) way.add(id)
        else if (one.mark !== skip) hit.add(id)
        else continue
        if (named) names.set(id, shown[n - 1]!)
      }
    }
    const keep = (value: unknown, at: Step[]): Fields => Object.fromEntries((Array.isArray(value) ? value.map((x, i): [Step, unknown] => [i, x]) : Object.entries(value as Fields)).flatMap(([step, x]) => {
      const here = [...at, step]
      const id = JSON.stringify(here)
      const name = names.get(id) ?? onlyKey(step)
      return hit.has(id) ? [[name, x]] : way.has(id) ? [[name, keep(x, here)]] : []
    }))
    return keep(data, [])
  }
  return { before: side(before, 'added', (one) => one.at), after: side(after, 'removed', (one) => one.there ?? one.at) }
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
