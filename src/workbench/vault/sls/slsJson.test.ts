import { describe, expect, it } from 'vitest'

import { ExactNumber } from '../../lib/exactJson'
import { ROOT, Unpacked, allFolds, firstFolds, foldsFor, jsonIn, linesAt, markPaths, pathTo, previewOf } from './slsJson'

// A made-up worker's log: a time and process before the JSON, and a record written as a JSON string inside it.
const INNER = {
  resource: { attributes: { 'service.name': 'checkout-worker' } },
  scope: { name: 'demo-tracer', version: '1.0.0' },
  traceId: 'trace-0001',
  severityText: 'WARN',
  body: 'timeout of 3000ms exceeded',
  attributes: {
    context: 'BillingClient',
    requestId: 'req-9f2c',
    err: {
      message: 'timeout of 3000ms exceeded',
      stack: 'Error: timeout of 3000ms exceeded\n    at call (client.js:10:5)\n    at run (worker.js:20:7)',
      config: { method: 'post', url: 'https://billing.example.invalid/api/v1/charge', data: { orderId: 'order-42', amount: '50' } },
    },
  },
}
const CONTENT = `10:37:25 9|checkout-worker  | ${JSON.stringify({ message: `${JSON.stringify(INNER)}\n`, timestamp: '2026-11-26T02:37:25.000Z', type: 'out', process_id: 9 })}`
const ERR = ['message', 'attributes', 'err'] as const
const text = (pieces: ReadonlyArray<{ text: string }>): string => pieces.map((piece) => piece.text).join('')

