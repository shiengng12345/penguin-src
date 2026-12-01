import { describe, expect, it } from 'vitest'

import { ExactNumber } from '../../lib/exactJson'
import fixtures from './fixtures/looseLogs.json'
import { ROOT, Unpacked, allFolds, childOf, foldsFor, jsonIn, pathTo, plainOf, previewOf, scalarText } from './slsJson'
import { Shown, Typed } from './slsLoose'

// The same made-up messages are read by the AI side (src-tauri/src/ops/sls/loose.rs).
const text = (pieces: ReadonlyArray<{ text: string }>): string => pieces.map((piece) => piece.text).join('')

describe('a log value written by Node (util.inspect) or as `key: value` lines', () => {
  it('Shape A: the text before the object is the label, the object unfolds, and JSON strings in it unfold too', () => {
    const json = jsonIn(fixtures.shapeA)!
    expect(json.label).toBe('2026-11-29T05:24:17.108Z API request / response:')
    const root = json.value as Record<string, unknown>
    expect(Object.keys(root)).toEqual(['action', 'ipAddress', 'requestUrl', 'requestMethod', 'requestBody', 'timeTaken', 'responseBody'])
    expect(root.action).toBe('DepositEndpointHandler.createProposalV2')
    expect(root.timeTaken).toBe('1446.506ms')
    expect(root.requestBody).toMatchObject({ value: { proposalId: '100', amount: 50, cardList: [{ _id: 'a1', rate: 0.009 }], machineId: null }, kind: 'json' })
    expect(root.requestBody).toBeInstanceOf(Unpacked)
    expect(root.responseBody).toEqual(new Unpacked({ type: 'proposalMerchant', result: { reqUrl: 'https://example.invalid/x', merchantFee: 0 } }, null, 'json', (root.responseBody as Unpacked).source))
    // The unpacked bodies are their own levels: open with the root, deeper parts folded.
    expect(allFolds(root).has(pathTo('requestBody', 'cardList', '0'))).toBe(true)
    expect(foldsFor(root, ['merchantFee']).has(pathTo('responseBody', 'result'))).toBe(true)
  })

  it('reads what util.inspect writes: quotes of three kinds, unquoted keys, trailing commas, long numbers, undefined, placeholders as written', () => {
    const root = jsonIn(fixtures.inspectExtras)!.value as Record<string, unknown>
    expect(root.id).toBe(42)
    expect(root.name).toBe('x')
    expect(root.note).toBe('it\'s "q"')
    expect(root.tags).toEqual(['a', 'b', new Shown('... 98 more items')])
    expect(root.owner).toEqual(new Shown('[Object]'))
    expect(root.rows).toEqual(new Shown('[Array]'))
    expect(root.big).toEqual(new ExactNumber('12345678901234567890'))
    expect(root.ok).toBe(true)
    expect('gone' in root && root.gone === undefined).toBe(true)
    expect(root['x-id']).toBe("a'b")
    expect(root.trail).toEqual({ a: 1 })
    // A placeholder is a value as written, not a part to open.
    expect(scalarText(root.owner)).toBe('[Object]')
    expect(scalarText(root.gone)).toBe('undefined')
    expect(text(previewOf(root.tags))).toBe('[ "a", "b", ... 98 more items ]')
    expect(text(previewOf({ owner: root.owner, gone: undefined }))).toBe('{ owner: [Object], gone: undefined }')
  })

  it('Shape B: the first line is the label, each `key: value` line a field, a JSON block value unfolds', () => {
    const json = jsonIn(fixtures.shapeB)!
    expect(json.label).toBe('/riskcontrol.DepositLimitService/CheckPlayerDepositLimit')
    const root = json.value as Record<string, unknown>
    expect(Object.keys(root)).toEqual(['tokenPlayerId', 'loginTokenPlayerId', 'receivedMetadata'])
    expect(root.tokenPlayerId).toBeUndefined()
    expect(root.loginTokenPlayerId).toBeNull()
    expect(root.receivedMetadata).toEqual({ traceparent: ['00-abc-def-01'], baggage: ['k1=v1', 'k2=v2'] })
    expect(allFolds(root).has(childOf(pathTo('receivedMetadata'), 'baggage'))).toBe(true)
    expect(allFolds(root).has(ROOT)).toBe(true)
    // A plain value is its text.
    expect(jsonIn('GET /x\nstatus: 200 OK\ncount: 3\nok: true')!.value).toEqual({ status: '200 OK', count: 3, ok: true })
  })

  it('stays text when it is not all one of these shapes: nothing lost, nothing reordered', () => {
    for (const plain of fixtures.staysText) expect(jsonIn(plain), plain.slice(0, 80)).toBeNull()
  })

  it('a key: value line keeps a whole-line value as its text, to query by', () => {
    expect(jsonIn('POST /v1/pay failed\nstatus: 500\nlimit: -Infinity\nsym: Symbol(x)\nbuf: <Buffer 68 69>\nerr: [Error: x]\nbig: 12345678901234567890')!.value)
      .toEqual({ status: 500, limit: '-Infinity', sym: 'Symbol(x)', buf: '<Buffer 68 69>', err: '[Error: x]', big: new ExactNumber('12345678901234567890') })
  })

  it('a string util.inspect split is joined inside an object, and only there; a bare word is a word', () => {
    expect(jsonIn(fixtures.inspectJoined)!.value).toEqual({ a: 'one two', b: 1 })
    expect(jsonIn("calc\nexpr: 'a' + 'b'\nres: 2")!.value).toEqual({ expr: "'a' + 'b'", res: 2 })
    expect(jsonIn('event\nname: constructor\nkind: __proto__\nfn: toString')!.value).toEqual({ name: 'constructor', kind: '__proto__', fn: 'toString' })
    expect(jsonIn('x: { a: hasOwnProperty }')).toBeNull()
  })

  it('stays fast on a large log', () => {
    const object = (n: number): string => `prefix: {\n${Array.from({ length: n }, (_, i) => `  k${i}: '${'v'.repeat(20)}',`).join('\n')}\n}`
    const deep = `x: ${'['.repeat(5000)}${']'.repeat(5000)}`
    const unclosed = `x: ${'{ a: '.repeat(20_000)}`
    const started = performance.now()
    expect(Object.keys(jsonIn(object(5_000))!.value as object)).toHaveLength(5_000)
    // Over 256 KiB it is not read loosely: it stays text.
    expect(jsonIn(object(20_000))).toBeNull()
    expect(jsonIn(deep)).toBeNull()
    expect(jsonIn(unclosed)).toBeNull()
    expect(jsonIn(`a\n${'k: v\n'.repeat(50_000)}`)).toBeNull()
    // A msg of brackets: the JSON after a label is tried from the first 8 brackets only.
    expect((jsonIn(JSON.stringify({ msg: `${'['.repeat(262_000)}]` }))!.value as Record<string, unknown>).msg).toHaveLength(262_001)
    expect(performance.now() - started).toBeLessThan(1500)
  })
})

