import { describe, expect, it } from 'vitest'

import { isFilled, lossyNumbers, rangeAtPointer, resolveJson, resolveText, schemaTypeAt } from './messageVariables'

const SCHEMA = {
  type: 'object',
  properties: {
    amount: { type: 'number' },
    count: { type: 'integer' },
    live: { type: 'boolean' },
    meta: { type: 'object' },
    who: { type: 'string' },
    bank: { type: 'object', properties: { code: { type: 'string' }, level: { type: 'integer' } } },
    lines: { type: 'array', items: { type: 'object', properties: { qty: { type: 'integer' }, sku: { type: 'string' } } } },
    scores: { type: 'array', items: { type: 'number' } },
    either: { type: ['string', 'null'] },
  },
}

describe('variables in a JSON body', () => {
  it('replaces string values only, never a key or anything outside a string', () => {
    const body = '{"{{ K }}": "{{ K }}", "n": 12345678901234567890123, "s":  "a {{ K }} b" }'
    const { names, text } = resolveJson(body, { K: 'v' }, null)
    expect(text).toBe('{"{{ K }}": "v", "n": 12345678901234567890123, "s":  "a v b" }')
    expect(names).toEqual(['K'])
  })

  it('escapes what it puts inside a string', () => {
    const { text } = resolveJson('{"a":"x {{ A }}","b":"{{ A }}"}', { A: 'say "hi"\n' }, null)
    expect(JSON.parse(text)).toEqual({ a: 'x say "hi"\n', b: 'say "hi"\n' })
  })

  it('a tag alone takes the type its field asks for', () => {
    const body = JSON.stringify({
      amount: '{{ N }}', count: '{{ C }}', live: '{{ B }}', meta: '{{ O }}', who: '{{ N }}',
      bank: { level: '{{ C }}' }, scores: [1, '{{ N }}'],
    })
    const { text, unconverted } = resolveJson(body, { N: '1.5', C: '7', B: 'true', O: '{"a":1}' }, SCHEMA)
    expect(unconverted).toEqual([])
    expect(JSON.parse(text)).toEqual({
      amount: 1.5, count: 7, live: true, meta: { a: 1 }, who: '1.5', bank: { level: 7 }, scores: [1, 1.5],
    })
  })

  it('a value that cannot be that type is named, and stays out of the message', () => {
    const body = '{"count":"{{ C }}","amount":"{{ N }}","live":"{{ B }}"}'
    const { text, unconverted } = resolveJson(body, { C: '1.5', N: 'many', B: 'yes' }, SCHEMA)
    expect(unconverted).toEqual(['C', 'N', 'B'])
    expect(text).toBe(body)
  })

  it('with no schema, or no plain type there, a tag alone is a string', () => {
    expect(resolveJson('{"a":"{{ N }}"}', { N: '5' }, null).text).toBe('{"a":"5"}')
    expect(resolveJson('{"either":"{{ N }}"}', { N: '5' }, SCHEMA).text).toBe('{"either":"5"}')
  })

  it('a value left empty stays a tag, and is still named', () => {
    const { names, text } = resolveJson('{"a":"{{ A }}"}', { A: '' }, null)
    expect(text).toBe('{"a":"{{ A }}"}')
    expect(names).toEqual(['A'])
  })

  it('still finds the names while the JSON is half written', () => {
    expect(resolveJson('{"a":"{{ A }}", "b":', {}, null).names).toEqual(['A'])
  })

  it('an array position is a place in the schema', () => {
    expect(schemaTypeAt(SCHEMA, ['scores', '3'])).toBe('number')
    expect(schemaTypeAt(SCHEMA, ['nothing', 'here'])).toBeNull()
  })
})

describe('what the reviewers tried', () => {
  it('the same tag twice in a string is text, not one value', () => {
    expect(resolveJson('{"s":"{{ A }}{{ A }}"}', { A: 'x' }, null).text).toBe('{"s":"xx"}')
    expect(resolveJson('{"amount":"{{ N }}{{ N }}"}', { N: '1' }, SCHEMA).text).toBe('{"amount":"11"}')
  })

  it('a name an object inherits is no value, and takes none', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(isFilled({}, name)).toBe(false)
      expect(resolveJson(`{"s":"{{ ${name} }}"}`, {}, null).text).toBe(`{"s":"{{ ${name} }}"}`)
      expect(resolveJson(`{"s":"x {{ ${name} }}"}`, {}, null).text).toBe('{"s":"x "}')
      expect(resolveText(`{{ ${name} }}`, {}).text).toBe('')
    }
    expect(resolveJson('{"constructor":"{{ N }}"}', { N: '1' }, SCHEMA).text).toBe('{"constructor":"1"}')
  })

  it('a value can itself be named after one', () => {
    const values = Object.fromEntries([['__proto__', 'v']])
    expect(isFilled(values, '__proto__')).toBe(true)
    expect(resolveText('{{ __proto__ }}', values).text).toBe('v')
  })

  it('an escaped key still finds its field, and keeps its bytes', () => {
    const { text } = resolveJson('{"\\u0061mount":"{{ N }}"}', { N: '12' }, SCHEMA)
    expect(text).toBe('{"\\u0061mount":12}')
  })

  it('inside an array of objects, each field is read from the right place', () => {
    const body = JSON.stringify({ lines: [{ qty: '{{ N }}', sku: '{{ N }}' }, { qty: '{{ N }}', sku: '{{ N }}' }] })
    expect(JSON.parse(resolveJson(body, { N: '5' }, SCHEMA).text)).toEqual({
      lines: [{ qty: 5, sku: '5' }, { qty: 5, sku: '5' }],
    })
  })

  it('a tag in a key is told apart from one in a value', () => {
    const { literalKeys, names, text } = resolveJson('{"{{ K }}":"{{ V }}"}', { V: 'v' }, null)
    expect(text).toBe('{"{{ K }}":"v"}')
    expect(names).toEqual(['V'])
    expect(literalKeys).toEqual(['K'])
  })
})