describe('a log value that holds JSON', () => {
  it('is read with the text before it as a label, JSON strings inside unpacked, and long numbers kept as written', () => {
    const json = jsonIn(CONTENT)!
    expect(json.label).toBe('10:37:25 9|checkout-worker')
    const root = json.value as Record<string, unknown>
    expect(root.message).toBeInstanceOf(Unpacked)
    const message = (root.message as Unpacked).value as Record<string, unknown>
    expect(message.severityText).toBe('WARN')
    expect(((message.attributes as Record<string, unknown>).err as Record<string, unknown>).stack).toContain('\n    at run')
    expect(root.process_id).toBe(9)
    expect(jsonIn('{"id": 12345678901234567890, "list": [1, "{\\"a\\": 2}"]}')).toEqual({ label: null, value: { id: new ExactNumber('12345678901234567890'), list: [1, new Unpacked({ a: 2 })] } })
    expect(jsonIn('  [{"id": 1}, 2]\n')).toEqual({ label: null, value: [{ id: 1 }, 2] })
    expect(jsonIn('[[1, 2]]')).toEqual({ label: null, value: [[1, 2]] })
    // The JSON after a word with braces of its own.
    expect(jsonIn('user {id} failed: {"code": 7}')).toEqual({ label: 'user {id} failed:', value: { code: 7 } })
    expect(jsonIn('ERROR something {"a":1}')).toEqual({ label: 'ERROR something', value: { a: 1 } })
  })

  it('that holds no JSON object or list stays text', () => {
    const stack = ['ERROR [Pay] charge failed {retry}', '    at com.example.Client.call(Client.java:1)'].join('\n')
    for (const plain of ['ERROR [Pay] charge failed', '[INFO] 10.0.8.15:4866 - "A IN x" NOERROR', '{not json}', '{"a": 1} and more', '"just a string"', '42', 'null', '', stack]) {
      expect(jsonIn(plain), plain).toBeNull()
    }
    // A plain line that ends in an empty object or list, or a list of plain values, is not an object to open.
    for (const plain of ['ERROR payment failed, context={}', 'INFO request done {}', 'GET /api/v1/items ids=[1,2,3]', 'Loaded plugins: []', 'WARN retry attempts [3]',
      '[main] INFO o.s.b.StartupInfoLogger - Started Application in 3.2 seconds []', 'items: [true]', 'values [null]', 'took 12ms [OK]',
      '2026-11-27 10:00:00 ERROR [pool-1-thread-3] c.e.Pay - charge failed, args=["order-42", 50]', '{}', '[]', '[1, 2]', '["a", {}]']) {
      expect(jsonIn(plain), plain).toBeNull()
    }
    // A string inside that is not a whole JSON object stays a string.
    expect(jsonIn('{"a": "{x}", "b": "[1, 2] and more", "c": "7"}')!.value).toEqual({ a: '{x}', b: '[1, 2] and more', c: '7' })
  })

  it('opens its outer two levels; deeper objects and lists are folded, and 全部展开 opens every one, long strings too', () => {
    const root = jsonIn(CONTENT)!.value
    const first = firstFolds(root)
    expect(first).toEqual(new Set([ROOT, pathTo('message')]))
    const all = allFolds(root)
    for (const path of [ROOT, pathTo('message'), pathTo('message', 'resource'), pathTo(...ERR, 'config', 'data'), linesAt(pathTo(...ERR, 'stack'))]) expect(all.has(path), path).toBe(true)
    expect(all.has(pathTo('message', 'traceId'))).toBe(false)
  })

  it('a folded part says in one line what it holds', () => {
    expect(text(previewOf({ name: 'demo-tracer', version: '1.0.0' }))).toBe('{ name: "demo-tracer", version: "1.0.0" }')
    expect(text(previewOf({ attributes: { a: 1 }, list: [1], on: true, none: null }))).toBe('{ attributes: {…}, list: […], on: true, none: null }')
    expect(text(previewOf([1, 'two', new ExactNumber('12345678901234567890')]))).toBe('[ 1, "two", 12345678901234567890 ]')
    expect(text(previewOf(new Unpacked({ a: 1 })))).toBe('{ a: 1 }')
    // A long text is cut, a multi-line one shows its first line, and what does not fit is "…".
    expect(text(previewOf({ stack: 'Error: boom\n    at x', a: 'x'.repeat(60) }))).toBe(`{ stack: "Error: boom …", a: "${'x'.repeat(46)}…" }`)
    expect(text(previewOf(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`key${i}`, i]))))).toMatch(/^\{ key0: 0, key1: 1, .*, … \}$/)
  })

  it('a find opens the folds that hold a match and every fold around them, and nothing else', () => {
    const root = jsonIn(CONTENT)!.value
    const around = [ROOT, pathTo('message'), pathTo('message', 'attributes'), pathTo(...ERR)]
    // Deep inside, whatever the case.
    expect(foldsFor(root, ['ORDER-42'])).toEqual(new Set([...around, pathTo(...ERR, 'config'), pathTo(...ERR, 'config', 'data')]))
    // A key that matches opens what it sits in, not what it names.
    expect(foldsFor(root, ['config'])).toEqual(new Set(around))
    // A phrase across a key and its value, as the line reads.
    expect(foldsFor(root, ['method: "post"'])).toEqual(new Set([...around, pathTo(...ERR, 'config')]))
    // A match in the rest of a long string opens its other lines; one in its first line does not need them.
    expect(foldsFor(root, ['worker.js'])).toEqual(new Set([...around, linesAt(pathTo(...ERR, 'stack'))]))
    expect(foldsFor(root, ['Error: timeout']).has(linesAt(pathTo(...ERR, 'stack')))).toBe(false)
    // Several terms: each one's folds. None, or nothing found: nothing opens.
    expect(foldsFor(root, ['order-42', 'demo-tracer'])).toEqual(new Set([...around, pathTo(...ERR, 'config'), pathTo(...ERR, 'config', 'data'), pathTo('message', 'scope')]))
    expect(foldsFor(root, ['nothing like it']).size).toBe(0)
    expect(foldsFor(root, []).size).toBe(0)
    // One or two letters would open nearly everything: they open nothing, three do. Two Chinese characters are a word.
    expect(foldsFor(root, ['or']).size).toBe(0)
    expect(foldsFor(root, ['ord', 'r'])).toEqual(foldsFor(root, ['order-42']))
    const chinese = jsonIn('{"a": {"b": {"msg": "支付失败"}}}')!.value
    expect(foldsFor(chinese, ['败']).size).toBe(0)
    expect(foldsFor(chinese, ['失败'])).toEqual(new Set([ROOT, pathTo('a'), pathTo('a', 'b')]))
  })
})

describe('markPaths: the keys a link marks', () => {
  // Shaped like the owner's log (made up): a label, then JSON whose `message` is JSON in a string holding `attributes`.
  const inner = { level: 'error', attributes: { operation: 'receivePlayerTransfer', httpStatus: 500, requestId: 'req-demo-1' }, message: 'transfer refused' }
  const text = `21:57:43 api|payment-gateway  | ${JSON.stringify({ level: 'error', service: 'payment-gateway', message: `${JSON.stringify(inner)}\n` })}`
  const root = jsonIn(text)!.value

  it('finds each key at any depth, inside unpacked strings too, and opens every box on the way', () => {
    const { found, open } = markPaths(root, ['operation', 'httpStatus'])
    expect(found.map((one) => [one.name, one.path, String(one.value)])).toEqual([
      ['operation', pathTo('message', 'attributes', 'operation'), 'receivePlayerTransfer'],
      ['httpStatus', pathTo('message', 'attributes', 'httpStatus'), '500'],
    ])
    expect([...open].sort()).toEqual([ROOT, pathTo('message'), pathTo('message', 'attributes')].sort())
  })

  it('leaves out a name that is nowhere, and takes the shallowest of two', () => {
    const { found } = markPaths(root, ['upstreamStatus', 'level'])
    expect(found.map((one) => [one.name, one.path])).toEqual([['level', pathTo('level')]])
  })
})
