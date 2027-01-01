import { describe, expect, it } from 'vitest'

import { across, alignJson, changedSpan, copyText, foldSame, hunkStarts, itemNames, jsonLines, keepsKeys, kindChanges, onlyRuns, putIn, setAt, valueAt, withPending, type Json } from './jsonLines'

const LEFT: Json = {
  DB_HOST: 'pg-left.example.invalid',
  PORT: 5432,
  SIGNING: { verify: { requesters: { jackpot: { keys: ['abc111def'] }, fpms: { enforce: false, keys: ['k1'] } } } },
  SMS: 'demo-sms',
}
const RIGHT: Json = {
  DB_HOST: 'pg-right.example.invalid',
  PORT: 5432,
  SIGNING: { verify: { requesters: { jackpot: { keys: ['abc222def'] } } } },
  LEGACY: 'old',
}

describe('jsonLines', () => {
  it('lays a JSON value out one line per key, with paths, commas and the size of every block', () => {
    const lines = jsonLines({ A: { b: [1, 2] }, C: 'x' })
    expect(lines.map((ln) => [ln.depth, ln.key ?? null, ln.open ?? ln.close ?? JSON.stringify(ln.node), ln.path, ln.comma])).toEqual([
      [0, null, '{', '', false],
      [1, 'A', '{', 'A', false],
      [2, 'b', '[', 'A.b', false],
      [3, null, '1', 'A.b[0]', true],
      [3, null, '2', 'A.b[1]', false],
      [2, null, ']', 'A.b', false],
      [1, null, '}', 'A', true],
      [1, 'C', '"x"', 'C', false],
      [0, null, '}', '', false],
    ])
    expect(lines[1]!.size).toBe(4)
    expect(lines[1]!.at).toEqual(['A'])
    expect(lines[3]!.at).toEqual(['A', 'b', 0])
  })
})

