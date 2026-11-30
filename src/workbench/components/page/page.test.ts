import { describe, expect, it } from 'vitest'

import { entityAt } from './page'

describe('useEntity', () => {
  const read = { key: 'connection-a', state: { state: 'found' as const, row: ['a'] } }

  it('a row read for one address is never shown under another: there it is still loading', () => {
    expect(entityAt(read, 'connection-a')).toBe(read.state)
    expect(entityAt(read, 'connection-b')).toEqual({ state: 'loading' })
  })

  it('nothing read yet is loading, and a reload of the same address keeps the row on screen', () => {
    expect(entityAt(null, 'connection-a')).toEqual({ state: 'loading' })
    expect(entityAt(read, 'connection-a')).toEqual({ state: 'found', row: ['a'] })
  })
})
