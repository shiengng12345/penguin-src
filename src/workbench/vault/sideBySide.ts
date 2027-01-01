// Two texts side by side, kept level (VaultReview): lines matched by what they are (a field by its block and key, so a
// changed value stands across from itself; a block's end by the block it ends; any other line by its block and text),
// as a line diff matches them: lines whose kind stands once on each side anchor the rest, the longest run of equal lines
// between two anchors, a side's missing lines drawn as filler rows of a line's height (blank or striped,
// JsonParts.FILL_KEY), folds counted on both sides, and the two panes scrolling as one.
import { foldedRanges } from '@codemirror/language'
import type { EditorView } from '@codemirror/view'

import { bare } from './patchForm'

export type Side = 'L' | 'R'
/** One row of the aligned view: each side's 1-based line on it; undefined where that side shows a filler. `inOrder`:
 *  paired by position, not matched (a stretch too long to line up, MAX_CELLS). */
export interface Row { l?: number; r?: number; inOrder?: true }

/** Filler rows go before this line; `END`: after the last one. */
export const END = Number.POSITIVE_INFINITY
/** More line pairs than this between two anchors and that stretch is paired in order. */
const MAX_CELLS = 4_000_000
/** A field's line up to its colon: its indent and its key. */
const FIELD = /^\s*"(?:[^"\\]|\\.)*":/

/** Each line of a pretty JSON text: what it is, for matching (`sig`), the block it belongs to (`ctx`: for a block's
 *  end, the block it ends) and whether it is a field. A field is matched by its block and key (its value may have
 *  changed); a block's end by that block, so the ends of two different blocks never match; any other line (a list's
 *  item, an unnamed block's start) by its block and its text without a trailing comma (a list's last item gains one
 *  when an item is appended). A list's item that is a block and has a name (`names`, by 1-based line: jsonLines.itemNames)
 *  goes by it, as a field by its key: it stands across only from the item the JSON diff paired it with. */
function describe(lines: readonly string[], names?: ReadonlyMap<number, string>): { sig: string[]; ctx: string[]; field: boolean[] } {
  const out = { sig: [] as string[], ctx: [] as string[], field: [] as boolean[] }
  const blocks = ['']
  lines.forEach((line, i) => {
    const here = blocks.at(-1)!
    const key = FIELD.exec(line)?.[0].trim()
    const text = bare(line).trim()
    const name = key === undefined ? names?.get(i + 1) : undefined
    const what = key ?? (name === undefined ? text : `${text}${name}`)
    const ends = key === undefined && (text.startsWith('}') || text.startsWith(']'))
    const ctx = ends && blocks.length > 1 ? blocks.pop()! : here
    out.sig.push(`${ctx}\n${what}`)
    out.ctx.push(ctx)
    out.field.push(key !== undefined || name !== undefined)
    if (text.endsWith('{') || text.endsWith('[')) blocks.push(`${here}\n${what}`)
  })
  return out
}

/** The lines (0-based) whose signature stands exactly once in each side's middle, kept where they rise on both sides:
 *  the longest such run (patience sorting on the right side's lines). */
function anchors(sa: readonly string[], sb: readonly string[], from: number, toA: number, toB: number): Array<[number, number]> {
  const seen = new Map<string, { a: number; b: number; i: number; j: number }>()
  for (let i = from; i < toA; i += 1) { const one = seen.get(sa[i]!) ?? { a: 0, b: 0, i, j: -1 }; one.a += 1; seen.set(sa[i]!, one) }
  for (let j = from; j < toB; j += 1) { const one = seen.get(sb[j]!); if (one) { one.b += 1; one.j = j } }
  // In the left side's order: the map holds each signature where the left first has it.
  const pairs = [...seen.values()].filter((one) => one.a === 1 && one.b === 1).map((one): [number, number] => [one.i, one.j])
  const tails: number[] = []
  const prev: number[] = []
  pairs.forEach(([, j], k) => {
    let lo = 0
    let hi = tails.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (pairs[tails[mid]!]![1] < j) lo = mid + 1; else hi = mid }
    prev[k] = lo > 0 ? tails[lo - 1]! : -1
    tails[lo] = k
  })
  const out: Array<[number, number]> = []
  for (let k = tails.at(-1) ?? -1; k >= 0; k = prev[k]!) out.push(pairs[k]!)
  return out.reverse()
}

