import { describe, expect, it } from 'vitest'

import {
  formatVariableTags, replaceVariables, variableNames, variableTagChanges, variableTitle, wholeVariable,
} from './variableFormat'

describe('variable tag format', () => {
  it('writes the spaced form for any name', () => {
    for (const tag of ['{{URL}}', '{{  URL  }}', '{{URL }}', '{{\tURL}}', '{{ URL }}']) expect(formatVariableTags(tag).text).toBe('{{ URL }}')
    expect(formatVariableTags('{{a_1}}/{{ b }}').text).toBe('{{ a_1 }}/{{ b }}')
  })

  it('leaves what the resolvers do not read as a tag', () => {
    for (const text of ['{{ URL', '{{URL', '{{', '}}', '{{}}', '{{ a-b }}', '{{a b}}', '{{{URL}}']) expect(formatVariableTags(text).text).toBe(text)
  })

  it('keeps a JSON body byte for byte around the tag', () => {
    const body = '{\n\t"a" :  1,"b":{{B}},   "c":"x {{C}} y",\n  "d":{"e":{{  E}}}\n}\n'
    expect(formatVariableTags(body).text).toBe('{\n\t"a" :  1,"b":{{ B }},   "c":"x {{ C }} y",\n  "d":{"e":{{ E }}}\n}\n')
    expect(variableTagChanges('{"a": {{ A }}}')).toEqual([])
  })

  it('moves the caret with the text', () => {
    expect(formatVariableTags('{{A}}/x', 7)).toEqual({ text: '{{ A }}/x', caret: 9 })
    expect(formatVariableTags('x/{{A}}', 1).caret).toBe(1)
    expect(formatVariableTags('x{{A}}y', 3).caret).toBe(8)
    expect(formatVariableTags('{{A}}{{B}}', 10).caret).toBe(14)
  })
  it('says what the variables in a text stand for', () => {
    const of = (name: string) => `value of ${name}`
    expect(variableTitle('plain', of)).toBeUndefined()
    expect(variableTitle('Bearer {{ TOKEN }}', of)).toBe('value of TOKEN')
    expect(variableTitle('{{A}}-{{ B }}-{{A}}', of)).toBe('A: value of A\nB: value of B')
  })
  it('reads names as the resolvers do, each once', () => {
    expect(variableNames('{{A}} {{ B }} {{A}} {{ a-b }} {{{C}}')).toEqual(['A', 'B'])
  })
  it('replaces only tags, and leaves the rest byte for byte', () => {
    expect(replaceVariables(' x={{ A }},\t{{ a-b }} ', () => '1')).toBe(' x=1,\t{{ a-b }} ')
  })
  it('tells a whole tag from one inside a text', () => {
    expect(wholeVariable('{{ A }}')).toBe('A')
    for (const text of ['x{{ A }}', '{{ A }}{{ B }}', '{{ A }}{{ A }}', '{{ a-b }}', '']) expect(wholeVariable(text)).toBeNull()
  })
})
