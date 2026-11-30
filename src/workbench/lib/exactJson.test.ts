import { describe, expect, it } from 'vitest'

import { ExactNumber, formatExact, hasLongNumber, parseExact, serverKeepsNumbers, stringifyExact } from './exactJson'
import boundary from './exactJson.boundary.json'

describe('JSON that keeps its numbers as written', () => {
  it('a 20-digit integer comes back digit for digit', () => {
    const text = '{"id":12345678901234567890,"n":[1,2.5,true,null]}'
    expect(parseExact(text)).toEqual({ id: new ExactNumber('12345678901234567890'), n: [1, 2.5, true, null] })
    expect(stringifyExact(parseExact(text))).toBe(text)
  })

  it('a number that a browser keeps stays a plain number', () => {
    expect(parseExact('{"a":10,"b":0.5,"c":-3}')).toEqual({ a: 10, b: 0.5, c: -3 })
  })

  it('a decimal keeps its spelling too', () => {
    expect(stringifyExact(parseExact('{"a":1.10,"b":1e2}'))).toBe('{"a":1.10,"b":1e2}')
  })

  it('text inside a string is left alone, even text like its marks', () => {
    const text = '{"#":"12345678901234567890","##":{"x":"#1"},"n":12345678901234567890}'
    expect(stringifyExact(parseExact(text))).toBe(text)
  })

  it('no key or string can pass for a number, however it is written', () => {
    for (const text of [
      '{"meta":{"#":"123"}}',
      '{"meta":{"\\u0023":"123"}}',
      '{"meta":{"\\u0023\\u0023":"12345678901234567890"}}',
      '{"text":"123","value":"123","number":"123"}',
      '{"":"123"}',
      '{"__proto__":{"#":"1"}}',
      '{"a\\"b":"1","c\\\\":"2","d\\n":"3"}',
      '{"\\u0000":"4"}',
    ]) {
      expect(parseExact(text)).toEqual(JSON.parse(text))
      expect(parseExact(formatExact(text))).toEqual(JSON.parse(text))
    }
    expect(formatExact('{"meta":{"\\u0023":"123"}}')).toBe('{\n  "meta": {\n    "#": "123"\n  }\n}')
    expect(Object.keys(parseExact('{"__proto__":1}') as object)).toEqual(['__proto__'])
  })

  it('reads and writes what JSON.parse and JSON.stringify do, spaces and all', () => {
    const text = ' { "a" : [ 1 , { } , [ ] , "x\\ty" , true , false , null , -2500 ] , "b" : { "c" : { } } } '
    const parsed = JSON.parse(text) as unknown
    expect(parseExact(text)).toEqual(parsed)
    expect(stringifyExact(parsed)).toBe(JSON.stringify(parsed))
    expect(stringifyExact(parsed, 2)).toBe(JSON.stringify(parsed, null, 2))
    expect(stringifyExact({ gone: undefined, kept: [undefined] })).toBe(JSON.stringify({ gone: undefined, kept: [undefined] }))
  })

  it('asked to, it keeps every number as written', () => {
    expect(parseExact('[1]', true)).toEqual([new ExactNumber('1')])
  })

  it('bad JSON throws as JSON.parse does', () => {
    expect(() => parseExact('{"a":')).toThrow()
    expect(() => parseExact('{"a":01}')).toThrow()
  })

  it('formats without changing a number', () => {
    expect(formatExact('{"id":12345678901234567890}')).toBe('{\n  "id": 12345678901234567890\n}')
  })

  it('says when a browser would change a number, and ignores one in a string', () => {
    expect(hasLongNumber('{"id":12345678901234567890}')).toBe(true)
    expect(hasLongNumber('{"id":"12345678901234567890","n":5}')).toBe(false)
  })
})

describe('what the server holds exactly', () => {
  it('whole numbers from i64\'s floor to u64\'s ceiling', () => {
    expect(serverKeepsNumbers('[18446744073709551615,-9223372036854775808,12345678901234567890]')).toBe(true)
    expect(serverKeepsNumbers('[18446744073709551616]')).toBe(false)
    expect(serverKeepsNumbers('[-9223372036854775809]')).toBe(false)
  })

  it.each(boundary)('$number: the server $server', ({ number, server }) => {
    expect(serverKeepsNumbers(`[${number}]`)).toBe(server === 'same')
  })

  it('decimals only as far as a float gives them back', () => {
    expect(serverKeepsNumbers('[1.10,0.000123456789012345,1e2]')).toBe(true)
    expect(serverKeepsNumbers('[1.2345678901234567]')).toBe(false)
    expect(serverKeepsNumbers('[1e999]')).toBe(false)
  })

  it('a number in a string is no number', () => {
    expect(serverKeepsNumbers('{"id":"99999999999999999999999"}')).toBe(true)
  })
})
