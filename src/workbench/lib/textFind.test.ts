import { describe, expect, it } from 'vitest'

import { MAX_FIND_MATCHES, findAnyMatches, findMatches } from './textFind'

const plain = { matchCase: false, wholeWord: false }

describe('find in a response body', () => {
  it('ignores case unless asked', () => {
    expect(findMatches('App app APP', 'app', plain)).toEqual([[0, 3], [4, 7], [8, 11]])
    expect(findMatches('App app APP', 'APP', { ...plain, matchCase: true })).toEqual([[8, 11]])
  })

  it('matches whole words only when asked, with any punctuation around them', () => {
    const body = '"appId": "APP", "app_name": "apps", app.'
    expect(findMatches(body, 'app', plain)).toHaveLength(5)
    expect(findMatches(body, 'app', { ...plain, wholeWord: true }).map(([start, end]) => body.slice(start, end))).toEqual(['APP', 'app'])
    expect(findMatches('naïveté naïve', 'naïve', { ...plain, wholeWord: true })).toEqual([[8, 13]])
  })

  it('keeps the offsets of the text as given, and judges word edges on whole characters (Codex)', () => {
    // İ lower-cases to two code units: offsets must still point into the original text.
    expect(findMatches('İapp', 'app', plain)).toEqual([[1, 4]])
    expect(findMatches('xİAPPy', 'app', plain)).toEqual([[2, 5]])
    // 𐐀 is one letter in two code units: "app" right after it is not a word of its own.
    expect(findMatches('𐐀app', 'app', { ...plain, wholeWord: true })).toEqual([])
    expect(findMatches('𐐀 app', 'app', { ...plain, wholeWord: true })).toEqual([[3, 6]])
    // A query that is not a pattern: its characters are matched as they are.
    expect(findMatches('a.b a+b (x)', 'a+b', plain)).toEqual([[4, 7]])
    expect(findMatches('a.b a+b (x)', '(x)', { ...plain, wholeWord: true })).toEqual([[8, 11]])
  })

  it('never overlaps two matches, as an editor does', () => {
    expect(findMatches('aaaa', 'aa', plain)).toEqual([[0, 2], [2, 4]])
    expect(findMatches('aaa', 'aa', plain)).toEqual([[0, 2]])
  })

  it('finds nothing for an empty query, and stops counting at the limit', () => {
    expect(findMatches('anything', '', plain)).toEqual([])
    expect(findMatches('x'.repeat(MAX_FIND_MATCHES + 5), 'x', plain)).toHaveLength(MAX_FIND_MATCHES)
  })
})

describe('find any of several terms (the SLS find box: "quoted" phrases and AND)', () => {
  it('every occurrence of each term, left to right, never two that overlap; where two start at one place the longer wins', () => {
    const text = 'order id 12345, ORDER ID again: 12345'
    expect(findAnyMatches(text, ['order id', '12345'], plain).map(([start, end]) => text.slice(start, end))).toEqual(['order id', '12345', 'ORDER ID', '12345'])
    expect(findAnyMatches('order id', ['order', 'order id'], plain)).toEqual([[0, 8]])
    expect(findAnyMatches('a.b a+b', ['a+b', '.'], plain)).toEqual([[1, 2], [4, 7]])
  })

  it('one term finds what findMatches finds; empty terms are left out', () => {
    for (const [text, query] of [['App app APP', 'app'], ['aaaa', 'aa'], ['İapp', 'app'], ['naïveté naïve', 'naïve']] as const) {
      expect(findAnyMatches(text, [query], plain)).toEqual(findMatches(text, query, plain))
      expect(findAnyMatches(text, [query], { matchCase: true, wholeWord: true })).toEqual(findMatches(text, query, { matchCase: true, wholeWord: true }))
    }
    expect(findAnyMatches('anything', [], plain)).toEqual([])
    expect(findAnyMatches('anything', ['', 'thing'], plain)).toEqual([[3, 8]])
    expect(findAnyMatches('x'.repeat(MAX_FIND_MATCHES + 5), ['x', 'y'], plain)).toHaveLength(MAX_FIND_MATCHES)
  })
})
