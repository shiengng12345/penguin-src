import { describe, expect, it } from 'vitest'

import type { SiteLists } from './siteLists'
import { PLACE_STORAGE_KEY, defaultPlace, keepPlace, placeOn, startPlace } from './defaultPlace'

const lists = (sites: Array<[string, boolean]>, pairs: Array<[string, string, boolean]>): SiteLists => ({
  environments: [],
  sites: sites.map(([code, active], version) => ({ code, name: code, active, version })),
  pairs: pairs.map(([site, environment, active]) => ({ site, environment, environment_name: environment, active, imported: false, version: 1 })),
})
const today = lists([['CP', true], ['BP', true]], [
  ['CP', 'PROD', true], ['CP', 'QAT', true], ['CP', 'UAT', true], ['BP', 'QAT', true],
])
const memory = (): Storage => {
  const items = new Map<string, string>()
  return { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value) } as Storage
}

describe('the request bar\'s first site and environment', () => {
  it('is the first site in the lists\' order with an environment on, and its first one, whatever its name (CP · PROD here)', () => {
    expect(defaultPlace(today)).toBe('CP/PROD')
    // No codes are written in: other lists get their own first pick.
    expect(defaultPlace(lists([['NP', false], ['ZM', true], ['XX', true]], [['ZM', 'PROD', true], ['ZM', 'UNK', true], ['XX', 'TEST', false], ['XX', 'DEV', true]]))).toBe('ZM/PROD')
    expect(defaultPlace(lists([['ZM', true]], [['ZM', 'PROD', true]]))).toBe('ZM/PROD')
    expect(defaultPlace(lists([['ZM', true]], [['ZM', 'PROD', false]]))).toBe('')
    expect(defaultPlace({ environments: [], sites: [], pairs: [] })).toBe('')
  })

  it('starts on the person\'s kept pick while it is still on, else on the rule', () => {
    const storage = memory()
    const key = PLACE_STORAGE_KEY
    expect(startPlace(today, key, storage)).toBe('CP/PROD')
    keepPlace(key, 'BP/QAT', storage)
    expect(startPlace(today, key, storage)).toBe('BP/QAT')
    // Nothing kept under the key: the rule.
    expect(startPlace(today, null, storage)).toBe('CP/PROD')
    // Switched off or gone since: back to the rule.
    const off = lists([['CP', true], ['BP', true]], [['CP', 'QAT', true], ['BP', 'QAT', false]])
    expect(placeOn(off, 'BP/QAT')).toBe(false)
    expect(startPlace(off, key, storage)).toBe('CP/QAT')
    expect(startPlace(lists([['CP', true], ['BP', false]], [['CP', 'QAT', true], ['BP', 'QAT', true]]), key, storage)).toBe('CP/QAT')
    // An empty or broken pick is never kept.
    keepPlace(key, '', storage)
    expect(storage.getItem(key)).toBe('BP/QAT')
  })

  it('a storage that throws keeps nothing and costs nothing', () => {
    const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('full') } } as unknown as Storage
    expect(() => keepPlace('k', 'BP/QAT', broken)).not.toThrow()
    expect(startPlace(today, 'k', broken)).toBe('CP/PROD')
  })
})
