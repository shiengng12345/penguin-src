import { describe, expect, it, vi } from 'vitest'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

import { editorEcho, foundMarks, showFound } from './codeEditorBase'

describe('showFound', () => {
  it('brings the whole current match into view, centred, with room on either side (not just its start)', () => {
    const scroll = vi.spyOn(EditorView, 'scrollIntoView')
    const doc = `short\n${'x'.repeat(300)}needle`
    const view = new EditorView({ state: EditorState.create({ doc, extensions: [foundMarks] }), parent: document.body })
    const from = doc.indexOf('needle')
    try {
      showFound(view, { matches: [{ from, to: from + 6 }], at: 0 }, true)
      expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ from, to: from + 6 }), { y: 'center', xMargin: 24 })
    } finally {
      view.destroy()
      scroll.mockRestore()
    }
  })
})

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
