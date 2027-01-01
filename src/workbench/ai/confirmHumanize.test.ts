import { describe, expect, it } from 'vitest'

import { humanizePayload, humanValue, losesDigits } from './confirmHumanize'

describe('the confirm dialog’s generic humaniser', () => {
  it('turns each JSON value into the kind the dialog draws', () => {
    expect(humanValue(true)).toEqual({ kind: 'bool', value: true })
    expect(humanValue(['a', 1, null])).toEqual({ kind: 'list', items: ['a', '1', 'null'] })
    // One string stays one string: the AI sent text, not a list.
    expect(humanValue('player-private,promotion,ccms')).toEqual({ kind: 'text', text: 'player-private,promotion,ccms' })
    expect(humanValue('USD,100')).toEqual({ kind: 'text', text: 'USD,100' })
    expect(humanValue('two\nlines')).toEqual({ kind: 'code', text: 'two\nlines' })
    expect(humanValue(42)).toEqual({ kind: 'code', text: '42' })
    expect(humanValue(null)).toEqual({ kind: 'code', text: 'null' })
    expect(humanValue([{ a: 1 }])).toEqual({ kind: 'code', text: '[\n  {\n    "a": 1\n  }\n]' })
  })

  it('makes rows of a JSON object, nested objects indented under their own key, values in full', () => {
    const secret = 's3cr3t-'.repeat(100)
    const rows = humanizePayload(JSON.stringify({ job: 'FPMS_NT/X', parameters: { SITE: 'cp', FRONTEND: true, deep: { deeper: { deepest: { x: 1 } } } }, empty: {}, token: secret }))!
    expect(rows.map((r) => [r.rawKey, r.depth, r.group === true])).toEqual([
      ['job', 0, false], ['parameters', 0, true], ['SITE', 1, false], ['FRONTEND', 1, false],
      ['deep', 1, true], ['deeper', 2, true], ['deepest', 3, false], ['empty', 0, false], ['token', 0, false],
    ])
    expect(rows[6]!.value).toEqual({ kind: 'code', text: '{\n  "x": 1\n}' })
    expect(rows[7]!.value).toEqual({ kind: 'text', text: '{}' })
    expect(rows[8]!.value).toEqual({ kind: 'text', text: secret })
    // No guessed label: the key is the label, and it comes from the AI.
    expect(rows.every((r) => r.label.zh === r.rawKey && r.label.en === r.rawKey && r.source === 'ai' && r.change === null)).toBe(true)
  })

  it('leaves text that is not a JSON object to be shown as it is', () => {
    expect(humanizePayload('curl -X POST https://api.example.invalid')).toBeNull()
    expect(humanizePayload('')).toBeNull()
    expect(humanizePayload('[1,2]')).toBeNull()
    expect(humanizePayload('"text"')).toBeNull()
    expect(humanizePayload('{}')).toBeNull()
    expect(humanizePayload('{"a":1, (truncated)')).toBeNull()
  })

  it('shows the exact text, not rows, when a number would read differently from what is sent', () => {
    expect(humanizePayload('{"id":9007199254740993}')).toBeNull()
    expect(humanizePayload('{"order":{"snowflake":1234567890123456789}}')).toBeNull()
    expect(humanizePayload('{"rate":0.12345678901234567}')).toBeNull()
    expect(losesDigits(9007199254740993, undefined)).toBe(true)
    // Within a double's digits: rows, the value as sent.
    expect(humanizePayload('{"id":9007199254740991,"amount":137.5}')!.map((r) => r.value)).toEqual([{ kind: 'code', text: '9007199254740991' }, { kind: 'code', text: '137.5' }])
  })
})