interface Case { id: string; text: string; expect: { label: string | null; kind: 'json' | 'inspect'; json: unknown } | null; aiJson?: unknown; nested?: unknown; note?: string }
const CASES = (fixtures as unknown as { cases: Case[] }).cases
const byId = (id: string): Case => CASES.find((one) => one.id === id)!
/** A value as the JSON it copies as, read back (a long number then compares as the fixture's, rounded the same; the
 *  fixture import reads -0 as 0, and the copied text keeps "-0": checked below). */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(plainOf(value)), (_key, one: unknown) => (Object.is(one, -0) ? 0 : one))

// Every case the AI side reads too (src-tauri/src/ops/sls/loose.rs): the same value, label and kind on both sides.
describe('the shared cases (fixtures/looseLogs.json › cases)', () => {
  it.each(CASES.map((one) => [one.id, one] as const))('%s: as a field, and as a JSON string inside one', (_id, one) => {
    const read = jsonIn(one.text)
    const msg = (jsonIn(JSON.stringify({ msg: one.text }))!.value as Record<string, unknown>).msg
    if (one.expect === null) {
      expect(read).toBeNull()
      expect(msg).toBe(one.text)
      return
    }
    expect(read).not.toBeNull()
    expect(read!.label).toBe(one.expect.label)
    expect(read!.kind).toBe(one.expect.kind)
    expect(plain(read!.value)).toEqual(one.expect.json)
    // Inside a JSON log: a string level of its own (a label only when it is one short line), or kept as it was.
    if ('nested' in one) {
      if (one.nested === null) expect(msg).toBe(one.text)
      else expect(plain(msg)).toEqual(one.nested)
      return
    }
    expect(msg).toBeInstanceOf(Unpacked)
    expect(msg).toMatchObject({ kind: one.expect.kind, label: one.expect.label, source: one.text })
    expect(plain(msg)).toEqual(one.expect.json)
  })

  it('covers what the spec lists', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(146)
  })
})

