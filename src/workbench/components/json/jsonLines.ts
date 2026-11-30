// A JSON value as the lines of a pretty-printed text, and two values aligned by key (not by text) for a side-by-side
// or merged diff. Shared by every JSON view in Penguin (the viewer and the Vault compare); nothing here renders.
// Lists are aligned by position (the first with the first). shortcut: no content matching inside lists, upgrade
// when long reordered lists need comparing.

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json }
type Obj = { [key: string]: Json }
export type Step = string | number

export interface Ln {
  depth: number
  /** The key on this line (an object's member). */
  key?: string
  open?: '{' | '['
  close?: '}' | ']'
  /** The value this line stands for: a leaf's value, or a block's whole value on its opening and closing lines. */
  node: Json
  comma: boolean
  /** `A.b[0]`, for showing and copying; `at` the same as steps, for reading and writing. */
  path: string
  at: Step[]
  /** On an opening line: how many lines sit between it and its closing line. */
  size?: number
}

const isObj = (v: Json | undefined): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
export const pathOf = (at: readonly Step[]): string => at.reduce<string>((path, step) => (typeof step === 'number' ? `${path}[${step}]` : path ? `${path}.${step}` : step), '')

export function jsonLines(v: Json, depth = 0, key?: string, comma = false, at: Step[] = []): Ln[] {
  const path = pathOf(at)
  const entries: Array<[Step, Json]> | null = isObj(v) ? Object.entries(v) : Array.isArray(v) ? v.map((x, i) => [i, x]) : null
  if (!entries || entries.length === 0) return [{ depth, key, node: v, comma, path, at }]
  const inner = entries.flatMap(([k, x], i) => jsonLines(x, depth + 1, typeof k === 'string' ? k : undefined, i < entries.length - 1, [...at, k]))
  const [open, close] = isObj(v) ? (['{', '}'] as const) : (['[', ']'] as const)
  return [{ depth, key, open, node: v, comma: false, path, at, size: inner.length }, ...inner, { depth, close, node: v, comma, path, at }]
}

/** `same`: both sides alike; `diff`: one leaf with another value; `left` / `right`: only that side has the line. */
export type Kind = 'same' | 'diff' | 'left' | 'right'
export interface Pair { kind: Kind; path: string; L?: Ln; R?: Ln; /** This side's line waits to be saved. */ pending?: 'L' | 'R' }
export type Side = 'L' | 'R'

const same = (a: Json, b: Json): boolean => JSON.stringify(a) === JSON.stringify(b)

function pairs(l: Json | undefined, r: Json | undefined, depth: number, key: string | undefined, cl: boolean, cr: boolean, at: Step[]): Pair[] {
  if (l === undefined) return jsonLines(r!, depth, key, cr, at).map((R) => ({ kind: 'right', path: R.path, R }))
  if (r === undefined) return jsonLines(l, depth, key, cl, at).map((L) => ({ kind: 'left', path: L.path, L }))
  const path = pathOf(at)
  const both = (lo: Ln, ro: Ln): Pair => ({ kind: 'same', path, L: lo, R: ro })
  if (isObj(l) && isObj(r) && (Object.keys(l).length > 0 || Object.keys(r).length > 0) && !same(l, r)) {
    const lk = Object.keys(l)
    const rk = Object.keys(r)
    const keys = [...lk, ...rk.filter((k) => !(k in l))]
    const inner = keys.flatMap((k) => pairs(l[k], r[k], depth + 1, k, lk.indexOf(k) < lk.length - 1, rk.indexOf(k) < rk.length - 1, [...at, k]))
    return [both({ depth, key, open: '{', node: l, comma: false, path, at, size: inner.filter((p) => p.L).length }, { depth, key, open: '{', node: r, comma: false, path, at, size: inner.filter((p) => p.R).length }),
      ...inner, both({ depth, close: '}', node: l, comma: cl, path, at }, { depth, close: '}', node: r, comma: cr, path, at })]
  }
  if (Array.isArray(l) && Array.isArray(r) && (l.length > 0 || r.length > 0) && !same(l, r)) {
    const inner = Array.from({ length: Math.max(l.length, r.length) }, (_, i) => pairs(l[i], r[i], depth + 1, undefined, i < l.length - 1, i < r.length - 1, [...at, i])).flat()
    return [both({ depth, key, open: '[', node: l, comma: false, path, at, size: inner.filter((p) => p.L).length }, { depth, key, open: '[', node: r, comma: false, path, at, size: inner.filter((p) => p.R).length }),
      ...inner, both({ depth, close: ']', node: l, comma: cl, path, at }, { depth, close: ']', node: r, comma: cr, path, at })]
  }
  const L = jsonLines(l, depth, key, cl, at)
  const R = jsonLines(r, depth, key, cr, at)
  if (same(l, r)) return L.map((x, i) => ({ kind: 'same', path: x.path, L: x, R: R[i] }))
  // One value against another of a different shape: both whole, each on its own side.
  if (L.length > 1 || R.length > 1) return [...L.map((x): Pair => ({ kind: 'left', path: x.path, L: x })), ...R.map((x): Pair => ({ kind: 'right', path: x.path, R: x }))]
  return [{ kind: 'diff', path, L: L[0], R: R[0] }]
}

