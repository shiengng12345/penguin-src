import { describe, expect, it } from 'vitest'

import { templateBody } from './templateBody'

describe('what a message gives a new one', () => {
  it('its whole text, exact, when the server gives it; else the parsed whole, and says so', () => {
    expect(templateBody({ value: { n: 1 }, text: '{"n":1.0}' })).toEqual({ body: '{"n":1.0}', literal: true })
    expect(templateBody({ value: { n: 1 }, text: '{"n":9007199254740993}' })).toEqual({ body: '{"n":9007199254740993}', literal: true })
    expect(templateBody({ value: { n: 1 } })).toEqual({ body: '{\n  "n": 1\n}', literal: false })
  })
})