describe('what util.inspect writes that JSON has no word for', () => {
  it('a prefixed box keeps its prefix to show (a reference inside it too), and copies as its box', () => {
    const top = jsonIn(byId('class-instance-top/inspect').text)!
    expect(top.label).toBeNull()
    expect(top.value).toEqual(new Typed('Service', { port: 8080, host: 'localhost' }))
    const ref = jsonIn('<ref *1> Service { a: 1, self: [Circular *1] }')!.value as Typed
    expect(ref.prefix).toBe('<ref *1>')
    expect(ref.value).toEqual(new Typed('Service', { a: 1, self: new Shown('[Circular *1]') }))
    expect(text(previewOf({ m: (jsonIn("{ m: Map(1) { 'a' => 1 } }")!.value as Record<string, unknown>).m }))).toBe('{ m: Map(1) {…} }')
    // A sentence before a box is a label, not a class: a class name starts with a capital.
    expect(jsonIn('user saved: { a: 1 }')).toMatchObject({ label: 'user saved:', kind: 'inspect' })
  })

  it('⌘F opens the folds inside a nested Node text, through its prefixed boxes', () => {
    const root = jsonIn(JSON.stringify({ msg: "{ svc: <ref *1> Service { cfg: Map(1) { 'port' => 8080 } } }" }))!.value
    const open = foldsFor(root, ['8080'])
    expect(open.has(pathTo('msg', 'svc', 'cfg'))).toBe(true)
    expect(allFolds(root).has(pathTo('msg', 'svc', 'cfg'))).toBe(true)
  })

  it('a placeholder knows what it stands for, and its preview piece is muted', () => {
    const root = jsonIn(byId('functions/inspect').text)!.value as Record<string, Shown>
    expect([root.handler!.type, root.cls!.type, root.asyncFn!.type]).toEqual(['function', 'class', 'function'])
    const atoms = jsonIn('{ a: 2026-12-01T14:08:37.056Z, b: Symbol(x), c: <Buffer 68>, d: [Object], e: ... 2 more items, f: [Circular *1], g: [Getter], h: [RangeError: x] }')!.value as Record<string, Shown>
    expect(Object.values(atoms).map((one) => one.type)).toEqual(['date', 'symbol', 'buffer', 'object', 'more', 'circular', 'getter', 'error'])
    expect(previewOf({ a: atoms.a }).find((piece) => piece.text === '2026-12-01T14:08:37.056Z')!.kind).toBe('shown')
  })

  it('copies NaN, Infinity and a bigint as written, undefined as null, and never throws', () => {
    expect(plainOf({ a: new ExactNumber('NaN'), b: new ExactNumber('-Infinity'), c: new ExactNumber('12n'), d: undefined, e: [undefined] })).toEqual({ a: 'NaN', b: '-Infinity', c: '12n', d: null, e: [null] })
    expect(JSON.stringify(plainOf(jsonIn('{ v: -0, big: 123456789012345678901234567890 }')!.value))).toBe('{"v":-0,"big":123456789012345678901234567890}')
    expect(plainOf(jsonIn(byId('errorBoxed').text)!.value)).toEqual({ err: { '[error]': 'RangeError: too big', code: 'E_X' } })
    expect(Object.keys(plainOf(jsonIn(byId('errorBoxed').text)!.value) as { err: object }).length).toBe(1)
  })

  it('a date on its own `key: value` line stays that line\'s text, to query by', () => {
    expect(jsonIn('done\nat: 2026-12-01T14:08:37.056Z\nok: true')!.value).toEqual({ at: '2026-12-01T14:08:37.056Z', ok: true })
  })

  it('stays text over 256 KB, a field or a string inside one', () => {
    const big = `{ a: '${'x'.repeat(262_200)}' }`
    expect(jsonIn(big)).toBeNull()
    expect((jsonIn(JSON.stringify({ msg: big, b: 1 }))!.value as Record<string, unknown>).msg).toBe(big)
  })

  it('reads a page of 100 fields in 20 ms or less (the median of 20 runs)', () => {
    const fields = [...Array<string>(50).fill(byId('ownerSingleLog').text), ...Array<string>(25).fill(byId('array-150/inspect').text), ...Array<string>(25).fill(byId('neg/js-source').text)]
    const runs = Array.from({ length: 20 }, () => {
      const started = performance.now()
      for (const field of fields) jsonIn(field)
      return performance.now() - started
    }).sort((a, b) => a - b)
    const median = runs[10]!
    console.info(`100 fields read: median ${median.toFixed(2)} ms`)
    expect(median).toBeLessThan(20)
  })
})