describe('numbers a parse would change', () => {
  it('finds them outside strings only', () => {
    expect(lossyNumbers('{"a":9007199254740993,"b":"9007199254740993","c":1e999,"d":0.1234567890123456789}'))
      .toEqual(['9007199254740993', '1e999', '0.1234567890123456789'])
  })

  it('finds what rounds at the small end too: to zero, and among the subnormals', () => {
    for (const literal of ['1e-999', '-1e-999', '0.1e-400', '1e-320', '1.23456789e-320', '5e-324']) {
      expect(lossyNumbers(`{"a":${literal}}`), literal).toEqual([literal])
    }
  })

  it('a zero however written is still zero, and the smallest normal numbers hold', () => {
    expect(lossyNumbers('{"a":0,"b":0.0,"c":0e5,"d":0.000e-999,"e":-0.0,"f":2.3e-308,"g":1e-300}')).toEqual([])
  })

  it('leaves what a double holds', () => {
    expect(lossyNumbers('{"a":9007199254740991,"b":-1.5,"c":1e3,"d":0,"e":100.00,"f":123456789.123456}')).toEqual([])
  })

  it('a variable that would round to zero is refused by name', () => {
    expect(resolveJson('{"amount":"{{ N }}"}', { N: '1e-999' }, SCHEMA, true).unconverted).toEqual(['N'])
  })

  it('going on parsed, a variable with such a value is refused by name; as bytes it is fine', () => {
    const body = '{"count":"{{ N }}"}'
    const values = { N: '9007199254740993' }
    expect(resolveJson(body, values, SCHEMA, true).unconverted).toEqual(['N'])
    expect(resolveJson(body, values, SCHEMA).text).toBe('{"count":9007199254740993}')
  })
})

describe('variables in text', () => {
  it('replaces every tag as text', () => {
    expect(resolveText('a {{ A }} {{B}}', { A: '1', B: '2' })).toEqual({ text: 'a 1 2', names: ['A', 'B'], unconverted: [], literalKeys: [] })
  })
})

// Where Penguin's check says a finding is (an RFC 6901 pointer), as a range of the text on screen: the string value,
// quotes and all, so the editor can underline it and put the caret there.
describe('rangeAtPointer', () => {
  const text = (json: string, pointer: string): string | null => {
    const range = rangeAtPointer(json, pointer)
    return range === null ? null : json.slice(range.from, range.to)
  }

  it('finds a string value in nested objects and arrays', () => {
    const json = '{\n  "id": "<新 UUID>",\n  "payload": { "items": [ { "sku": "a" }, { "sku": "REPLACE_ME" } ] }\n}'
    expect(text(json, '/id')).toBe('"<新 UUID>"')
    expect(text(json, '/payload/items/1/sku')).toBe('"REPLACE_ME"')
    expect(text(json, '/payload/items/0/sku')).toBe('"a"')
  })

  it('reads keys written with ~0, ~1 and JSON escapes', () => {
    const json = '{ "a/b": { "m~n": "x" }, "q\\"t": "y", "\\u0063": "z" }'
    expect(text(json, '/a~1b/m~0n')).toBe('"x"')
    expect(text(json, '/q"t')).toBe('"y"')
    expect(text(json, '/c')).toBe('"z"')
  })

  it('is the whole text for the empty pointer (a body that is not JSON)', () => {
    expect(rangeAtPointer('TODO later', '')).toEqual({ from: 0, to: 10 })
  })

  it('falls back to the variable a finding sits inside (a {{ VAR }} filled with an object)', () => {
    const json = '{ "payload": "{{ BODY }}" }'
    expect(text(json, '/payload/orderId')).toBe('"{{ BODY }}"')
  })

  it('keeps the last of two equal keys, as the parser that checked it does', () => {
    const json = '{ "id": "first", "id": "<x>" }'
    expect(text(json, '/id')).toBe('"<x>"')
  })

  it('works on unfinished JSON and finds nothing for a pointer cut at 200 characters or not there', () => {
    expect(text('{ "a": { "b": "TODO"', '/a/b')).toBe('"TODO"')
    expect(rangeAtPointer('{ "a": "x" }', `/${'k'.repeat(199)}…`)).toBeNull()
    expect(rangeAtPointer('{ "a": "x" }', '/zz')).toBeNull()
  })
})