describe('alignJson', () => {
  const pairs = alignJson(LEFT, RIGHT)
  const of = (path: string) => pairs.filter((p) => p.path === path)

  it('aligns by key, not by text: a block only one side has stays whole, a changed leaf is one changed line', () => {
    expect(of('DB_HOST').map((p) => p.kind)).toEqual(['diff'])
    expect(of('PORT').map((p) => p.kind)).toEqual(['same'])
    const fpms = pairs.filter((p) => p.path.startsWith('SIGNING.verify.requesters.fpms'))
    expect(fpms.every((p) => p.kind === 'left' && p.L && !p.R)).toBe(true)
    expect(fpms).toHaveLength(6)
    expect(of('SIGNING.verify.requesters.jackpot.keys[0]').map((p) => p.kind)).toEqual(['diff'])
    expect(of('SMS').map((p) => p.kind)).toEqual(['left'])
    expect(of('LEGACY').map((p) => p.kind)).toEqual(['right'])
    // Each side's keys keep their order; what only the right has stands where the right has it (here after SIGNING,
    // and after what only the left has there).
    expect(pairs.filter((p) => p.L?.depth === 1 || p.R?.depth === 1).filter((p) => p.L?.key ?? p.R?.key).map((p) => p.L?.key ?? p.R?.key)).toEqual(['DB_HOST', 'PORT', 'SIGNING', 'SMS', 'LEGACY'])
  })

  it('puts a key only the right has at its own place, so each side\'s lines keep their own order (owner, 2026-12-07)', () => {
    const keys = (l: Json, r: Json) => alignJson(l, r).filter((p) => (p.L ?? p.R)!.depth === 1 && !(p.L ?? p.R)!.close).map((p) => p.L?.key ?? p.R?.key)
    expect(keys({ A: 1, B: 2, C: 3 }, { A: 1, NEW: 9, B: 2, C: 4 })).toEqual(['A', 'NEW', 'B', 'C'])
    expect(keys({ A: 1, B: 2 }, { NEW: 9, A: 1, B: 2 })).toEqual(['NEW', 'A', 'B'])
    // Where the left lacks one there too: the left's first, then the right's.
    expect(keys({ A: 1, OLD: 0, B: 2 }, { A: 1, NEW: 9, B: 2 })).toEqual(['A', 'OLD', 'NEW', 'B'])
    // Keys moved on the right: one only the right has stays by the shared key before it.
    expect(keys({ A: 1, B: 2, C: 3, D: 4 }, { B: 2, A: 1, X: 0, C: 3, D: 4 })).toEqual(['A', 'B', 'X', 'C', 'D'])
    // A key copied across goes last on its new side and is still drawn where it was: nothing else moves.
    expect(keys({ H: 1, S: 2, N: { k: 1 } }, { H: 0, N: { k: 1 }, L: 3, S: 2 })).toEqual(['H', 'S', 'N', 'L'])
    expect(keys({ A: 1, X: 2, Y: 3, B: 4 }, { A: 1, B: 4, R: 5, Y: 3, X: 2 })).toEqual(['A', 'X', 'Y', 'B', 'R'])
    // Inside a block too; each side's lines then number in order down the page.
    const nested = alignJson({ S: { a: 1, b: 2 } }, { S: { a: 1, n: 0, b: 3 } })
    expect(nested.filter((p) => (p.L ?? p.R)!.depth === 2).map((p) => p.L?.key ?? p.R?.key)).toEqual(['a', 'n', 'b'])
    const numbered = (side: 'L' | 'R') => { const lines = jsonLines(side === 'L' ? { S: { a: 1, b: 2 } } : { S: { a: 1, n: 0, b: 3 } }).map((ln) => JSON.stringify([ln.at, !!ln.close])); return nested.filter((p) => p[side]).map((p) => lines.indexOf(JSON.stringify([p[side]!.at, !!p[side]!.close])) + 1) }
    expect(numbered('R')).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(numbered('L')).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('keeps each side\'s own commas', () => {
    expect(of('SMS')[0]!.L!.comma).toBe(false)
    expect(pairs.find((p) => p.path === 'SIGNING' && p.L?.close)!.R!.comma).toBe(true)
  })

  it('lines up a list\'s alike ends, so an item put in or taken out is that item alone, each side numbered by its own places', () => {
    const items = (l: Json, r: Json) => alignJson({ L: l }, { L: r }).filter((p) => (p.L ?? p.R)!.depth === 2).map((p) => [p.kind, p.L?.path ?? null, p.R?.path ?? null])
    expect(items(['a', 'b'], ['a', 'b', 'c'])).toEqual([['same', 'L[0]', 'L[0]'], ['same', 'L[1]', 'L[1]'], ['right', null, 'L[2]']])
    expect(items(['a', 'b', 'c'], ['a', 'x', 'b', 'c'])).toEqual([['same', 'L[0]', 'L[0]'], ['right', null, 'L[1]'], ['same', 'L[1]', 'L[2]'], ['same', 'L[2]', 'L[3]']])
    expect(items(['a', 'b', 'c'], ['a', 'c'])).toEqual([['same', 'L[0]', 'L[0]'], ['left', 'L[1]', null], ['same', 'L[2]', 'L[1]']])
    expect(items(['a', 'b', 'c'], ['a', 'x', 'c'])).toEqual([['same', 'L[0]', 'L[0]'], ['diff', 'L[1]', 'L[1]'], ['same', 'L[2]', 'L[2]']])
    // Each side's lines still in its own order, with its own commas.
    const pairs = alignJson({ L: ['a', 'b'] }, { L: ['x', 'a', 'b'] })
    expect(pairs.filter((p) => p.R).map((p) => p.R!.comma)).toEqual([false, false, true, true, false, false, false])
  })

  it('matches a list\'s alike items by content, so two edits in one list are those two items alone (recheck M1)', () => {
    const items = (l: Json, r: Json) => alignJson({ L: l }, { L: r }).filter((p) => (p.L ?? p.R)!.depth === 2).map((p) => [p.kind, p.L?.path ?? null, p.R?.path ?? null])
    expect(items(['a', 'b', 'c', 'd', 'e'], ['a', 'X', 'b', 'c', 'd'])).toEqual([['same', 'L[0]', 'L[0]'], ['right', null, 'L[1]'], ['same', 'L[1]', 'L[2]'], ['same', 'L[2]', 'L[3]'], ['same', 'L[3]', 'L[4]'], ['left', 'L[4]', null]])
    // Places moved by an earlier edit: what is left between alike items stands alone, the right's first.
    expect(items(['k', 'A', 'B', 'm'], ['N', 'k', 'C', 'm'])).toEqual([['right', null, 'L[0]'], ['same', 'L[0]', 'L[1]'], ['right', null, 'L[2]'], ['left', 'L[1]', null], ['left', 'L[2]', null], ['same', 'L[3]', 'L[3]']])
  })

  it('stands an entry across from itself when one was put in or taken out before it, wherever it is (recheck K2)', () => {
    const o = (host: string, port: number) => ({ host, port })
    const items = (l: Json, r: Json) => alignJson({ B: l }, { B: r }).filter((p) => (p.L ?? p.R)!.depth >= 2).map((p) => [p.kind, p.L?.path ?? null, p.R?.path ?? null])
    // The owner's case: a host put in first, another's port changed. Only those two lines differ, each across from itself.
    const put = items([o('a', 1), o('b', 1), o('c', 1)], [o('n', 1), o('a', 1), o('b', 2), o('c', 1)])
    expect(put.filter(([kind]) => kind !== 'same')).toEqual([['right', null, 'B[0]'], ['right', null, 'B[0].host'], ['right', null, 'B[0].port'], ['right', null, 'B[0]'], ['diff', 'B[1].port', 'B[2].port']])
    expect(put).toContainEqual(['same', 'B[1].host', 'B[2].host'])
    // Taken out first, the last one changed.
    expect(items([o('a', 1), o('b', 1), o('c', 1)], [o('b', 1), o('c', 2)]).filter(([kind]) => kind !== 'same')).toEqual([['left', 'B[0]', null], ['left', 'B[0].host', null], ['left', 'B[0].port', null], ['left', 'B[0]', null], ['diff', 'B[2].port', 'B[1].port']])
    // The name outweighs the port: n (port 1) is not taken for a (port 1) when a is still there with another port.
    expect(items([o('a', 1)], [o('n', 1), o('a', 9)]).filter(([kind]) => kind === 'diff')).toEqual([['diff', 'B[0].port', 'B[1].port']])
    // Not alike in half their members: each alone, as before.
    expect(items([{ x: 1, y: 2, z: 3 }], ['s', { x: 1, y: 5, z: 6 }]).filter(([kind]) => kind === 'diff')).toEqual([])
  })

  it('marks lines under a path waiting to be saved', () => {
    const marked = alignJson({ A: 1, B: { c: 2 } }, { A: 1, B: { c: 2 } }, { R: new Set(['B']) })
    expect(marked.filter((p) => p.pending === 'R').map((p) => p.path)).toEqual(['B', 'B.c', 'B'])
  })
})

describe('foldSame', () => {
  it('folds long unchanged stretches into one line, keeps context around differences and numbers each side', () => {
    const l = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`K${i}`, i]))
    const r = { ...l, K11: 99 }
    const segs = foldSame(alignJson(l, r), 2, new Set())
    expect(segs[0]).toEqual({ gap: 10, from: 0 })
    const shown = segs.filter((s) => 'pair' in s)
    expect(shown.map((s) => 'pair' in s && s.ln)).toEqual([11, 12, 13, 14])
    // Opened, a gap shows its lines.
    expect(foldSame(alignJson(l, r), 2, new Set([0])).every((s) => 'pair' in s)).toBe(true)
    // No context: the differences, and a stretch too short to fold (the closing brace).
    expect(foldSame(alignJson(l, r), 0, new Set()).map((s) => ('pair' in s ? s.pair.path : `gap ${s.gap}`))).toEqual(['gap 12', 'K11', ''])
  })

  it('counts each difference once, where it starts', () => {
    expect(hunkStarts(alignJson(LEFT, RIGHT)).length).toBe(5)
  })
})

