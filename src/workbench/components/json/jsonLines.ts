// A JSON value as the lines of a pretty-printed text, and two values aligned by key (not by text) for a side-by-side
// or merged diff. Shared by every JSON view in Penguin (the viewer and the Vault compare); nothing here renders.
// Lists: alike items stand across from each other (the longest run of them, by content); between two of them an object
// stands across from one alike in at least half its members wherever it is (the same entry with a value changed, also
// after an item put in or taken out before it), and the rest is paired by position when it starts at the same place on
// both sides (an item changed), else only on its side (an item put in or taken out is that item, not every one after
// it). The Vault review reads its changes (vaultJson.changes) and lines up its rows (itemNames) from here too, as the
// compare page and Argo CD's diff do, so none of them disagree.
// shortcut: an item that is not an object (a word, a number, a list) changed after an item put in or taken out before
// it reads as removed + added (nothing to match it by but its place); match such items by likeness if that is asked for.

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
/** A member the object holds itself: `o[k]` alone reads `constructor`, `toString`, ... from Object.prototype. */
const own = (o: Obj, k: string): Json | undefined => (Object.hasOwn(o, k) ? o[k] : undefined)
/** `o[k] = value`, also for a key "__proto__" (JSON.parse keeps it as a key; `=` would set the prototype instead). */
const put = (o: Obj, k: string, value: Json): void => { Object.defineProperty(o, k, { value, writable: true, enumerable: true, configurable: true }) }

/** One object's keys in the order to draw them (Rust's `beforeOrder` / `afterOrder`): `at` its steps from the root. */
export interface KeyOrder { at: Step[]; keys: string[] }
type Orders = ReadonlyMap<string, readonly string[]>
const ordersOf = (list: readonly KeyOrder[] | undefined): Orders | undefined => (list && list.length > 0 ? new Map(list.map((one) => [JSON.stringify(one.at), one.keys])) : undefined)
/** `v`'s keys in the given order when one is given for `at` and names exactly its keys, else as the object holds them. */
function keysOf(v: Obj, at: readonly Step[], orders: Orders | undefined): string[] {
  const keys = Object.keys(v)
  const given = orders?.get(JSON.stringify(at))
  return given && given.length === keys.length && given.every((k) => Object.hasOwn(v, k)) ? [...given] : keys
}
export const pathOf = (at: readonly Step[]): string => at.reduce<string>((path, step) => (typeof step === 'number' ? `${path}[${step}]` : path ? `${path}.${step}` : step), '')

/** `orders`: objects whose keys are drawn in another order than they hold them (see KeyOrder). */
export function jsonLines(v: Json, depth = 0, key?: string, comma = false, at: Step[] = [], orders?: Orders): Ln[] {
  const path = pathOf(at)
  const entries: Array<[Step, Json]> | null = isObj(v) ? keysOf(v, at, orders).map((k) => [k, v[k]!]) : Array.isArray(v) ? v.map((x, i) => [i, x]) : null
  if (!entries || entries.length === 0) return [{ depth, key, node: v, comma, path, at }]
  const inner: Ln[] = []
  // A loop, not flatMap / push(...): a list of 200,000 items stays clear of the engine's arguments limit.
  entries.forEach(([k, x], i) => { for (const ln of jsonLines(x, depth + 1, typeof k === 'string' ? k : undefined, i < entries.length - 1, [...at, k], orders)) inner.push(ln) })
  const [open, close] = isObj(v) ? (['{', '}'] as const) : (['[', ']'] as const)
  return [{ depth, key, open, node: v, comma: false, path, at, size: inner.length }, ...inner, { depth, close, node: v, comma, path, at }]
}

/** `same`: both sides alike; `diff`: one leaf with another value; `left` / `right`: only that side has the line. */
export type Kind = 'same' | 'diff' | 'left' | 'right'
export interface Pair { kind: Kind; path: string; L?: Ln; R?: Ln; /** This side's line waits to be saved. */ pending?: 'L' | 'R' }
export type Side = 'L' | 'R'

