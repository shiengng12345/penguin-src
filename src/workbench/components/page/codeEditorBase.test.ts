import { describe, expect, it } from 'vitest'

import { editorEcho } from './codeEditorBase'

describe('editorEcho', () => {
  it('an old answer after more typing is not a change from outside', () => {
    const echo = editorEcho()
    expect(echo.received('')).toBe(true)
    expect(echo.tell('a')).toBe(true)
    expect(echo.tell('ab')).toBe(true)
    expect(echo.received('a')).toBe(false)
    expect(echo.received('ab')).toBe(false)
  })

  it('answers out of order leave the newer text alone', () => {
    const echo = editorEcho()
    echo.tell('a')
    echo.tell('ab')
    expect(echo.received('ab')).toBe(false)
    expect(echo.received('a')).toBe(false)
  })

  it('repeated text: each answer of a, ab, a is an answer', () => {
    const echo = editorEcho()
    echo.tell('a')
    echo.tell('ab')
    expect(echo.tell('a')).toBe(true)
    expect(echo.received('a')).toBe(false)
    expect(echo.received('ab')).toBe(false)
    expect(echo.received('a')).toBe(false)
  })

  it('a value the editor never said comes from outside', () => {
    const echo = editorEcho()
    echo.tell('a')
    expect(echo.received('from the page')).toBe(true)
    // Writing that value into the editor does not tell the page again.
    expect(echo.tell('from the page')).toBe(false)
  })

  it('once quiet, a text typed earlier is the page speaking', () => {
    const echo = editorEcho()
    echo.tell('a')
    echo.tell('ab')
    expect(echo.answered('a')).toBe(false)
    expect(echo.answered('ab')).toBe(true)
    echo.quiet()
    expect(echo.received('a')).toBe(true)
    expect(echo.tell('a')).toBe(false)
  })
})
