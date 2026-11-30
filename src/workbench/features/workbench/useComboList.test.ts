import { describe, expect, it } from 'vitest'

import { wrapIndex } from './useComboList'

describe('wrapIndex', () => {
  it('moves and wraps at both ends', () => {
    expect(wrapIndex(0, 3, 1)).toBe(1)
    expect(wrapIndex(2, 3, 1)).toBe(0)
    expect(wrapIndex(0, 3, -1)).toBe(2)
  })
  it('from no highlight goes to an end; no rows, no highlight', () => {
    expect(wrapIndex(-1, 3, 1)).toBe(0)
    expect(wrapIndex(-1, 3, -1)).toBe(2)
    expect(wrapIndex(0, 0, 1)).toBe(-1)
  })
})
