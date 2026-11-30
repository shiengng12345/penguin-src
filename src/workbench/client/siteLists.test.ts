import { describe, expect, it } from 'vitest'

import {
  environmentChoices, offeredSites, offeredValues, siteListsOf, sitePairs, sitesWithEnvironment, unlanded, valueName,
  type SiteLists,
} from './siteLists'
import { listedEnvironments } from './penguinEnvironments'
import { resetSitesForTests, setSitesForTests, type Site } from '../sites/sitesApi'

const row = (code: string, active = true) => ({ code, name: code, active, version: 1 })
const QAT = { ...row('QAT'), name: 'QA test' }
const OLD = row('OLD', false)

const pair = (site: string, environment: string, active = true) =>
  ({ site, environment, environment_name: `${environment} name`, active, imported: false, version: 1 })

// CP has UAT and PROD; BP has UAT, and QAT switched off; ZP is off; NP has nothing switched on.
const LISTS: SiteLists = {
  environments: [row('UAT'), row('PROD'), row('QAT'), row('DEV')],
  sites: [row('CP'), row('BP'), row('ZP', false), row('NP')],
  pairs: [
    pair('CP', 'UAT'), pair('CP', 'PROD'),
    pair('BP', 'UAT'), pair('BP', 'QAT', false),
    pair('ZP', 'UAT'),
    pair('NP', 'DEV', false),
  ],
}
const codes = (choices: ReadonlyArray<{ value: string }>) => choices.map((choice) => choice.value)

