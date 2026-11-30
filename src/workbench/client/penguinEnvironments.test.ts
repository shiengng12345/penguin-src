import { describe, expect, it } from 'vitest'

import {
  environmentCode, environmentRemovals, environmentRows, environmentValues, environmentWrites, keepCodes, listedEnvironments, listedFor,
  rowIdOf,
  type EnvironmentLists, type StoredEnvironment,
} from './penguinEnvironments'
import { resetSitesForTests, setSitesForTests, type Site } from '../sites/sitesApi'

const SITE = 'CP'

const env = (id: string, name: string, variables: Array<[string, string]>, color = 'green', site: string | null = SITE): StoredEnvironment =>
  ({ id, name, color, variables: variables.map(([key, value]) => ({ key, value })), ...(site ? { site } : {}) })

// Penguin's own shape today: one list per protocol, the same names in each, the gRPC list's URL a host:port.
const LISTS: EnvironmentLists = {
  'grpc-web': [env('w-qat', 'QAT', [['URL', 'https://qat.example.com'], ['x-env-tag', 'qat'], ['TOKEN', 'web-token']], 'blue'), env('w-prod', 'PROD', [['URL', 'https://example.com']])],
  sdk: [env('s-qat', 'qat', [['URL', 'https://qat-sdk.example.com'], ['SDK_ONLY', 'yes']])],
  grpc: [env('g-qat', 'QAT', [['URL', 'qat.internal:50051'], ['TOKEN', 'grpc-token']]), env('g-dev', 'Dev box', [['URL', 'localhost:50051']])],
}

describe('Penguin\'s environments as one site', () => {
  it('lists every name once, first seen first, as a code a tab can keep', () => {
    expect(listedEnvironments(LISTS)).toEqual([
      { site: 'CP', code: 'QAT', name: 'QAT' },
      { site: 'CP', code: 'PROD', name: 'PROD' },
      { site: 'CP', code: 'Dev_box', name: 'Dev box' },
    ])
    expect(environmentCode(' Staging 2 ')).toBe('Staging_2')
    expect(environmentCode('a/b')).toBe('a_b')
    // Two names that make one code stay two environments.
    expect(listedEnvironments({ 'grpc-web': [env('1', 'a b', []), env('2', 'a_b', [])], sdk: [], grpc: [] }).map((one) => one.code)).toEqual(['a_b', 'a_b_2'])
  })

  it('reads URL as the web address, a different JS-SDK URL as SDK_URL and the gRPC list\'s URL as GRPC_URL; any other name takes the first value', () => {
    const qat = listedFor(LISTS, { site: SITE, environment: 'QAT' })!
    expect(environmentValues(LISTS, qat)).toEqual([
      { key: 'URL', value: 'https://qat.example.com' },
      { key: 'x-env-tag', value: 'qat' },
      { key: 'TOKEN', value: 'web-token' },
      { key: 'SDK_URL', value: 'https://qat-sdk.example.com' },
      { key: 'SDK_ONLY', value: 'yes' },
      { key: 'GRPC_URL', value: 'qat.internal:50051' },
    ])
    // The same address in both web lists is one URL.
    const same: EnvironmentLists = { ...LISTS, sdk: [env('s-qat', 'QAT', [['URL', 'https://qat.example.com']])] }
    expect(environmentValues(same, qat).map((variable) => variable.key)).not.toContain('SDK_URL')
    expect(listedFor(LISTS, { site: 'OTHER', environment: 'QAT' })).toBeNull()
  })

  it('a tab reads its own protocol\'s list first, so a value that differs by protocol is the one it always had', () => {
    const qat = listedFor(LISTS, { site: SITE, environment: 'QAT' })!
    const grpc = environmentValues(LISTS, qat, 'grpc')
    expect(grpc.find((variable) => variable.key === 'TOKEN')?.value).toBe('grpc-token')
    // The web address is never the gRPC list's, nor the other way round.
    expect(grpc.find((variable) => variable.key === 'URL')?.value).toBe('https://qat.example.com')
    expect(grpc.find((variable) => variable.key === 'GRPC_URL')?.value).toBe('qat.internal:50051')
    expect(environmentValues(LISTS, qat, 'sdk').find((variable) => variable.key === 'URL')?.value).toBe('https://qat-sdk.example.com')
  })

  it('a gRPC list that names its own GRPC_URL keeps its URL a URL', () => {
    const lists: EnvironmentLists = { 'grpc-web': [], sdk: [], grpc: [env('g', 'QAT', [['URL', 'https://web'], ['GRPC_URL', 'h:1']])] }
    const qat = listedEnvironments(lists)[0]!
    expect(environmentValues(lists, qat)).toEqual([{ key: 'URL', value: 'https://web' }, { key: 'GRPC_URL', value: 'h:1' }])
  })

  it('gives one row per environment on the one site, with a version that changes with its values', () => {
    const rows = environmentRows(LISTS)
    expect(rows.map((row) => [row.id, row.site_code, row.environment_code, row.color])).toEqual([
      ['CP/QAT', 'CP', 'QAT', 'blue'], ['CP/PROD', 'CP', 'PROD', 'green'], ['CP/Dev_box', 'CP', 'Dev_box', 'green'],
    ])
    const changed = environmentRows({ ...LISTS, grpc: [env('g-qat', 'QAT', [['URL', 'qat.internal:50052']])] })
    expect(changed[0]!.version).not.toBe(rows[0]!.version)
    expect(environmentRows(LISTS)[0]!.version).toBe(rows[0]!.version)
  })
})