const same = (a: Json, b: Json): boolean => JSON.stringify(a) === JSON.stringify(b)

/** The shared keys in the same order on both sides, as many as can be (the longest increasing run of their places on the
 *  right). One moved on the right is left out and stands where the left has it: a key copied across, which goes last on
 *  its new side, stays where it was drawn. Of runs as long, the one ending earliest on the right. */
function inOrder(lk: readonly string[], rightAt: ReadonlyMap<string, number>): Set<string> {
  const shared = lk.filter((k) => rightAt.has(k))
  const at = shared.map((k) => rightAt.get(k)!)
  const ends: number[] = []
  const before: number[] = []
  at.forEach((x, i) => {
    let lo = 0
    let hi = ends.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (at[ends[mid]!]! < x) lo = mid + 1
      else hi = mid
    }
    before[i] = lo > 0 ? ends[lo - 1]! : -1
    ends[lo] = i
  })
  const out = new Set<string>()
  for (let i = ends.at(-1) ?? -1; i >= 0; i = before[i]!) out.add(shared[i]!)
  return out
}

/** More pairs of items than this between a list's alike ends and they are paired by position (as before matching).
 *  shortcut: alikeItems is under no other budget, and each pair compares two whole items as text, so long items of one
 *  length that differ only near their end cost their length per pair (1,000 words of 4 KB, all changed: 0.27 s a key
 *  typed, 0.2 s before matching, RECHECK-KP5 n3); share MAX_MEMBER_COMPARES, counting lengths, if such lists appear. */
const MAX_ITEM_PAIRS = 1_000_000

/** The longest run of alike items of l[from, toL) and r[from, toR), as pairs of places in order (recheck M1: two edits
 *  in one list made every item between them look changed). */
function alikeItems(l: readonly Json[], r: readonly Json[], from: number, toL: number, toR: number): Array<[number, number]> {
  const n = toL - from
  const m = toR - from
  if (n === 0 || m === 0 || n * m > MAX_ITEM_PAIRS) return []
  const a = l.slice(from, toL).map((x) => JSON.stringify(x))
  const b = r.slice(from, toR).map((x) => JSON.stringify(x))
  // run[x * (m + 1) + y]: the longest common run of a[x..] and b[y..].
  const run = new Uint32Array((n + 1) * (m + 1))
  for (let x = n - 1; x >= 0; x -= 1) for (let y = m - 1; y >= 0; y -= 1) run[x * (m + 1) + y] = a[x] === b[y] ? run[(x + 1) * (m + 1) + y + 1]! + 1 : Math.max(run[(x + 1) * (m + 1) + y]!, run[x * (m + 1) + y + 1]!)
  const out: Array<[number, number]> = []
  for (let x = 0, y = 0; x < n && y < m;) {
    if (a[x] === b[y]) { out.push([from + x, from + y]); x += 1; y += 1 }
    else if (run[(x + 1) * (m + 1) + y]! >= run[x * (m + 1) + y + 1]!) x += 1
    else y += 1
  }
  return out
}

/** Member compares (each pair of items walks the left one's members, at least one: the n×m table is filled even for
 *  words or `{}`) for one whole alignment, all its lists and gaps together, counting only those with an object on both
 *  sides (no table is built for the rest); a list or gap that needs more than is left is paired by position, as before
 *  matching. 1,000 entries of 20 members, all changed, cost 0.4 s a key typed (RECHECK-KP2 S1); counted per list, 10 lists
 *  of 400 entries 0.27 s (RECHECK-KP3 SF1); words not counted, 25 lists of 999 words and an entry 0.3 s (RECHECK-KP4 SF1);
 *  word-only gaps counted, one list of 1,000 words replaced spent it all (RECHECK-KP5 SF1). shortcut: past it, in the lists
 *  met after it ran out (and in one list alone of 250 wide entries, RECHECK-KP3 n3, or of about 1,000 items, words
 *  included, the same edge as MAX_ITEM_PAIRS), an entry changed after one put in before it reads as removed + added; and a
 *  long value counts as one member however long it is, whether many entries share it (700 entries sharing one 4 KB value:
 *  0.1 s a key typed, RECHECK-KP4 n2) or two values are alike up to their end (1,000 entries of one 4 KB note changed in
 *  its last characters: 0.37 s a key typed, 1.4 s to open, RECHECK-KP5 n4); count value lengths if such secrets appear,
 *  raise it if typing allows. */