const under = (at: readonly Step[], paths: ReadonlySet<string> | undefined): boolean => {
  if (!paths) return false
  for (let n = at.length; n > 0; n -= 1) if (paths.has(pathOf(at.slice(0, n)))) return true
  return false
}

/** Both values aligned line by line. `pending`: per side, the paths whose lines wait to be saved. */
export function alignJson(l: Json, r: Json, pending?: Partial<Record<Side, ReadonlySet<string>>>): Pair[] {
  const out = pairs(l, r, 0, undefined, false, false, [])
  if (!pending) return out
  return out.map((p) => {
    const side: Side | undefined = p.R && under(p.R.at, pending.R) ? 'R' : p.L && under(p.L.at, pending.L) ? 'L' : undefined
    return side ? { ...p, pending: side } : p
  })
}

export const differs = (p: Pair): boolean => p.kind !== 'same' || p.pending !== undefined
/** The index where each difference starts (a run of lines of one kind is one difference). */
export function hunkStarts(list: readonly Pair[]): number[] {
  const out: number[] = []
  list.forEach((p, i) => {
    const before = list[i - 1]
    if (differs(p) && (!before || !differs(before) || before.kind !== p.kind || before.pending !== p.pending)) out.push(i)
  })
  return out
}

/** Each run of lines only `has` holds (the other side a gap): where it starts, how long it is, and the whole blocks and
 *  values in it (what copying the run to the other side takes). */
export function onlyRuns(list: readonly Pair[], has: Side): Array<{ start: number; length: number; items: Array<{ at: Step[]; value: Json }> }> {
  const missing: Side = has === 'L' ? 'R' : 'L'
  const out: Array<{ start: number; length: number; items: Array<{ at: Step[]; value: Json }> }> = []
  for (let i = 0; i < list.length;) {
    if (list[i]![missing] || !list[i]![has]) { i += 1; continue }
    let j = i
    while (j < list.length && !list[j]![missing] && list[j]![has]) j += 1
    const run = list.slice(i, j).map((p) => p[has]!)
    const top = Math.min(...run.map((ln) => ln.depth))
    out.push({ start: i, length: j - i, items: run.filter((ln) => ln.depth === top && !ln.close).map((ln) => ({ at: ln.at, value: ln.node })) })
    i = j
  }
  return out
}

/** A line shown (`index` in the aligned list, each side's line number) or a fold of `gap` unchanged lines from `from`. */
export type Seg = { pair: Pair; index: number; ln: number; rn: number } | { gap: number; from: number }

/** Unchanged stretches longer than `context` lines on both ends fold into one line, unless their start is `opened`. */
export function foldSame(list: readonly Pair[], context: number | null, opened: ReadonlySet<number>): Seg[] {
  let ln = 0
  let rn = 0
  const nums = list.map((p) => ({ ln: p.L ? ++ln : ln, rn: p.R ? ++rn : rn }))
  const hot = list.map(differs)
  const near = list.map((_, i) => context === null || hot.slice(Math.max(0, i - context), i + context + 1).some(Boolean))
  const out: Seg[] = []
  for (let i = 0; i < list.length;) {
    let j = i
    while (j < list.length && !near[j]) j += 1
    if (j - i >= 3 && !opened.has(i)) { out.push({ gap: j - i, from: i }); i = j; continue }
    for (const end = Math.max(j, i + 1); i < end; i += 1) out.push({ pair: list[i]!, index: i, ...nums[i]! })
  }
  return out
}