describe('a save writes back only what changed, where it belongs', () => {
  const qat = listedFor(LISTS, { site: SITE, environment: 'QAT' })!
  const values = environmentValues(LISTS, qat)
  const set = (key: string, value: string) => values.map((variable) => (variable.key === key ? { key, value } : variable))
  const byProtocol = (writes: ReturnType<typeof environmentWrites>) => Object.fromEntries(writes.map((write) => [write.protocol, write.environments]))
  let made = 0
  const makeId = () => `new-${made += 1}`

  it('different gRPC-Web and JS-SDK URLs: editing URL writes gRPC-Web only, and the JS-SDK URL is kept', () => {
    const writes = byProtocol(environmentWrites(LISTS, qat, set('URL', 'https://new.example.com'), makeId))
    expect(Object.keys(writes)).toEqual(['grpc-web'])
    expect(writes['grpc-web']![0]!.variables).toContainEqual({ key: 'URL', value: 'https://new.example.com' })
    // The other environments of a list are untouched, in place.
    expect(writes['grpc-web']![1]).toBe(LISTS['grpc-web'][1])
    // The JS-SDK address is edited as SDK_URL, into the JS-SDK list's URL only.
    const sdk = byProtocol(environmentWrites(LISTS, qat, set('SDK_URL', 'https://sdk2.example.com'), makeId))
    expect(Object.keys(sdk)).toEqual(['sdk'])
    expect(sdk.sdk![0]!.variables).toEqual([{ key: 'URL', value: 'https://sdk2.example.com' }, { key: 'SDK_ONLY', value: 'yes' }])
  })

  it('the same URL in gRPC-Web and JS-SDK: editing URL writes both; the gRPC list keeps its own address', () => {
    const lists: EnvironmentLists = { ...LISTS, sdk: [env('s-qat', 'qat', [['URL', 'https://qat.example.com'], ['SDK_ONLY', 'yes']])] }
    const values = environmentValues(lists, qat)
    const next = values.map((variable) => (variable.key === 'URL' ? { key: 'URL', value: 'https://new.example.com' } : variable))
    const writes = byProtocol(environmentWrites(lists, qat, next, makeId))
    expect(Object.keys(writes).sort()).toEqual(['grpc-web', 'sdk'])
    expect(writes.sdk![0]!.variables).toEqual([{ key: 'URL', value: 'https://new.example.com' }, { key: 'SDK_ONLY', value: 'yes' }])
  })

  it('the row\'s colour unchanged recolours nothing; a list new to the environment takes the row\'s colour', () => {
    // QAT is blue in gRPC-Web and green elsewhere: a value save passing no colour keeps both.
    const token = byProtocol(environmentWrites(LISTS, qat, set('TOKEN', 'one'), makeId))
    expect(token['grpc-web']![0]!.color).toBe('blue')
    expect(token.grpc![0]!.color).toBe('green')
    const prod = listedFor(LISTS, { site: SITE, environment: 'PROD' })!
    const added = byProtocol(environmentWrites({ ...LISTS, 'grpc-web': [env('w-prod', 'PROD', [], 'red')] }, prod, [{ key: 'URL', value: 'https://p' }], () => 'made'))
    expect(added.sdk!.at(-1)).toMatchObject({ id: 'made', color: 'red' })
  })

  it('GRPC_URL goes to the gRPC list\'s URL', () => {
    const writes = byProtocol(environmentWrites(LISTS, qat, set('GRPC_URL', 'qat.internal:6000'), makeId))
    expect(Object.keys(writes)).toEqual(['grpc'])
    expect(writes.grpc![0]!.variables).toEqual([{ key: 'URL', value: 'qat.internal:6000' }, { key: 'TOKEN', value: 'grpc-token' }])
  })

  it('another name goes to every list that has the environment; a value that differs by protocol stays until edited', () => {
    const writes = byProtocol(environmentWrites(LISTS, qat, [...values, { key: 'NEW', value: 'n' }], makeId))
    expect(Object.keys(writes).sort()).toEqual(['grpc', 'grpc-web', 'sdk'])
    expect(writes.grpc![0]!.variables).toContainEqual({ key: 'TOKEN', value: 'grpc-token' })
    expect(writes.grpc![0]!.variables).toContainEqual({ key: 'NEW', value: 'n' })
    // Editing TOKEN writes it everywhere it lives.
    const token = byProtocol(environmentWrites(LISTS, qat, set('TOKEN', 'one'), makeId))
    expect(token.grpc![0]!.variables).toContainEqual({ key: 'TOKEN', value: 'one' })
    expect(token['grpc-web']![0]!.variables).toContainEqual({ key: 'TOKEN', value: 'one' })
  })

  it('a name taken away leaves every list; nothing unchanged is written', () => {
    const writes = byProtocol(environmentWrites(LISTS, qat, values.filter((variable) => variable.key !== 'TOKEN'), makeId))
    expect(Object.keys(writes).sort()).toEqual(['grpc', 'grpc-web'])
    expect(writes.grpc![0]!.variables).toEqual([{ key: 'URL', value: 'qat.internal:50051' }])
    expect(environmentWrites(LISTS, qat, values, makeId)).toEqual([])
  })

  it('a list without the environment gets it when a value belongs there', () => {
    const dev = listedFor(LISTS, { site: SITE, environment: 'Dev_box' })!
    const writes = byProtocol(environmentWrites(LISTS, dev, [...environmentValues(LISTS, dev), { key: 'URL', value: 'http://localhost:8080' }], () => 'made'))
    expect(writes['grpc-web']!.at(-1)).toEqual({ id: 'made', name: 'Dev box', color: 'green', variables: [{ key: 'URL', value: 'http://localhost:8080' }], site: 'CP' })
    expect(writes.sdk!.at(-1)).toMatchObject({ name: 'Dev box', variables: [{ key: 'URL', value: 'http://localhost:8080' }] })
    expect(writes.grpc).toBeUndefined()
  })

  it('taking an environment away removes it from every list that has it', () => {
    const removals = byProtocol(environmentRemovals(LISTS, qat))
    expect(Object.keys(removals).sort()).toEqual(['grpc', 'grpc-web', 'sdk'])
    expect(removals['grpc-web']!.map((item) => item.id)).toEqual(['w-prod'])
    expect(removals.sdk).toEqual([])
  })
})