describe('changedSpan', () => {
  it('finds only the characters that differ', () => {
    expect(changedSpan('abc111def', 'abc222def')).toEqual([3, 6])
    expect(changedSpan('same', 'same')).toEqual([4, 4])
    expect(changedSpan('pg-left.x', 'pg-right.x')).toEqual([3, 6])
  })
})

describe('copyText', () => {
  const lines = jsonLines({ ADMIN_JWT: { JWT_KEY: 'demo-key' }, N: 5 })
  const jwt = lines.find((ln) => ln.path === 'ADMIN_JWT.JWT_KEY')!
  const block = lines.find((ln) => ln.path === 'ADMIN_JWT' && ln.open)!
  it('copies a key, a raw value, a "key": value line and a path', () => {
    expect(copyText(jwt, 'key')).toBe('JWT_KEY')
    expect(copyText(jwt, 'value')).toBe('demo-key')
    expect(copyText(jwt, 'pair')).toBe('"JWT_KEY": "demo-key"')
    expect(copyText(jwt, 'path')).toBe('ADMIN_JWT.JWT_KEY')
    expect(copyText(lines.find((ln) => ln.path === 'N')!, 'value')).toBe('5')
    expect(JSON.parse(copyText(block, 'value'))).toEqual({ JWT_KEY: 'demo-key' })
  })
})

