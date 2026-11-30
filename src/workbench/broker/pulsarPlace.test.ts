import { describe, expect, it } from 'vitest'

import type { Site } from '../sites/sitesApi'
import { placeName, placeOf, placeOfValue, placeValue } from './pulsarPlace'

const env = (name: string, pulsars: string[] = []) => ({ env: name, vaultUrl: null, argoUrl: null, pulsars, vaultStatus: null, argoStatus: null })
const SITES = [
  { key: 'CP', environments: [env('QAT', ['p1']), env('UAT')] },
  { key: 'NP', environments: [env('UAT', ['p2', 'p3'])] },
] as unknown as Site[]

describe('where a Pulsar is', () => {
  it('is the site × environment of the owner\'s it is bound to, or nowhere', () => {
    expect(placeOf(SITES, 'p1')).toEqual({ site: 'CP', env: 'QAT' })
    expect(placeOf(SITES, 'p3')).toEqual({ site: 'NP', env: 'UAT' })
    expect(placeOf(SITES, 'nobody')).toBeNull()
    // No site at all: every Pulsar is simply nowhere, and none is put under a site of Penguin's own.
    expect(placeOf([], 'p1')).toBeNull()
    expect(placeName({ site: 'CP', env: 'QAT' })).toBe('CP / QAT')
  })

  it('is one value in a select and comes back from it as it went in', () => {
    for (const place of [{ site: 'CP', env: 'QAT' }, { site: 'a-b_c', env: 'x-1' }]) expect(placeOfValue(placeValue(place))).toEqual(place)
    expect(placeValue(null)).toBe('')
    for (const none of ['', 'CP', '/QAT', 'CP/']) expect(placeOfValue(none)).toBeNull()
  })
})
