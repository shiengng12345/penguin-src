import { describe, expect, it } from 'vitest'

import { ExactNumber } from '../../lib/exactJson'
import fixtures from './fixtures/looseLogs.json'
import { ROOT, Unpacked, allFolds, childOf, foldsFor, jsonIn, pathTo, previewOf, scalarText } from './slsJson'
import { Shown } from './slsLoose'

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
    expect(root.requestBody).toEqual(new Unpacked({ proposalId: '100', amount: 50, cardList: [{ _id: 'a1', rate: 0.009 }], machineId: null }))
    expect(root.responseBody).toEqual(new Unpacked({ type: 'proposalMerchant', result: { reqUrl: 'https://example.invalid/x', merchantFee: 0 } }))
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
    expect(performance.now() - started).toBeLessThan(1500)
  })
})