const MAX_MEMBER_COMPARES = 1_000_000
/** What is left of it in the alignment being worked out: alignJson fills it, and JS runs one alignment at a time. */
let comparesLeft = MAX_MEMBER_COMPARES
/** The alignment's options, set by alignJson the same way. */
let byIndex = false
let ordersL: Orders | undefined
let ordersR: Orders | undefined
const append = (to: Pair[], more: readonly Pair[]): void => { for (const p of more) to.push(p) }

/** The objects of l[i0, i1) and r[j0, j1) that stand across from each other, in order: alike in at least half the
 *  members of the larger one, the most of what they share kept (a member counts as long as its value is written, so a
 *  shared name outweighs a shared port: recheck K2, an entry whose port changed after one put in before it). */
function alikeObjects(l: readonly Json[], r: readonly Json[], i0: number, i1: number, j0: number, j1: number): Array<[number, number]> {
  const n = i1 - i0
  const m = j1 - j0
  // No object on one side: no table is built, so nothing is spent (RECHECK-KP5 SF1).
  if (n === 0 || m === 0 || n * m > MAX_ITEM_PAIRS || !l.slice(i0, i1).some(isObj) || !r.slice(j0, j1).some(isObj)) return []
  let compares = 0
  for (const v of l.slice(i0, i1)) compares += Math.max(1, isObj(v) ? Object.keys(v).length : 0) * m
  if (compares > comparesLeft) return []
  comparesLeft -= compares
  const members = (v: Json | undefined): Map<string, string> | null => (isObj(v) ? new Map(Object.entries(v).map(([k, x]) => [k, JSON.stringify(x)])) : null)
  const a = l.slice(i0, i1).map(members)
  const b = r.slice(j0, j1).map(members)
  const weight = new Uint32Array(n * m)
  for (let x = 0; x < n; x += 1) for (let y = 0; y < m; y += 1) {
    const [p, q] = [a[x], b[y]]
    if (!p || !q) continue
    let shared = 0
    let written = 0
    for (const [k, v] of p) if (q.get(k) === v) { shared += 1; written += k.length + v.length }
    if (shared > 0 && shared * 2 >= Math.max(p.size, q.size)) weight[x * m + y] = written
  }
  // most[x * (m + 1) + y]: the most weight of pairs in order among a[x..] and b[y..].
  const most = new Float64Array((n + 1) * (m + 1))
  for (let x = n - 1; x >= 0; x -= 1) for (let y = m - 1; y >= 0; y -= 1) {
    const w = weight[x * m + y]!
    most[x * (m + 1) + y] = Math.max(most[(x + 1) * (m + 1) + y]!, most[x * (m + 1) + y + 1]!, w > 0 ? w + most[(x + 1) * (m + 1) + y + 1]! : 0)
  }
  const out: Array<[number, number]> = []
  for (let x = 0, y = 0; x < n && y < m;) {
    const w = weight[x * m + y]!
    if (w > 0 && most[x * (m + 1) + y] === w + most[(x + 1) * (m + 1) + y + 1]!) { out.push([i0 + x, j0 + y]); x += 1; y += 1 }
    else if (most[(x + 1) * (m + 1) + y]! >= most[x * (m + 1) + y + 1]!) x += 1
    else y += 1
  }
  return out
}

