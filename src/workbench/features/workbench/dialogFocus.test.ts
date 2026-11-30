import { describe, expect, it } from 'vitest'

import { nextFocusIndex } from './dialogFocus'

describe('dialog focus trap', () => {
  it('wraps Tab and Shift+Tab inside the dialog', () => {
    expect(nextFocusIndex(3, 2, false)).toBe(0)
    expect(nextFocusIndex(3, 0, true)).toBe(2)
    expect(nextFocusIndex(3, -1, false)).toBe(0)
    expect(nextFocusIndex(3, -1, true)).toBe(2)
    expect(nextFocusIndex(0, 0, false)).toBe(-1)
  })
})
