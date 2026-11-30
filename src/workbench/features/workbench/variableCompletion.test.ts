import { describe, expect, it } from 'vitest'

import { autoClose, emptyTagAt, offersAdd, pickName, sameTag, rankRows, secondBrace, stepOver, tagAt, variableRows } from './variableCompletion'

describe('the rows a {{ list offers', () => {
  const rows = variableRows({
    personal: [{ key: 'URL', value: 'https://stg.example' }, { key: 'PLAYER_ID', value: '1002931' }, { key: 'token', value: 'mine' }, { key: 'AMOUNT', value: '1' }, { key: 'bad name', value: 'x' }],
    request: [{ key: 'amount', value: '' }],
  })

  it('one row per name, the value a send uses: request, then mine; names without case', () => {
    expect(rows.map((row) => [row.name, row.value, row.source])).toEqual([
      ['PLAYER_ID', '1002931', 'personal'], ['token', 'mine', 'personal'], ['URL', 'https://stg.example', 'personal'],
      // A blank request value still wins, and says what it hides.
      ['amount', '', 'request'],
    ])
    expect(rows.find((row) => row.name === 'amount')!.overrides).toEqual(['personal'])
    expect(rows.find((row) => row.name === 'token')!.overrides).toEqual([])
  })

  it('has no source but mine and the request\'s own', () => {
    expect(new Set(rows.map((row) => row.source))).toEqual(new Set(['personal', 'request']))
  })

  it('ranks names starting with what is typed first, then names containing it', () => {
    const more = variableRows({ personal: [{ key: 'GRPC_URL', value: '' }, { key: 'URL', value: '' }, { key: 'URL_B', value: '' }], request: [] })
    expect(rankRows(more, 'url').map((row) => row.name)).toEqual(['URL', 'URL_B', 'GRPC_URL'])
    expect(rankRows(more, '  ').map((row) => row.name)).toEqual(['GRPC_URL', 'URL', 'URL_B'])
    expect(rankRows(more, 'zz')).toEqual([])
  })
})

describe('typing {{', () => {
  it('the second brace closes the tag with the caret inside; a third brace or a lone one does not', () => {
    expect(autoClose('abc{', '')).toEqual({ insert: '{  }}', caret: 2, replaceAfter: 0 })
    expect(autoClose('abc', '')).toBeNull()
    expect(autoClose('a{{', '')).toBeNull()
    // An editor that already paired the first brace: its `}` is taken in, no surplus closer.
    expect(autoClose('"{', '}"')).toEqual({ insert: '{  }}', caret: 2, replaceAfter: 1 })
    expect(autoClose('{', '}}')).toEqual({ insert: '{  }}', caret: 2, replaceAfter: 0 })
  })

  it('finds the tag around the caret, open or closed; after the final }} is outside', () => {
    const text = 'https://{{ UR }}/x'
    expect(tagAt(text, 11)).toEqual({ from: 8, to: 16, query: 'UR' })
    expect(tagAt(text, 13)).toEqual({ from: 8, to: 16, query: 'UR' })
    expect(tagAt(text, 16)).toBeNull()
    expect(tagAt('{{ AB', 5)).toEqual({ from: 0, to: 5, query: 'AB' })
    expect(tagAt('{{  }}', 3)).toEqual({ from: 0, to: 6, query: '' })
    expect(tagAt('{{{ X }}', 4)).toBeNull()
    expect(tagAt('{{ a b }}', 4)).toBeNull()
    // Unicode before the caret: offsets are UTF-16, as inputs and CodeMirror count them.
    expect(tagAt('é😀{{ X }}', 6)).toEqual({ from: 3, to: 10, query: 'X' })
  })

  it('a pick writes the spaced tag and leaves the text around it byte for byte', () => {
    expect(pickName('a{{ UR }}b', { from: 1, to: 9 }, 'URL')).toEqual({ text: 'a{{ URL }}b', caret: 10 })
    expect(pickName('"{{ P', { from: 1, to: 5 }, 'PLAYER_ID')).toEqual({ text: '"{{ PLAYER_ID }}', caret: 16 })
  })

  it('} steps over a generated closer only; Backspace removes an empty generated tag whole', () => {
    expect(stepOver('{{ X }}', 4, { from: 4, to: 7 })).toBe(7)
    expect(stepOver('{{ X }}', 4, null)).toBeNull()
    expect(stepOver('{{ X }} y', 9, { from: 4, to: 7 })).toBeNull()
    // Typing both braces: the second one, right after the step-over, is taken in too.
    expect(secondBrace('{{ X }}', 7, 7)).toBe(true)
    expect(secondBrace('{{ X }}', 7, null)).toBe(false)
    expect(secondBrace('{{ X }} y', 9, 7)).toBe(false)
    expect(secondBrace('a}', 2, 2)).toBe(false)
    expect(emptyTagAt('a{{  }}b', 4)).toEqual({ from: 1, to: 7 })
    expect(emptyTagAt('a{{ X }}b', 4)).toBeNull()
    expect(emptyTagAt('{{{  }}', 4)).toBeNull()
  })
})

describe('the "+ Add NAME" entry', () => {
  const rows = variableRows({ personal: [{ key: 'URL', value: 'x' }], request: [] })
  it('is offered for a new name and with nothing typed, not for a name already there (any case)', () => {
    expect(offersAdd(rows, 'HELLO')).toBe(true)
    expect(offersAdd(rows, '')).toBe(true)
    expect(offersAdd([], '')).toBe(true)
    expect(offersAdd(rows, 'url')).toBe(false)
    expect(offersAdd(rows, ' URL ')).toBe(false)
  })
})

describe('the tag an add form writes into, found again after the field re-spaced its tags', () => {
  it('is the same count of {{ in, with its closer when it has one; gone when the tags are fewer', () => {
    const before = 'x{{A}}/{{NE'
    const after = 'x{{ A }}/{{NE'
    expect(sameTag(before, before.lastIndexOf('{{'), after)).toEqual({ from: after.lastIndexOf('{{'), to: after.length })
    expect(sameTag('{{A}}/{{ B }}', 6, '{{ A }}/{{ B }}')).toEqual({ from: 8, to: 15 })
    expect(sameTag('{{A}}/{{B', 6, 'gone')).toBeNull()
  })
})
