import { describe, expect, it } from 'vitest'

import { alignJson, changedSpan, copyText, foldSame, hunkStarts, jsonLines, keepsKeys, onlyRuns, setAt, valueAt, withPending, type Json } from './jsonLines'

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
    // The left's keys keep their order; what only the right has comes after.
    expect(pairs.filter((p) => p.L?.depth === 1 || p.R?.depth === 1).filter((p) => p.L?.key ?? p.R?.key).map((p) => p.L?.key ?? p.R?.key)).toEqual(['DB_HOST', 'PORT', 'SIGNING', 'SMS', 'LEGACY'])
  })

  it('keeps each side\'s own commas', () => {
    expect(of('SMS')[0]!.L!.comma).toBe(false)
    expect(pairs.find((p) => p.path === 'SIGNING' && p.L?.close)!.R!.comma).toBe(true)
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
})

describe('onlyRuns', () => {
  it('gives each run of lines one side lacks, with the whole blocks a copy takes', () => {
    const runs = onlyRuns(alignJson(LEFT, RIGHT), 'L')
    expect(runs.map((run) => [run.length, run.items.map((item) => item.at.join('.'))])).toEqual([[6, ['SIGNING.verify.requesters.fpms']], [1, ['SMS']]])
    expect(onlyRuns(alignJson(LEFT, RIGHT), 'R').map((run) => run.items)).toEqual([[{ at: ['LEGACY'], value: 'old' }]])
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