describe('the site lists', () => {
  it('a person reads the name, and a code off the list as it is', () => {
    expect(valueName([QAT], 'QAT')).toBe('QA test')
    expect(valueName([QAT], 'GONE')).toBe('GONE')
    expect(valueName([QAT], null)).toBe('')
  })

  it('a form offers active values, and what this row already holds', () => {
    expect(offeredValues([QAT, OLD], undefined).map((one) => one.code)).toEqual(['QAT'])
    expect(offeredValues([QAT, OLD], 'OLD').map((one) => one.code)).toEqual(['QAT', 'OLD'])
  })

  it('a form offers a site only when it is on and has an environment on; the row\'s own site stays', () => {
    expect(offeredSites(LISTS).map((site) => site.code)).toEqual(['CP', 'BP'])
    expect(offeredSites(LISTS, 'ZP').map((site) => site.code)).toEqual(['CP', 'BP', 'ZP'])
  })

  it('a site offers its environments switched on, and the pair the row holds', () => {
    expect(sitePairs(LISTS, 'BP').map((one) => one.environment)).toEqual(['UAT'])
    expect(sitePairs(LISTS, 'BP', { site: 'BP', environment: 'QAT' }).map((one) => one.environment)).toEqual(['UAT', 'QAT'])
    expect(sitePairs(LISTS, 'CP', { site: 'BP', environment: 'QAT' }).map((one) => one.environment), 'held on another site').toEqual(['UAT', 'PROD'])
  })

  it('environments on offer: what every chosen site has; with none, what any offered site has; a filter lists them all', () => {
    expect(codes(environmentChoices(LISTS, ['CP']))).toEqual(['UAT', 'PROD'])
    expect(codes(environmentChoices(LISTS, ['CP', 'BP']))).toEqual(['UAT'])
    expect(codes(environmentChoices(LISTS, []))).toEqual(['UAT', 'PROD'])
    expect(codes(environmentChoices(LISTS, ['BP'], true)), 'a filter keeps switched-off ones').toEqual(['UAT', 'QAT'])
    expect(codes(environmentChoices(LISTS, [], true)), 'no one site: the dictionary').toEqual(['UAT', 'PROD', 'QAT', 'DEV'])
    expect(environmentChoices(LISTS, ['CP'])[0]!.label).toBe('UAT name')
  })

  it('sites on offer for an environment: the ones that have it switched on', () => {
    expect(sitesWithEnvironment(LISTS, 'PROD').map((site) => site.code)).toEqual(['CP'])
    expect(sitesWithEnvironment(LISTS, 'UAT').map((site) => site.code), 'ZP is off').toEqual(['CP', 'BP'])
    expect(sitesWithEnvironment(LISTS, 'QAT')).toEqual([])
    expect(sitesWithEnvironment(LISTS, '').map((site) => site.code)).toEqual(['CP', 'BP'])
  })

  it('lists every configured site with its environments, plus what a list already holds there, none marked by its name', () => {
    const env = (name: string, site?: string) => ({ id: `${site ?? ''}${name}`, name, color: 'green', variables: [], ...(site ? { site } : {}) })
    const site = (key: string, envs: string[]): Site => ({ key, environments: envs.map((one) => ({ env: one, vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null })) })
    const sites = [site('HOME', ['QAT']), site('CP', ['UAT', 'PROD']), site('NP', [])]
    setSitesForTests(sites)
    // An environment without a site is on no site, so no picker offers it.
    const lists = siteListsOf({ 'grpc-web': [env('QAT', 'HOME'), env('PROD', 'HOME'), env('NOSITE')], sdk: [env('qat', 'HOME')], grpc: [env('Dev box', 'HOME'), env('UAT', 'CP')] }, sites)
    expect(lists.sites.map((one) => one.code)).toEqual(['HOME', 'CP', 'NP'])
    expect(lists.pairs.map((one) => [one.site, one.environment])).toEqual([
      ['HOME', 'QAT'], ['HOME', 'PROD'], ['HOME', 'Dev_box'],
      ['CP', 'UAT'], ['CP', 'PROD'],
    ])
    expect(lists.pairs.some((one) => 'production' in one)).toBe(false)
    // The same env name is its own row per site.
    expect(environmentChoices(lists, ['CP']).map((one) => one.value)).toEqual(['UAT', 'PROD'])
    // What lands: list environments their site does not list yet, each under a code a site can hold, whatever its
    // name (one an old database or a v2 import put on a site: 测试, 预发, `_x`, a long one).
    const long = 'a'.repeat(40)
    const listed = listedEnvironments({ 'grpc-web': [env('QAT', 'HOME'), env('PROD', 'HOME'), env('_x', 'HOME'), env('测试', 'HOME'), env('预发', 'HOME'), env(long, 'HOME'), env(`${long}.`, 'HOME'), env('NOSITE')], sdk: [], grpc: [env('UAT', 'CP'), env('SIT', 'CP'), env('QAT', 'GONE')] })
    expect(unlanded(listed, sites)).toEqual([
      { site: 'HOME', env: 'PROD' }, { site: 'HOME', env: 'env_x' }, { site: 'HOME', env: 'env__' }, { site: 'HOME', env: 'env___2' },
      { site: 'HOME', env: 'a'.repeat(32) }, { site: 'HOME', env: `${'a'.repeat(30)}_2` }, { site: 'CP', env: 'SIT' },
    ])
    expect(listed.find((one) => one.code === 'env__')?.name).toBe('测试')
    resetSitesForTests()
  })
})

describe('the lists at scale', () => {
  it('stay linear in sites × environments (5000 sites build in well under a second)', () => {
    const env = (name: string) => ({ env: name, vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null })
    const sites: Site[] = Array.from({ length: 5000 }, (_, i) => ({ key: `S${i}`, environments: [env('QAT'), env('UAT'), env('PROD')] }))
    const empty = { 'grpc-web': [], grpc: [], sdk: [] }
    const started = performance.now()
    const lists = siteListsOf(empty, sites)
    const took = performance.now() - started
    expect(lists.pairs).toHaveLength(15_000)
    expect(lists.environments.map((e) => e.code)).toEqual(['QAT', 'UAT', 'PROD'])
    expect(took).toBeLessThan(1000)
  })
})
