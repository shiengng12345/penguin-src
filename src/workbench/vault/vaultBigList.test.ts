// A list of entries where every entry changed (a bulk port change): a key typed in the Edit sheet and the review opening
// stay as quick as before entries were matched (RECHECK-KP2 S1: 1,000 entries of 20 members took 0.4 s a key typed and
// 1.5 s to open the review, against 34 ms and 91 ms before), also when the work is spread over many lists or gaps (RECHECK-KP3
// SF1: the budget counted per list), and when the lists hold words (RECHECK-KP4 SF1). Fake values only.
import { expect, it } from 'vitest'
import { itemNames, type Json } from '../components/json/jsonLines'
import { changes, diffMarks, fieldDiff } from './vaultJson'

const entry = (i: number, port: number, members = 20) => ({ name: `svc${i}`, host: `svc${i}.example.net`, port, ...Object.fromEntries(Array.from({ length: members - 3 }, (_, k) => [`opt${k}`, `value-${k}`])) })
/** The middle of 3 runs, after one to warm up, in ms. */
const median = (f: () => unknown): number => {
  f()
  return [0, 1, 2].map(() => { const started = performance.now(); f(); return performance.now() - started }).sort((a, b) => a - b)[1]!
}

it('1,000 entries of 20 members, every one changed: a key typed and the review opened cost about what pairing by place costs, each entry changed in its place', () => {
  const before = { B: Array.from({ length: 1000 }, (_, i) => entry(i, 1)) }
  const after = { B: Array.from({ length: 1000 }, (_, i) => entry(i, 2)) }
  // The same list with one entry put in first: too long to match (past MAX_ITEM_PAIRS), so it is paired by place, as all
  // lists were before matching. Timed in the same run, it takes the machine's speed out of the comparison.
  const byPlace = { B: [entry(-1, 2), ...after.B] }
  // What each key typed works out (VaultPane's EditSecret), and what the review does as it opens (VaultReview, side by side).
  const typing = (to: typeof after) => median(() => fieldDiff(before, to))
  const opening = (to: typeof after) => median(() => { changes(before, to); diffMarks(before, to); itemNames(before as Json, to as Json) })
  const [typed, typedByPlace, opened, openedByPlace] = [typing(after), typing(byPlace), opening(after), opening(byPlace)]
  // Measured in node: 23 / 17 ms a key and 105 / 77 ms to open; before the fix 398 / 23 ms and 1,362 / 101 ms (13-17 times).
  expect(typed, `${typed.toFixed(0)} ms a key typed, ${typedByPlace.toFixed(0)} ms paired by place`).toBeLessThan(3 * typedByPlace)
  expect(opened, `${opened.toFixed(0)} ms to open the review, ${openedByPlace.toFixed(0)} ms paired by place`).toBeLessThan(3 * openedByPlace)
  // Paired by place, as before matching: each entry's port is the one change in it.
  expect(fieldDiff(before, after)).toEqual({ changed: before.B.map((_, i) => `B[${i}].port`), added: [], removed: [] })
})

type Fields = Record<string, unknown>
/** A key typed and the review opened (ms) on `before` → `after`; on `twin`, the same entries all paired by place; and on
 *  `one`, the first list or gap alone, matched: all timed in the same run, which takes the machine's speed out. Matching
 *  is paid once per review, so what `before` → `after` costs over pairing by place must stay under a few times `one`
 *  (with a budget per list or gap it was ten times: 10 lists 266 ms a key, 950 ms to open, against 60 / 164 ms before
 *  matching; a list in gaps 485 / 1,464 against 167 / 520 ms, node, RECHECK-KP3 SF1). Not a plain ratio to `twin`: one
 *  list matched costs about as much as all ten paired by place (in jsdom 47 against 21 ms a key, with this fix). */
const paidOnce = (before: Fields, after: Fields, twin: [Fields, Fields], one: [Fields, Fields]): void => {
  const typing = (b: Fields, a: Fields) => median(() => fieldDiff(b, a))
  const opening = (b: Fields, a: Fields) => median(() => { changes(b, a); diffMarks(b, a); itemNames(b as Json, a as Json) })
  for (const [what, time] of [['a key typed', typing], ['to open the review', opening]] as const) {
    const [now, byPlace, alone] = [time(before, after), time(...twin), time(...one)]
    expect(now - byPlace, `${now.toFixed(0)} ms ${what}, ${byPlace.toFixed(0)} ms paired by place, ${alone.toFixed(0)} ms the first alone`).toBeLessThan(3 * alone)
  }
}