/** `at` the left's place, `atR` the right's (not the same inside a list's item that stands across from one at another place). */
function pairs(l: Json | undefined, r: Json | undefined, depth: number, key: string | undefined, cl: boolean, cr: boolean, at: Step[], atR: Step[] = at): Pair[] {
  if (l === undefined) return jsonLines(r!, depth, key, cr, atR, ordersR).map((R) => ({ kind: 'right', path: R.path, R }))
  if (r === undefined) return jsonLines(l, depth, key, cl, at, ordersL).map((L) => ({ kind: 'left', path: L.path, L }))
  const path = pathOf(at)
  const pathR = atR === at ? path : pathOf(atR)
  const both = (lo: Ln, ro: Ln): Pair => ({ kind: 'same', path, L: lo, R: ro })
  if (isObj(l) && isObj(r) && (Object.keys(l).length > 0 || Object.keys(r).length > 0) && !same(l, r)) {
    const lk = keysOf(l, at, ordersL)
    const rk = keysOf(r, atR, ordersR)
    // Each side's lines in its own order (owner, 2026-12-07): the left's keys as they are, and a key only the right has
    // where the right has it, after the shared key before it (and after what only the left has there).
    const keys: string[] = []
    const rightAt = new Map(rk.map((k, i) => [k, i]))
    const anchors = inOrder(lk, rightAt)
    let j = 0
    const rightOnlyBefore = (end: number): void => {
      for (; j < end; j += 1) if (!Object.hasOwn(l, rk[j]!)) keys.push(rk[j]!)
    }
    for (const k of lk) {
      if (anchors.has(k)) { const there = rightAt.get(k)!; rightOnlyBefore(there); j = there + 1 }
      keys.push(k)
    }
    rightOnlyBefore(rk.length)
    // Not lk.indexOf(k) per key: a new secret of 30,000 keys took 0.4 s on every key typed (recheck S2).
    const [lastL, lastR] = [lk.at(-1), rk.at(-1)]
    // One array when both places are one (nearly always): its path is written once.
    const inner: Pair[] = []
    for (const k of keys) { const here = [...at, k]; append(inner, pairs(own(l, k), own(r, k), depth + 1, k, k !== lastL, k !== lastR, here, atR === at ? here : [...atR, k])) }
    return [both({ depth, key, open: '{', node: l, comma: false, path, at, size: inner.filter((p) => p.L).length }, { depth, key, open: '{', node: r, comma: false, path: pathR, at: atR, size: inner.filter((p) => p.R).length }),
      ...inner, both({ depth, close: '}', node: l, comma: cl, path, at }, { depth, close: '}', node: r, comma: cr, path: pathR, at: atR })]
  }
  if (Array.isArray(l) && Array.isArray(r) && (l.length > 0 || r.length > 0) && !same(l, r)) {
    let head = 0
    while (head < l.length && head < r.length && same(l[head]!, r[head]!)) head += 1
    let tail = 0
    while (tail < l.length - head && tail < r.length - head && same(l[l.length - 1 - tail]!, r[r.length - 1 - tail]!)) tail += 1
    const inner: Pair[] = []
    // Item li of the left (if any) across from item ri of the right (if any), each at its own place.
    const item = (li: number | undefined, ri: number | undefined): void => {
      const here = [...at, li ?? ri!]
      append(inner, pairs(li === undefined ? undefined : l[li], ri === undefined ? undefined : r[ri], depth + 1, undefined, li !== undefined && li < l.length - 1, ri !== undefined && ri < r.length - 1, here, atR === at && (li ?? ri) === (ri ?? li) ? here : [...atR, ri ?? li!]))
    }
    // An alike item: each side at its own place.
    const alike = (li: number, ri: number): void => {
      const R = jsonLines(r[ri]!, depth + 1, undefined, ri < r.length - 1, [...atR, ri], ordersR)
      jsonLines(l[li]!, depth + 1, undefined, li < l.length - 1, [...at, li], ordersL).forEach((x, n) => inner.push({ kind: 'same', path: x.path, L: x, R: R[n] }))
    }
    // By position where it starts at one place on both sides, else each side alone, the right's first (a left-only value
    // just before a right-only one at its place is one that changed kind, kindChanges).
    const byPlace = (i0: number, i1: number, j0: number, j1: number): void => {
      if (i0 === j0) for (let i = i0; i < Math.max(i1, j1); i += 1) item(i < i1 ? i : undefined, i < j1 ? i : undefined)
      else {
        for (let j = j0; j < j1; j += 1) item(undefined, j)
        for (let i = i0; i < i1; i += 1) item(i, undefined)
      }
    }
    // What lies between two alike items: alike objects across from each other first, then the rest by position.
    const between = (i0: number, i1: number, j0: number, j1: number): void => {
      let [i, j] = [i0, j0]
      for (const [li, ri] of alikeObjects(l, r, i0, i1, j0, j1)) {
        byPlace(i, li, j, ri)
        item(li, ri)
        i = li + 1
        j = ri + 1
      }
      byPlace(i, i1, j, j1)
    }
    if (byIndex) byPlace(0, l.length, 0, r.length)
    else {
      for (let i = 0; i < head; i += 1) alike(i, i)
      let nextL = head
      let nextR = head
      for (const [li, ri] of alikeItems(l, r, head, l.length - tail, r.length - tail)) {
        between(nextL, li, nextR, ri)
        alike(li, ri)
        nextL = li + 1
        nextR = ri + 1
      }
      between(nextL, l.length - tail, nextR, r.length - tail)
      for (let k = tail; k > 0; k -= 1) alike(l.length - k, r.length - k)
    }
    return [both({ depth, key, open: '[', node: l, comma: false, path, at, size: inner.filter((p) => p.L).length }, { depth, key, open: '[', node: r, comma: false, path: pathR, at: atR, size: inner.filter((p) => p.R).length }),
      ...inner, both({ depth, close: ']', node: l, comma: cl, path, at }, { depth, close: ']', node: r, comma: cr, path: pathR, at: atR })]
  }
  const L = jsonLines(l, depth, key, cl, at, ordersL)
  const R = jsonLines(r, depth, key, cr, atR, ordersR)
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

/** How alignJson lines up: `byIndex`, list items by their place only (a patch changes items in place or appends, so
 *  nothing is matched by content); `order`, per side the objects whose keys are drawn in another order (KeyOrder). */
export interface AlignOptions { byIndex?: boolean; order?: Partial<Record<Side, readonly KeyOrder[]>> }

/** Both values aligned line by line. `pending`: per side, the paths whose lines wait to be saved. */
export function alignJson(l: Json, r: Json, pending?: Partial<Record<Side, ReadonlySet<string>>>, options: AlignOptions = {}): Pair[] {
  comparesLeft = MAX_MEMBER_COMPARES
  byIndex = options.byIndex ?? false
  ordersL = ordersOf(options.order?.L)
  ordersR = ordersOf(options.order?.R)
  let out: Pair[]
  try { out = pairs(l, r, 0, undefined, false, false, []) } finally { byIndex = false; ordersL = undefined; ordersR = undefined }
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
    // Not Math.min(...run): a new secret's review is one run of every line, past the arguments limit when very long.
    const top = run.reduce((min, ln) => Math.min(min, ln.depth), Infinity)
    out.push({ start: i, length: j - i, items: run.filter((ln) => ln.depth === top && !ln.close).map((ln) => ({ at: ln.at, value: ln.node })) })
    i = j
  }
  return out
}