/** `names`: per side, the names of a list's items that are blocks (jsonLines.itemNames), so items pair as the diff does. */
export function alignLines(left: string, right: string, names?: Record<Side, ReadonlyMap<number, string>>): Row[] {
  const a = left.split('\n')
  const b = right.split('\n')
  const da = describe(a, names?.L)
  const db = describe(b, names?.R)
  const sa = da.sig
  const sb = db.sig
  let start = 0
  while (start < a.length && start < b.length && sa[start] === sb[start]) start += 1
  let end = 0
  while (end < a.length - start && end < b.length - start && sa[a.length - 1 - end] === sb[b.length - 1 - end]) end += 1
  const rows: Row[] = []
  for (let i = 1; i <= start; i += 1) rows.push({ l: i, r: i })
  /** The rows of a[i0, i1) against b[j0, j1): the longest run of equal lines. What lies between two of them shares a row
   *  only as two items of the same block (a list item changed): never a field, never the ends of two blocks. The rest
   *  stands across a filler, each side in its own order, the left's first unless it waits for its partner further on. */
  const stretch = (i0: number, i1: number, j0: number, j1: number): void => {
    const n = i1 - i0
    const m = j1 - j0
    if (n * m > MAX_CELLS) {
      // shortcut: a stretch this long with no line once on each side is paired in order (the review says so), upgrade to a Myers diff when one needs reviewing.
      for (let k = 0; k < Math.max(n, m); k += 1) rows.push(k >= n ? { r: j0 + k + 1, inOrder: true } : k >= m ? { l: i0 + k + 1, inOrder: true } : { l: i0 + k + 1, r: j0 + k + 1, inOrder: true })
      return
    }
    let onlyL: number[] = []
    let onlyR: number[] = []
    const flush = (): void => {
      // The right's lines still free to pair, by block.
      const free = new Map<string, number>()
      const count = (r: number, by: number): void => { if (!db.field[r - 1]) free.set(db.ctx[r - 1]!, (free.get(db.ctx[r - 1]!) ?? 0) + by) }
      onlyR.forEach((r) => count(r, 1))
      let x = 0
      let y = 0
      while (x < onlyL.length || y < onlyR.length) {
        const l = onlyL[x]
        const r = onlyR[y]
        const item = l !== undefined && !da.field[l - 1]
        if (item && r !== undefined && !db.field[r - 1] && da.ctx[l - 1] === db.ctx[r - 1]) { rows.push({ l, r }); count(r, -1); x += 1; y += 1 }
        else if (l !== undefined && (r === undefined || !item || !free.get(da.ctx[l - 1]!))) { rows.push({ l }); x += 1 }
        else { rows.push({ r: r! }); count(r!, -1); y += 1 }
      }
      onlyL = []
      onlyR = []
    }
    // lcs[x * (m + 1) + y]: the longest common run of a[i0 + x..i1) and b[j0 + y..j1).
    const lcs = new Uint32Array((n + 1) * (m + 1))
    for (let x = n - 1; x >= 0; x -= 1) {
      for (let y = m - 1; y >= 0; y -= 1) {
        lcs[x * (m + 1) + y] = sa[i0 + x] === sb[j0 + y] ? lcs[(x + 1) * (m + 1) + y + 1]! + 1 : Math.max(lcs[(x + 1) * (m + 1) + y]!, lcs[x * (m + 1) + y + 1]!)
      }
    }
    let x = 0
    let y = 0
    while (x < n || y < m) {
      if (x < n && y < m && sa[i0 + x] === sb[j0 + y]) {
        flush()
        rows.push({ l: i0 + x + 1, r: j0 + y + 1 })
        x += 1
        y += 1
      } else if (y >= m || (x < n && lcs[(x + 1) * (m + 1) + y]! >= lcs[x * (m + 1) + y + 1]!)) {
        onlyL.push(i0 + x + 1)
        x += 1
      } else {
        onlyR.push(j0 + y + 1)
        y += 1
      }
    }
    flush()
  }
  let i = start
  let j = start
  for (const [ai, bj] of anchors(sa, sb, start, a.length - end, b.length - end)) {
    stretch(i, ai, j, bj)
    rows.push({ l: ai + 1, r: bj + 1 })
    i = ai + 1
    j = bj + 1
  }
  stretch(i, a.length - end, j, b.length - end)
  for (let k = 0; k < end; k += 1) rows.push({ l: a.length - end + k + 1, r: b.length - end + k + 1 })
  return rows
}