/** Where two texts differ: [start, end) in `a`, the common start and end left out. */
export function changedSpan(a: string, b: string): [number, number] {
  let s = 0
  while (s < a.length && s < b.length && a[s] === b[s]) s += 1
  let e = 0
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e += 1
  return [s, a.length - e]
}

/** A line's text as written in the JSON, and the differing part of a changed leaf's (offsets in that text). */
export const leafText = (ln: Ln): string => (ln.open || ln.close ? '' : JSON.stringify(ln.node))
export function changedMark(p: Pair, side: Side): [number, number] | undefined {
  if (p.kind !== 'diff' || !p.L || !p.R) return undefined
  const [mine, other] = side === 'L' ? [leafText(p.L), leafText(p.R)] : [leafText(p.R), leafText(p.L)]
  const span = changedSpan(mine, other)
  return span[1] > span[0] ? span : [0, mine.length]
}

export type CopyWhat = 'key' | 'value' | 'pair' | 'path'
/** What a row copies. A value copies raw (a string without its quotes), a block as pretty JSON. */
export function copyText(ln: Ln, what: CopyWhat): string {
  const value = typeof ln.node === 'string' ? ln.node : JSON.stringify(ln.node, null, 2)
  if (what === 'key') return ln.key ?? (typeof ln.at.at(-1) === 'number' ? `[${ln.at.at(-1)}]` : '')
  if (what === 'path') return ln.path
  if (what === 'pair') return ln.key === undefined ? JSON.stringify(ln.node, null, 2) : `${JSON.stringify(ln.key)}: ${JSON.stringify(ln.node, null, 2)}`
  return value
}

export function valueAt(v: Json | undefined, at: readonly Step[]): Json | undefined {
  let here: Json | undefined = v
  for (const step of at) {
    if (typeof step === 'number' ? !Array.isArray(here) : !isObj(here)) return undefined
    here = (here as Obj & Json[])[step as never]
  }
  return here
}

/** A copy of `v` with `value` at `at`; what is missing on the way is added, nothing is removed. */
export function setAt(v: Json, at: readonly Step[], value: Json): Json {
  if (at.length === 0) return value
  const [step, ...rest] = at
  if (typeof step === 'number') {
    const list = Array.isArray(v) ? [...v] : []
    list[step] = setAt(list[step] ?? null, rest, value)
    return list
  }
  const obj: Obj = isObj(v) ? { ...v } : {}
  obj[step!] = setAt(obj[step!] ?? null, rest, value)
  return obj
}

/** Whether `after` still has every key and list item `before` had, at the same path and of the same kind (a copy only
 *  adds or replaces values; a write that would drop a key is refused). A list index past the end counts as a drop: it
 *  would leave a null hole. */
export function keepsKeys(before: Json, after: Json): boolean {
  if (isObj(before)) return isObj(after) && Object.keys(before).every((k) => k in after && keepsKeys(before[k]!, after[k]!))
  if (Array.isArray(before)) return Array.isArray(after) && after.length >= before.length && Array.from({ length: after.length }, (_, i) => i in after).every(Boolean) && before.every((x, i) => keepsKeys(x, after[i]!))
  return true
}

export type PendingEdit = { at: Step[]; value: Json }
/** Pending writes by path: a later write to a path goes last (it wins), and a whole block replaces what waited inside it. */
export function withPending(now: ReadonlyMap<string, PendingEdit>, one: PendingEdit): Map<string, PendingEdit> {
  const key = JSON.stringify(one.at)
  const inside = (at: Step[]): boolean => at.length > one.at.length && one.at.every((step, i) => step === at[i])
  const next = new Map([...now].filter(([k, v]) => k !== key && !inside(v.at)))
  return next.set(key, one)
}