describe('setAt / valueAt', () => {
  it('writes one value deep inside a copy, adding what is missing and never removing a key', () => {
    const base = { A: { b: 1 }, L: [1, 2] }
    const next = setAt(base, ['A', 'c'], { d: true })
    expect(next).toEqual({ A: { b: 1, c: { d: true } }, L: [1, 2] })
    expect(base).toEqual({ A: { b: 1 }, L: [1, 2] })
    expect(setAt(base, ['L', 1], 9)).toEqual({ A: { b: 1 }, L: [1, 9] })
    expect(setAt(base, ['X', 'y'], 'z')).toEqual({ A: { b: 1 }, L: [1, 2], X: { y: 'z' } })
    expect(valueAt(next, ['A', 'c', 'd'])).toBe(true)
    expect(valueAt(next, ['A', 'nope'])).toBeUndefined()
  })
  it('puts a key copied across where the other side has it (after the nearest key both have), so neither side\'s rows move', () => {
    const keys = (v: Json): string[] => Object.keys(v as object)
    const theirs = { A: 1, NEW: 'n', B: 2 }
    expect(keys(setAt({ A: 1, B: 2 }, ['NEW'], 'n', theirs))).toEqual(['A', 'NEW', 'B'])
    expect(keys(setAt({ B: 2 }, ['FIRST'], 0, { FIRST: 0, B: 2 }))).toEqual(['FIRST', 'B'])
    const deep = setAt({ X: { a: 1, c: 3 }, Y: 1 }, ['X', 'b'], 2, { X: { a: 1, b: 2, c: 3 }, Y: 1 }) as { X: Record<string, number> }
    expect(Object.keys(deep.X)).toEqual(['a', 'b', 'c'])
    expect(keys(setAt({ A: 1 }, ['X', 'y'], 'z', { X: { y: 'z' }, A: 1 }))).toEqual(['X', 'A'])
    // A key it has keeps its place; a key the other side lacks, or no other side, goes last.
    expect(keys(setAt({ B: 2, A: 1 }, ['A'], 9, theirs))).toEqual(['B', 'A'])
    expect(keys(setAt({ A: 1, B: 2 }, ['NEW'], 'n'))).toEqual(['A', 'B', 'NEW'])
    expect(keys(setAt({ A: 1, B: 2 }, ['constructor'], 'c', { constructor: 'c', A: 1 }))).toEqual(['constructor', 'A', 'B'])
  })
})

describe('onlyRuns', () => {
  it('gives each run of lines one side lacks, with the whole blocks a copy takes', () => {
    const runs = onlyRuns(alignJson(LEFT, RIGHT), 'L')
    expect(runs.map((run) => [run.length, run.items.map((item) => item.at.join('.'))])).toEqual([[6, ['SIGNING.verify.requesters.fpms']], [1, ['SMS']]])
    expect(onlyRuns(alignJson(LEFT, RIGHT), 'R').map((run) => run.items)).toEqual([[{ at: ['LEGACY'], value: 'old' }]])
  })
})

describe('kindChanges', () => {
  it('finds a value that changed kind, and not an item taken out and another put in at one place', () => {
    expect([...kindChanges(alignJson({ H: ['a', 's'] }, { H: ['a', { x: 1 }] }))]).toEqual(['["H",1]'])
    expect([...kindChanges(alignJson({ A: { x: 1 } }, { A: 'flat' }))]).toEqual(['["A"]'])
    expect([...kindChanges(alignJson({ B: ['k', 'A', 'B', 'm'] }, { B: ['N', 'k', 'C', 'm'] }))]).toEqual([])
    // Inside an entry that stands across from one at another place: its path on each side.
    expect([...kindChanges(alignJson({ B: [{ h: 'x', c: { q: 1 } }] }, { B: ['new', { h: 'x', c: 'flat' }] }))]).toEqual(['["B",0,"c"]', '["B",1,"c"]'])
  })
})

