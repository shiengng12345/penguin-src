import { describe, expect, it } from 'vitest'

import { variableTarget } from './VariableAddForm'

describe('where a value from "+ Add NAME" goes', () => {
  it('my own for the site and environment; the request\'s own with none chosen', () => {
    expect(variableTarget()).toBe('mine')
    expect(variableTarget(true)).toBe('mine')
    expect(variableTarget(false)).toBe('request')
  })
})
