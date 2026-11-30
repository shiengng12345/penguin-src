import { describe, expect, it } from 'vitest'

import { fuzzyFilter, fuzzyMatch, fuzzyRank } from './fuzzy'

describe('fuzzy search (every search bar)', () => {
  it('matches the letters in order anywhere, case ignored', () => {
    expect(fuzzyMatch('si', 'Shieng')).toBe(true)
    expect(fuzzyMatch('shn', 'Shieng')).toBe(true)
    expect(fuzzyMatch('SHIENG', 'shieng@example.com')).toBe(true)
    expect(fuzzyMatch('sx', 'Shieng')).toBe(false)
    expect(fuzzyMatch('ngs', 'Shieng')).toBe(false)
    expect(fuzzyMatch('', 'anything')).toBe(true)
    expect(fuzzyMatch('  ', 'anything')).toBe(true)
  })

  it('ranks whole, starts-with, contains, then scattered', () => {
    expect(fuzzyRank('admin', 'Admin')).toBe(0)
    expect(fuzzyRank('adm', 'admin')).toBe(1)
    expect(fuzzyRank('min', 'admin')).toBe(2)
    expect(fuzzyRank('ain', 'admin')).toBe(3)
    expect(fuzzyRank('zz', 'admin')).toBeNull()
  })

  it('filters best first and keeps the list order among equals', () => {
    const names = ['sub-admin', 'Administrator', 'cashier', 'admin', 'a-d-m-i-n']
    expect(fuzzyFilter(names, 'admin', (name) => name)).toEqual(['admin', 'Administrator', 'sub-admin', 'a-d-m-i-n'])
    expect(fuzzyFilter(names, '', (name) => name)).toEqual(names)
    expect(fuzzyFilter(names, 'xyz', (name) => name)).toEqual([])
  })
})