describe('across and itemNames (recheck K2)', () => {
  const l: Json = { B: [{ host: 'a', port: 1 }, { host: 'b', port: 1, tags: ['x'] }] }
  const r: Json = { B: [{ host: 'n', port: 1 }, { host: 'a', port: 1 }, { host: 'b', port: 1, tags: ['x', 'y'] }] }
  it('says where each side has a path on the other: through an entry at another place, as deep as it goes', () => {
    const to = across(alignJson(l, r))!
    expect([to.R(['B', 1, 'port']), to.R(['B', 1, 'tags', 1]), to.L(['B', 2, 'tags', 1]), to.R(['B', 0]), to.R(['C'])]).toEqual([['B', 2, 'port'], ['B', 2, 'tags', 1], ['B', 1, 'tags', 1], ['B', 1], ['C']])
    expect(across(alignJson({ B: [1, 2] }, { B: [0, 1, 2] }))).toBeNull()
  })

  it('names each entry by its line, one name for two across from each other, one of its own for one alone', () => {
    const names = itemNames(l, r)
    // Lines of JSON.stringify(v, null, 2): the entries open on lines 3 and 7 on the left, 3, 7 and 11 on the right.
    expect([...names.L.keys()]).toEqual([3, 7])
    expect([...names.R.keys()]).toEqual([3, 7, 11])
    expect([names.L.get(3) === names.R.get(7), names.L.get(7) === names.R.get(11), [...names.L.values()].includes(names.R.get(3)!)]).toEqual([true, true, false])
    // A secret whose lists hold no blocks needs no names.
    expect(itemNames({ A: ['x'], B: 1 }, { A: ['y'], B: 2 })).toEqual({ L: new Map(), R: new Map() })
  })
})

describe('putIn', () => {
  const lone = (l: Json, r: Json) => new Set(alignJson(l, r).flatMap((p) => (p.L ? [] : [JSON.stringify(p.R!.at)])))
  it('puts a list item only the other side has into the middle of this side\'s list, never over the item there', () => {
    const left = { L: ['a', 'b'] }
    const right = { L: ['a', 'x', 'b'] }
    expect(putIn(left, { at: ['L', 1], value: 'x' }, lone(left, right))).toEqual({ at: ['L'], value: ['a', 'x', 'b'] })
    // At the end it is a plain write, as before; a changed item (both sides have it) is written over.
    expect(putIn({ L: ['a'] }, { at: ['L', 1], value: 'b' }, lone({ L: ['a'] }, { L: ['a', 'b'] }))).toEqual({ at: ['L', 1], value: 'b' })
    expect(putIn({ L: ['a', 'b'] }, { at: ['L', 1], value: 'x' }, lone({ L: ['a', 'b'] }, { L: ['a', 'x'] }))).toEqual({ at: ['L', 1], value: 'x' })
    // A line inside such an item: an item of only that line.
    const blocks = { H: [{ n: 'a' }, { n: 'c' }] }
    const more: Json = { H: [{ n: 'a' }, { n: 'b', p: 2 }, { n: 'c' }] }
    expect(putIn(blocks, { at: ['H', 1, 'p'], value: 2 }, lone(blocks, more))).toEqual({ at: ['H'], value: [{ n: 'a' }, { p: 2 }, { n: 'c' }] })
    // A run of two copied one after the other lands in order.
    const two = { L: ['a', 'x', 'y', 'b'] }
    const set = lone(left, two)
    const first = putIn(left, { at: ['L', 1], value: 'x' }, set)
    expect(putIn(setAt(left, first.at, first.value), { at: ['L', 2], value: 'y' }, set)).toEqual({ at: ['L'], value: ['a', 'x', 'y', 'b'] })
  })
})

describe('keepsKeys / withPending', () => {
  it('tells when a write would drop a key (a block replaced by another shape), and refuses a list index past its end', () => {
    expect(keepsKeys({ A: { k: 'v', m: 1 } }, setAt({ A: { k: 'v', m: 1 } }, ['A'], [1]))).toBe(false)
    expect(keepsKeys({ A: { k: 'v' } }, setAt({ A: { k: 'v' } }, ['A', 'n'], 2))).toBe(true)
    expect(keepsKeys({ A: [1] }, setAt({ A: [1] }, ['A', 3], 2))).toBe(false)
  })
  it('keeps one entry per path, a later one last, and a whole block replaces what was pending inside it', () => {
    let pending = withPending(new Map(), { at: ['A', 'b'], value: 1 })
    pending = withPending(pending, { at: ['A'], value: { b: 2 } })
    expect([...pending.values()]).toEqual([{ at: ['A'], value: { b: 2 } }])
    pending = withPending(pending, { at: ['A', 'b'], value: 3 })
    expect([...pending.values()].map((one) => one.at)).toEqual([['A'], ['A', 'b']])
    expect(withPending(withPending(new Map(), { at: ['0'], value: 1 }), { at: [0], value: 2 }).size).toBe(2)
  })
})

