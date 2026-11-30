import { describe, expect, it } from 'vitest'

import type { ClientEnvironment, ClientVariable } from './clientApi'
import type { SiteLists } from './siteLists'
import { deleteWrites, nameProblem, pageSites, valuesOf, variableRows, variableWrites } from './envVariables'

const mine = (id: string, environment: string, variables: ClientVariable[], site: string | null = 'BP'): ClientEnvironment =>
  ({ id, name: site ? null : 'old', site_code: site, environment_code: site ? environment : null, color: 'green', variables, version: 4 })
const lists = (sites: Array<[string, boolean]>, pairs: Array<[string, string, boolean]>): SiteLists => ({
  environments: [],
  sites: sites.map(([code, active], version) => ({ code, name: code, active, version })),
  pairs: pairs.map(([site, environment, active]) => ({ site, environment, environment_name: environment, active, imported: false, version: 1 })),
})

describe('Environments as site tables of variables', () => {
  it('lists sites in the lists\' order with their environments switched on, and leaves out sites with none', () => {
    const shown = pageSites(lists([['CP', true], ['BP', true], ['NP', true], ['ZM', false]], [
      ['BP', 'PROD', false], ['BP', 'QAT', true], ['BP', 'UAT', true],
      ['CP', 'QAT', true], ['NP', 'QAT', false], ['ZM', 'QAT', true],
    ]))
    expect(shown.map((site) => [site.code, site.environments])).toEqual([['CP', ['QAT']], ['BP', ['QAT', 'UAT']]])
  })

  it('lists each name of the site once, in the site\'s environment order, and only that site\'s sets', () => {
    const rows = variableRows('BP', ['QAT', 'UAT'], [mine('u', 'UAT', [{ key: 'TOKEN', value: 'u' }]), mine('m', 'QAT', [{ key: 'URL', value: 'x' }, { key: 'token', value: 'mine' }]), mine('o', 'QAT', [{ key: 'ELSEWHERE', value: 'v' }], 'CP')])
    expect(rows.map((row) => row.name)).toEqual(['URL', 'token'])
    expect(variableRows('BP', ['QAT'], [])).toEqual([])
  })

  it('reads one value per environment and writes only the sets that changed, keeping everything else', () => {
    const sets = [mine('q', 'QAT', [{ key: 'A', value: '1' }, { key: 'URL', value: 'q' }, { key: 'B', value: '2' }]), mine('u', 'UAT', [{ key: 'URL', value: 'u' }])]
    expect(valuesOf(sets, 'url', ['QAT', 'UAT', 'STRESS'])).toEqual({ QAT: 'q', UAT: 'u', STRESS: '' })
    const writes = variableWrites(sets, 'URL', 'URL', { QAT: 'q', UAT: 'u2', STRESS: 's' }, (key, value) => ({ key, value }))
    expect(writes.map((write) => [write.environment, write.set?.id ?? null, write.variables])).toEqual([
      ['UAT', 'u', [{ key: 'URL', value: 'u2' }]],
      ['STRESS', null, [{ key: 'URL', value: 's' }]],
    ])
    // Emptying a field takes the name out of that set only; the set's other names stay in their places.
    expect(variableWrites(sets, 'URL', 'URL', { QAT: '', UAT: 'u' }, (key, value) => ({ key, value }))).toEqual([
      { environment: 'QAT', set: sets[0], variables: [{ key: 'A', value: '1' }, { key: 'B', value: '2' }] },
    ])
  })

  it('a rename moves the name in place, also in an environment the form does not show; a delete takes it out everywhere', () => {
    const sets = [mine('q', 'QAT', [{ key: 'TOKEN', value: 't' }, { key: 'X', value: 'x' }]), mine('p', 'PROD', [{ key: 'TOKEN', value: 'p' }])]
    const renamed = variableWrites(sets, 'TOKEN', ' MY_TOKEN ', { QAT: 't' }, (key, value) => ({ key, value }))
    expect(renamed.map((write) => [write.environment, write.variables])).toEqual([
      ['QAT', [{ key: 'MY_TOKEN', value: 't' }, { key: 'X', value: 'x' }]],
      ['PROD', [{ key: 'MY_TOKEN', value: 'p' }]],
    ])
    expect(deleteWrites(sets, 'token').map((write) => [write.environment, write.variables])).toEqual([['QAT', [{ key: 'X', value: 'x' }]], ['PROD', []]])
    // Nothing typed for a new name: no set is made.
    expect(variableWrites([], null, 'NEW', { QAT: '' }, (key, value) => ({ key, value }))).toEqual([])
  })

  it('refuses an empty name and a name already used', () => {
    const sets = [mine('q', 'QAT', [{ key: 'URL_1', value: 'a' }, { key: 'X', value: 'x' }])]
    expect(nameProblem('  ', null, sets)).toBe('empty')
    expect(nameProblem('url_1', null, sets)).toBe('taken')
    expect(nameProblem('URL_1', 'URL_1', sets)).toBeNull()
    // Renaming X onto URL_1 would fold two values of one set into one name.
    expect(nameProblem('URL_1', 'X', sets)).toBe('taken')
    expect(nameProblem('TOKEN', null, sets)).toBeNull()
  })

  it('a rename that stopped half way can be finished: the two names never share a set', () => {
    // TOKEN -> MY_TOKEN saved for QAT, refused for UAT: UAT still holds TOKEN.
    const sets = [mine('q', 'QAT', [{ key: 'MY_TOKEN', value: 'q' }]), mine('u', 'UAT', [{ key: 'TOKEN', value: 'u' }])]
    expect(nameProblem('MY_TOKEN', 'TOKEN', sets)).toBeNull()
    const writes = variableWrites(sets, 'TOKEN', 'MY_TOKEN', valuesOf(sets, 'TOKEN', ['QAT', 'UAT']), (key, value) => ({ key, value }))
    expect(writes.map((write) => [write.environment, write.variables])).toEqual([['UAT', [{ key: 'MY_TOKEN', value: 'u' }]]])
  })

  it('keeps an empty slot that was not touched, in a shown environment and one now off, also through a rename', () => {
    const sets = [mine('q', 'QAT', [{ key: 'TOKEN', value: 'q' }]), mine('u', 'UAT', [{ key: 'TOKEN', value: '' }]), mine('p', 'PROD', [{ key: 'TOKEN', value: '' }])]
    const make = (key: string, value: string): ClientVariable => ({ key, value })
    // Only QAT changed: only QAT is written; UAT's and PROD's slots stay.
    expect(variableWrites(sets, 'TOKEN', 'TOKEN', { QAT: 'q2', UAT: '' }, make).map((write) => write.environment)).toEqual(['QAT'])
    // A rename carries every slot along.
    expect(variableWrites(sets, 'TOKEN', 'API_TOKEN', { QAT: 'q', UAT: '' }, make).map((write) => [write.environment, write.variables])).toEqual([
      ['QAT', [make('API_TOKEN', 'q')]], ['UAT', [make('API_TOKEN', '')]], ['PROD', [make('API_TOKEN', '')]],
    ])
    // Emptying a value that was set takes the name out of that set.
    expect(variableWrites(sets, 'TOKEN', 'TOKEN', { QAT: '', UAT: '' }, make)).toEqual([{ environment: 'QAT', set: sets[0], variables: [] }])
  })
})