/** The values that changed kind (another type of value at one path, `pairs`): drawn as the old value's lines and right
 *  after them the new one's, so a left-only run that ends where a right-only run starts, of one key or list place
 *  (inside an item that stands across from one at another place the two paths differ by that item's place). Their
 *  `at`s, the left's and the right's. */
export function kindChanges(list: readonly Pair[]): Set<string> {
  const ends = new Map(onlyRuns(list, 'L').map((run) => [run.start + run.length, run.items.at(-1)]))
  return new Set(onlyRuns(list, 'R').flatMap((run) => {
    const [left, right] = [ends.get(run.start), run.items[0]]
    return left && right && left.at.length === right.at.length && left.at.at(-1) === right.at.at(-1) ? [JSON.stringify(left.at), JSON.stringify(right.at)] : []
  }))
}

/** Paths of one side in the other side's places: a list's item may stand across from one at another place (pairs), and
 *  so does all inside it. `R(at)`: a left path where the right has it, `L(at)` the other way; the steps past the deepest
 *  such block are kept (a value only one side has keeps its own last step). Null when every item stands at its place. */
export function across(list: readonly Pair[]): Record<Side, (at: readonly Step[]) => Step[]> | null {
  const moved = { L: new Map<string, Step[]>(), R: new Map<string, Step[]>() }
  for (const p of list) {
    // One array when both places are one (pairs): most blocks need no string.
    if (!p.L?.open || !p.R || p.L.at === p.R.at) continue
    const [l, r] = [JSON.stringify(p.L.at), JSON.stringify(p.R.at)]
    if (l !== r) { moved.R.set(l, p.R.at); moved.L.set(r, p.L.at) }
  }
  if (moved.R.size === 0) return null
  const via = (map: ReadonlyMap<string, Step[]>) => (at: readonly Step[]): Step[] => {
    for (let n = at.length; n > 0; n -= 1) {
      const there = map.get(JSON.stringify(at.slice(0, n)))
      if (there) return [...there, ...at.slice(n)]
    }
    return [...at]
  }
  return { L: via(moved.L), R: via(moved.R) }
}