describe('environments on real sites', () => {
  const site = (key: string, envs: string[]): Site => ({ key, environments: envs.map((one) => ({ env: one, vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null })) })
  const sited = (id: string, name: string, where: string | undefined, url: string): StoredEnvironment => env(id, name, [['URL', url]], 'green', where ?? null)
  const lists: EnvironmentLists = {
    'grpc-web': [sited('a', 'QAT', undefined, 'https://local-qat'), sited('b', 'QAT', 'CP', 'https://cp-qat'), sited('c', 'qat', 'NP', 'https://np-qat')],
    sdk: [], grpc: [],
  }

  it('the same name on two sites is two environments, each with its own values; one without a site is not listed', () => {
    setSitesForTests([site('CP', ['QAT', 'UAT']), site('NP', ['QAT'])])
    expect(listedEnvironments(lists).map((one) => [one.site, one.code])).toEqual([['CP', 'QAT'], ['NP', 'QAT']])
    const rows = environmentRows(lists)
    expect(rows.map((row) => [row.id, row.variables[0]!.value])).toEqual([['CP/QAT', 'https://cp-qat'], ['NP/QAT', 'https://np-qat']])
    expect(listedFor(lists, { site: '', environment: 'QAT' })).toBeNull()
    // A tab keeps the site's spelling of the environment, whatever the list's.
    expect(listedFor(lists, { site: 'NP', environment: 'QAT' })!.code).toBe('QAT')
    expect(rowIdOf(listedFor(lists, { site: 'cp', environment: 'qat' })!)).toBe('CP/QAT')
    resetSitesForTests()
  })

  it('a site environment no list has yet can be saved to, and the new entry carries its site; an unknown pair is null', () => {
    setSitesForTests([site('CP', ['QAT', 'UAT'])])
    const uat = listedFor(lists, { site: 'CP', environment: 'UAT' })!
    expect(uat).toEqual({ site: 'CP', code: 'UAT', name: 'UAT' })
    expect(environmentValues(lists, uat)).toEqual([])
    const [write] = environmentWrites(lists, uat, [{ key: 'URL', value: 'https://cp-uat' }], () => 'new-1')
    expect(write!.environments.at(-1)).toEqual({ id: 'new-1', name: 'UAT', color: 'green', variables: [{ key: 'URL', value: 'https://cp-uat' }], site: 'CP' })
    expect(listedFor(lists, { site: 'CP', environment: 'PROD' })).toBeNull()
    expect(listedFor(lists, { site: 'ZP', environment: 'QAT' })).toBeNull()
    resetSitesForTests()
  })
})

