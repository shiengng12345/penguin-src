import { describe, expect, it } from 'vitest'

import { listState } from './bodyVariableCompletion'

// When the body's `{{` list is open (it always opens on `{{`, even with no variables; the rows and the
// "Add NAME" row come from the same VariableMenu as the plain inputs).

describe('the body {{ list', () => {
  const closed = { open: false, suppressed: null, typed: false, moved: false }
  it('opens when a name is typed in a tag (the generated `{{  }}` too), whatever was suppressed before', () => {
    expect(listState({ ...closed, tagStart: 6, typed: true })).toBe(true)
    expect(listState({ ...closed, tagStart: 6, typed: true, suppressed: 6 })).toBe(true)
  })
  it('opens when the caret moves into a tag, unless Escape shut it in that tag', () => {
    expect(listState({ ...closed, tagStart: 6, moved: true })).toBe(true)
    expect(listState({ ...closed, tagStart: 6, moved: true, suppressed: 6 })).toBe(false)
    expect(listState({ ...closed, tagStart: 9, moved: true, suppressed: 6 })).toBe(true)
  })
  it('follows the tag while open, closes outside one, and stays shut on a paste or format', () => {
    expect(listState({ ...closed, open: true, tagStart: 6 })).toBe(true)
    expect(listState({ ...closed, open: true, tagStart: null })).toBe(false)
    expect(listState({ ...closed, tagStart: 6 })).toBe(false)
  })
})
