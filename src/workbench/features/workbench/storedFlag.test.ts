import { describe, expect, it } from 'vitest'

import { getPersistedValue } from '@/lib/app-persistence'
import { readFlag, writeFlag, type FlagStorage } from './storedFlag'

function memory(): FlagStorage & { items: Map<string, string> } {
  const items = new Map<string, string>()
  return { get: (key) => items.get(key) ?? null, set: (key, value) => { items.set(key, value) }, remove: (key) => { items.delete(key) }, items }
}

describe('a flag kept for one person', () => {
  it('is written as "1", read back, and removed when off', () => {
    const store = memory()
    expect(readFlag('a', store)).toBe(false)
    writeFlag('a', true, store)
    expect(store.items.get('a')).toBe('1')
    expect(readFlag('a', store)).toBe(true)
    writeFlag('a', false, store)
    expect(store.items.has('a')).toBe(false)
    expect(readFlag('a', store)).toBe(false)
  })

  it('is per key: one person\'s choice is not another\'s', () => {
    const store = memory()
    writeFlag('panel:alice', true, store)
    expect(readFlag('panel:bob', store)).toBe(false)
  })

  it('never throws when storage is missing or refuses', () => {
    const refusing: FlagStorage = { get: () => { throw new Error('denied') }, set: () => { throw new Error('quota') }, remove: () => { throw new Error('denied') } }
    expect(readFlag('a', refusing)).toBe(false)
    expect(() => writeFlag('a', true, refusing)).not.toThrow()
    expect(() => writeFlag('a', false, refusing)).not.toThrow()
    expect(readFlag('a', null)).toBe(false)
    expect(() => writeFlag('a', true, null)).not.toThrow()
  })

  it('lives in Penguin\'s app storage by default', () => {
    writeFlag('penguin.test.flag', true)
    expect(getPersistedValue('penguin.test.flag')).toBe('1')
    expect(readFlag('penguin.test.flag')).toBe(true)
    writeFlag('penguin.test.flag', false)
    expect(getPersistedValue('penguin.test.flag')).toBeNull()
  })
})