describe('an environment keeps its code when the lists change', () => {
  const at = (id: string, name: string, extra: Partial<StoredEnvironment> = {}): StoredEnvironment => ({ ...env(id, name, []), ...extra })
  const codes = (lists: EnvironmentLists) => listedEnvironments(lists, SITE).map((one) => [one.name, one.code])

  it('a stored code wins; a code another name claimed first, or one a site cannot take, is ignored', () => {
    expect(codes({ 'grpc-web': [at('t', '测试'), at('p', '预发', { code: 'env__' })], sdk: [], grpc: [] })).toEqual([['测试', 'env___2'], ['预发', 'env__']])
    expect(codes({ 'grpc-web': [at('a', 'A', { code: 'X' }), at('b', 'B', { code: 'x' }), at('c', 'C', { code: '测' })], sdk: [], grpc: [] })).toEqual([['A', 'X'], ['B', 'B'], ['C', 'C']])
    // The first entry of a name with a stored code gives it, in whichever list.
    expect(codes({ 'grpc-web': [at('t', '测试'), at('p', '预发')], sdk: [at('s', '预发', { code: 'env__' })], grpc: [] })).toEqual([['测试', 'env___2'], ['预发', 'env__']])
  })

  it('placing 测试 before 预发 in a list, or adding it in a list read first, leaves 预发 on env__', () => {
    const before: EnvironmentLists = { 'grpc-web': [at('t', '测试', { site: undefined }), at('p', '预发')], sdk: [], grpc: [] }
    expect(codes(before)).toEqual([['预发', 'env__']])
    const placed: EnvironmentLists = { ...before, 'grpc-web': [at('t', '测试'), at('p', '预发')] }
    expect(codes(placed)).toEqual([['测试', 'env__'], ['预发', 'env___2']]) // what the lists alone would say
    const kept = keepCodes(listedEnvironments(before), placed)
    expect(kept['grpc-web'].find((one) => one.id === 'p')!.code).toBe('env__')
    expect(codes(kept)).toEqual([['测试', 'env___2'], ['预发', 'env__']])
    // A new one in gRPC-Web, read before JS-SDK's 预发.
    const sdkOnly: EnvironmentLists = { 'grpc-web': [], sdk: [at('s', '预发')], grpc: [] }
    const added = keepCodes(listedEnvironments(sdkOnly), { ...sdkOnly, 'grpc-web': [at('n', '测试')] })
    expect(codes(added)).toEqual([['测试', 'env___2'], ['预发', 'env__']])
  })

  it('nothing moved: the same lists back; a stale stored code in the way goes', () => {
    const lists: EnvironmentLists = { 'grpc-web': [at('q', 'QAT')], sdk: [], grpc: [] }
    expect(keepCodes(listedEnvironments(lists), lists)).toBe(lists)
    const before: EnvironmentLists = { 'grpc-web': [at('p', '预发')], sdk: [], grpc: [] }
    const after: EnvironmentLists = { 'grpc-web': [at('n', '测试', { code: 'env__' }), at('p', '预发')], sdk: [], grpc: [] }
    const kept = keepCodes(listedEnvironments(before), after)
    expect(kept['grpc-web'].find((one) => one.id === 'n')!.code).toBeUndefined()
    expect(codes(kept)).toEqual([['测试', 'env___2'], ['预发', 'env__']])
  })
})