const holdsBlockItems = (v: Json): boolean => (Array.isArray(v) ? v.some((x) => typeof x === 'object' && x !== null) : isObj(v) && Object.values(v).some(holdsBlockItems))

/** Each list item that is a block, by its 1-based line on each side (lines one for one with jsonLines, so with the text
 *  `JSON.stringify(v, null, 2)`): one name for two items alignJson stands across from each other, one of its own for an
 *  item alone. A side-by-side view of the two texts lines its rows up by it (sideBySide.alignLines), so they pair as the
 *  diff does (recheck K2: identical entries stood across from the wrong ones, identical lines tinted). */
export function itemNames(l: Json, r: Json): Record<Side, Map<number, string>> {
  const out = { L: new Map<number, string>(), R: new Map<number, string>() }
  // No such item: nothing to align (a 30,000-key secret's review opens without a second alignment).
  if (!holdsBlockItems(l) && !holdsBlockItems(r)) return out
  const list = alignJson(l, r)
  let lineR: Map<string, number> | undefined
  let left = 0
  list.forEach((p, k) => {
    if (p.L) left += 1
    const ln = p.L ?? p.R!
    if (!ln.open || typeof ln.at.at(-1) !== 'number') return
    if (p.L) out.L.set(left, p.R ? `=${k}` : `L${k}`)
    if (!p.R) return
    // The right's lines are drawn in its own order but listed in the left's (a key moved): its line by its path.
    lineR ??= new Map(jsonLines(r).flatMap((one, i): Array<[string, number]> => (one.close ? [] : [[JSON.stringify(one.at), i + 1]])))
    out.R.set(lineR.get(JSON.stringify(p.R.at))!, p.L ? `=${k}` : `R${k}`)
  })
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
    here = typeof step === 'number' ? (here as Json[])[step] : own(here as Obj, step)
  }
  return here
}

/** A copy of `v` with `value` at `at`; what is missing on the way is added, nothing is removed. `like` (the compare's
 *  other side): a key new to its object goes after the nearest key before it there that the object has too (first when
 *  none), so a value copied across stands where it stood and both sides still number in order; without it, last. */
export function setAt(v: Json, at: readonly Step[], value: Json, like?: Json): Json {
  if (at.length === 0) return value
  const [step, ...rest] = at
  if (typeof step === 'number') {
    const list = Array.isArray(v) ? [...v] : []
    list[step] = setAt(list[step] ?? null, rest, value, Array.isArray(like) ? like[step] : undefined)
    return list
  }
  const obj: Obj = isObj(v) ? { ...v } : {}
  const next = setAt(own(obj, step!) ?? null, rest, value, isObj(like) ? own(like, step!) : undefined)
  const theirs = isObj(like) ? Object.keys(like) : []
  if (Object.hasOwn(obj, step!) || !theirs.includes(step!)) {
    put(obj, step!, next)
    return obj
  }
  const before = theirs.slice(0, theirs.indexOf(step!)).reverse().find((k) => Object.hasOwn(obj, k))
  const entries = Object.entries(obj)
  entries.splice(before === undefined ? 0 : entries.findIndex(([k]) => k === before) + 1, 0, [step!, next])
  return Object.fromEntries(entries)
}