/** Per side: line -> its row, for finding what stands across from it. */
export function rowsByLine(rows: readonly Row[]): Record<Side, Map<number, number>> {
  const out = { L: new Map<number, number>(), R: new Map<number, number>() }
  rows.forEach((row, i) => {
    if (row.l !== undefined) out.L.set(row.l, i)
    if (row.r !== undefined) out.R.set(row.r, i)
  })
  return out
}

/**
 * Where each side's filler rows go (line -> how many before it; `END`: after the last line), given the lines each
 * side's folds hide. A row is drawn when either side shows a line on it; a side with nothing shown there gets a filler.
 */
export function fillersOf(rows: readonly Row[], hidden: Record<Side, ReadonlySet<number>>): Record<Side, Map<number, number>> {
  const out = { L: new Map<number, number>(), R: new Map<number, number>() }
  const waiting = { L: 0, R: 0 }
  for (const row of rows) {
    const shown = { L: row.l !== undefined && !hidden.L.has(row.l), R: row.r !== undefined && !hidden.R.has(row.r) }
    if (!shown.L && !shown.R) continue
    for (const side of ['L', 'R'] as const) {
      if (!shown[side]) waiting[side] += 1
      else if (waiting[side] > 0) {
        out[side].set((side === 'L' ? row.l : row.r)!, waiting[side])
        waiting[side] = 0
      }
    }
  }
  for (const side of ['L', 'R'] as const) if (waiting[side] > 0) out[side].set(END, waiting[side])
  return out
}

/** The lines a view's folds hide (a fold keeps its first line, its last joins it). */
export function hiddenLines(view: EditorView | null): Set<number> {
  const out = new Set<number>()
  if (!view) return out
  const { doc } = view.state
  foldedRanges(view.state).between(0, doc.length, (from, to) => {
    for (let line = doc.lineAt(from).number + 1; line <= doc.lineAt(to).number; line += 1) out.add(line)
  })
  return out
}

/**
 * The two panes scroll as one, down and sideways. A pane moved to follow does not move the other back (its own scroll
 * event is recognised as the echo), so a pane that cannot go as far (narrower content) never pulls the first one back.
 * Only the way a pane moved is copied: scrolling down over a pane of short lines leaves the other where it is sideways.
 */
export function syncScroll(a: HTMLElement, b: HTMLElement): () => void {
  const echo = new Map<HTMLElement, string>()
  const at = (el: HTMLElement): string => `${el.scrollTop}:${el.scrollLeft}`
  const last = new Map([a, b].map((el) => [el, { top: el.scrollTop, left: el.scrollLeft }]))
  const follow = (from: HTMLElement, to: HTMLElement) => (): void => {
    const was = echo.get(from)
    echo.delete(from)
    const moved = last.get(from)!
    last.set(from, { top: from.scrollTop, left: from.scrollLeft })
    if (was === at(from)) return
    const before = at(to)
    if (from.scrollTop !== moved.top) to.scrollTop = from.scrollTop
    if (from.scrollLeft !== moved.left) to.scrollLeft = from.scrollLeft
    last.set(to, { top: to.scrollTop, left: to.scrollLeft })
    if (at(to) !== before) echo.set(to, at(to))
  }
  const onA = follow(a, b)
  const onB = follow(b, a)
  a.addEventListener('scroll', onA, { passive: true })
  b.addEventListener('scroll', onB, { passive: true })
  return () => { a.removeEventListener('scroll', onA); b.removeEventListener('scroll', onB) }
}