describe('keys an object only seems to have (Object.prototype) and very long lists (final review C4, U5)', () => {
  it('a new key named like an Object.prototype member is a new line, not a vanished one', () => {
    for (const name of ['constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      const list = alignJson({ A: 1 }, { A: 1, [name]: 'x' })
      expect(list.filter((p) => p.kind === 'right').map((p) => p.path)).toEqual([name])
      const gone = alignJson({ A: 1, [name]: 'x' }, { A: 1 })
      expect(gone.filter((p) => p.kind === 'left').map((p) => p.path)).toEqual([name])
    }
    expect(valueAt({ A: 1 }, ['constructor'])).toBeUndefined()
    expect(keepsKeys({ constructor: 1 }, { A: 1 })).toBe(false)
    expect(setAt({ A: 1 }, ['toString', 'x'], 2)).toEqual({ A: 1, toString: { x: 2 } })
  })
  it('a key named __proto__ is written as a key, never as the prototype (recheck)', () => {
    const v = JSON.parse('{"__proto__":{"a":1},"B":2}') as Json
    const got = setAt(v, ['__proto__', 'a'], 3) as Record<string, Json>
    expect(Object.getPrototypeOf(got)).toBe(Object.prototype)
    expect(Object.hasOwn(got, '__proto__')).toBe(true)
    expect(JSON.stringify(got)).toBe('{"__proto__":{"a":3},"B":2}')
    const added = setAt({ B: 2 }, ['__proto__'], 'x') as Record<string, Json>
    expect(Object.getPrototypeOf(added)).toBe(Object.prototype)
    expect(JSON.stringify(added)).toBe('{"B":2,"__proto__":"x"}')
  })
  it('a list item of 200,000 lines aligns (no spread of one huge array into push)', () => {
    const big = Array.from({ length: 200_000 }, (_, i) => i)
    const list = alignJson([big], [])
    expect(list.filter((p) => p.kind === 'left')).toHaveLength(200_002)
    expect(jsonLines([big])).toHaveLength(200_004)
  })
})

describe('alignJson options: lists by place, keys in a given order (final review C9, C10)', () => {
  it('byIndex: items swapped in place are two changed values, not one removed and one added', () => {
    const l: Json = [{ id: 1 }, { id: 2 }]
    const r: Json = [{ id: 2 }, { id: 1 }]
    const plain = alignJson(l, r).map((p) => p.kind)
    expect(plain).toContain('left')
    const list = alignJson(l, r, undefined, { byIndex: true })
    expect(list.filter((p) => p.kind !== 'same').map((p) => [p.kind, p.path])).toEqual([['diff', '[0].id'], ['diff', '[1].id']])
    // Appended items only at the tail.
    expect(alignJson([{ id: 1 }], [{ id: 2 }, { id: 3 }], undefined, { byIndex: true }).filter((p) => p.kind !== 'same').map((p) => [p.kind, p.path]))
      .toEqual([['diff', '[0].id'], ['right', '[1]'], ['right', '[1].id'], ['right', '[1]']])
  })
  it('order: an object\'s keys drawn in the given order on each side, at any depth; a list that does not fit is ignored', () => {
    const v: Json = { m: { '10': 'a', '2': 'b' }, '10': 1, '2': 2 }
    const order = [{ at: [], keys: ['10', '2', 'm'] }, { at: ['m'], keys: ['10', '2'] }]
    const keys = (list: ReturnType<typeof alignJson>, side: 'L' | 'R') => list.flatMap((p) => (p[side]?.key !== undefined && !p[side]!.close ? [p[side]!.path] : []))
    const same = alignJson(v, v, undefined, { order: { L: order, R: order } })
    expect(keys(same, 'L')).toEqual(['10', '2', 'm', 'm.10', 'm.2'])
    const changed = alignJson(v, { ...v, m: { '10': 'a', '2': 'c' } }, undefined, { order: { L: order, R: order } })
    expect(keys(changed, 'R')).toEqual(['10', '2', 'm', 'm.10', 'm.2'])
    expect(changed.find((p) => p.kind === 'diff')?.path).toBe('m.2')
    // Without an order, or one naming other keys: the object's own order.
    expect(keys(alignJson(v, v), 'L')).toEqual(['2', '10', 'm', 'm.2', 'm.10'])
    expect(keys(alignJson(v, v, undefined, { order: { L: [{ at: [], keys: ['x'] }] } }), 'L')).toEqual(['2', '10', 'm', 'm.2', 'm.10'])
    // The next alignment starts without the options.
    expect(keys(alignJson(v, v), 'R')).toEqual(['2', '10', 'm', 'm.2', 'm.10'])
  })
})