it('10 lists of 400 entries, every one changed: the first list is matched, the rest paired by place, and matching is paid once', { timeout: 60_000 }, () => {
  const lists = (port: number, first: unknown[] = []) => Object.fromEntries(Array.from({ length: 10 }, (_, j) => [`L${j}`, [...first, ...Array.from({ length: 400 }, (_, i) => entry(i, port, 6))]]))
  const [before, after] = [lists(1), lists(2)]
  // The same 4,000 entries in one list: too long to match (past MAX_ITEM_PAIRS), so paired by place.
  const all = (fields: Fields) => ({ B: Object.values(fields).flat() })
  paidOnce(before, after, [all(before), all(after)], [{ L0: before.L0 }, { L0: after.L0 }])
  // One entry put in first in each list: the first list is matched (each entry's port changed, the new one added), the
  // budget is then spent, so the last is paired by place (each entry against the one before it: name, host and port).
  const diff = fieldDiff(before, lists(2, [entry(-1, 2, 6)]))
  const of = (list: string[], name: string) => list.filter((path) => path.startsWith(`${name}[`)).length
  expect([of(diff.changed, 'L0'), of(diff.added, 'L0'), of(diff.changed, 'L9'), of(diff.added, 'L9'), diff.removed.length]).toEqual([400, 1, 1200, 1, 0])
})

it('1,000 entries of 100 members in gaps between every 100th, unchanged: matching is paid once', { timeout: 60_000 }, () => {
  const before = { B: Array.from({ length: 1000 }, (_, i) => entry(i, 1, 100)) }
  const after = { B: before.B.map((one, i) => (i % 100 === 0 ? one : { ...one, port: 2 })) }
  // The same list with every entry changed: one gap of 1,000, past the budget, so paired by place.
  const first = (list: typeof before.B) => ({ B: list.slice(1, 100) })
  paidOnce(before, after, [before, { B: before.B.map((one) => ({ ...one, port: 2 })) }], [first(before.B), first(after.B)])
  expect(fieldDiff(before, after).changed).toHaveLength(990)
})

it('10 lists of 990 words with an entry first, an entry put in first and every word changed: the first list is matched, the last paired by place (each word counts in the budget)', () => {
  // Words fill the same n×m table as entries do, so they count (RECHECK-KP4 SF1: counting only members, 25 such lists
  // took 0.3 s a key typed, against 88 ms before matching). No timing: which lists the budget reaches is the rule.
  const lists = (port: number, word: string, first: unknown[] = []) => Object.fromEntries(Array.from({ length: 10 }, (_, j) => [`L${j}`, [...first, entry(0, port, 6), ...Array.from({ length: 990 }, (_, i) => `${word}${i}`)]]))
  const diff = fieldDiff(lists(1, 'old-'), lists(2, 'new-', [entry(-1, 2, 6)]))
  const of = (list: string[], name: string) => list.filter((path) => path.startsWith(`${name}[`))
  // The first list: its entry stands across from its old self (port changed), the new one and the words added, the old
  // words removed. The budget is then spent, so the last is paired by place: the new entry against the old one (name,
  // host, port), each word against the one before it, the last one added.
  expect(of(diff.changed, 'L0')).toEqual(['L0[1].port'])
  expect([of(diff.added, 'L0').length, of(diff.removed, 'L0').length, of(diff.changed, 'L9').length, of(diff.added, 'L9'), of(diff.removed, 'L9').length]).toEqual([991, 990, 993, ['L9[991]'], 0])
  expect(of(diff.changed, 'L9').slice(0, 3)).toEqual(['L9[0].name', 'L9[0].host', 'L9[0].port'])
})

it('a list of 1,000 words all replaced, then entries with one put in first: the entries are still matched (a gap of words only spends none of the budget)', () => {
  // RECHECK-KP5 SF1: counted before the "no object on one side" exit, the words spent the whole budget and built nothing,
  // so the entries after them were paired by place (one entry put in read as every entry renamed). No timing.
  const words = (w: string) => Array.from({ length: 1000 }, (_, i) => `${w}${i}.example.net`)
  const B = (port: number, first: unknown[] = []) => [...first, ...Array.from({ length: 10 }, (_, i) => entry(i, port, 3))]
  const diff = fieldDiff({ A: words('old-'), B: B(1) }, { A: words('new-'), B: B(2, [entry(-1, 2, 3)]) })
  const of = (list: string[]) => list.filter((path) => path.startsWith('B['))
  expect([of(diff.changed), of(diff.added), of(diff.removed)]).toEqual([Array.from({ length: 10 }, (_, i) => `B[${i + 1}].port`), ['B[0]'], []])
})