/** setAt for many writes in a row: each object or list on the way is copied once (remembered in `owned`) and then
 *  written in place, so a run of writes into a 30,000-key secret copies it once, not once per write. Never writes into a
 *  block it did not copy. */
export function setAtOwned(v: Json, at: readonly Step[], value: Json, owned: WeakSet<object>): Json {
  if (at.length === 0) return value
  const [step, ...rest] = at
  if (typeof step === 'number') {
    const list = Array.isArray(v) ? (owned.has(v) ? v : [...v]) : []
    owned.add(list)
    list[step] = setAtOwned(list[step] ?? null, rest, value, owned)
    return list
  }
  const obj: Obj = isObj(v) ? (owned.has(v) ? v : { ...v }) : {}
  owned.add(obj)
  put(obj, step!, setAtOwned(own(obj, step!) ?? null, rest, value, owned))
  return obj
}

/** `one` copied from the other side into `to`: a list item that side alone has (`lone`: the paths of the lines only it
 *  has), where `to`'s list goes on past its place, is put in there, the whole list written, so the item standing there
 *  is not written over (lists line up their alike items, `pairs`). A line inside such an item puts in an item of only
 *  that line. Anything else as it is. shortcut: one item copied alone from the middle of several goes in at its own
 *  place; a run of them copied together lands exactly. */
export function putIn(to: Json, one: PendingEdit, lone: ReadonlySet<string>): PendingEdit {
  for (let n = 1; n <= one.at.length; n += 1) {
    const i = one.at[n - 1]
    const list = valueAt(to, one.at.slice(0, n - 1))
    if (typeof i === 'number' && Array.isArray(list) && i < list.length && lone.has(JSON.stringify(one.at.slice(0, n)))) {
      return { at: one.at.slice(0, n - 1), value: [...list.slice(0, i), setAt(null, one.at.slice(n), one.value), ...list.slice(i)] }
    }
  }
  return one
}

/** Whether `after` still has every key and list item `before` had, at the same path and of the same kind (a copy only
 *  adds or replaces values; a write that would drop a key is refused). A list index past the end counts as a drop: it
 *  would leave a null hole. */
export function keepsKeys(before: Json, after: Json): boolean {
  if (isObj(before)) return isObj(after) && Object.keys(before).every((k) => Object.hasOwn(after, k) && keepsKeys(before[k]!, after[k]!))
  if (Array.isArray(before)) return Array.isArray(after) && after.length >= before.length && Array.from({ length: after.length }, (_, i) => i in after).every(Boolean) && before.every((x, i) => keepsKeys(x, after[i]!))
  return true
}

export type PendingEdit = { at: Step[]; value: Json }
/** Pending writes by path: a later write to a path goes last (it wins), and a whole block replaces what waited inside it. */
function addPending(next: Map<string, PendingEdit>, one: PendingEdit): Map<string, PendingEdit> {
  const key = JSON.stringify(one.at)
  const inside = (at: Step[]): boolean => at.length > one.at.length && one.at.every((step, i) => step === at[i])
  for (const [k, v] of next) if (k === key || inside(v.at)) next.delete(k)
  return next.set(key, one)
}
export const withPending = (now: ReadonlyMap<string, PendingEdit>, one: PendingEdit): Map<string, PendingEdit> => addPending(new Map(now), one)
/** withPending of each in turn, the map copied once. shortcut: each still scans what waits (a 30,000-key copy-all: 4.5e8
 *  short compares); index the waiting paths by their prefixes if copies that big appear. */
export const withPendingAll = (now: ReadonlyMap<string, PendingEdit>, list: readonly PendingEdit[]): Map<string, PendingEdit> => list.reduce(addPending, new Map(now))
