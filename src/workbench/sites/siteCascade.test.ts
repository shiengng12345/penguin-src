import { beforeEach, describe, expect, it, vi } from 'vitest'

type Args = Record<string, unknown>
const ipc = vi.hoisted(() => ({ calls: [] as Array<[string, Args]>, handlers: new Map<string, (args: Args) => unknown>() }))
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
  invoke: vi.fn(async (cmd: string, args: Args = {}) => {
    ipc.calls.push([cmd, args])
    const handler = ipc.handlers.get(cmd)
    if (handler) return handler(args)
    if (cmd === 'db_list_app_values') return {}
    // Penguin's store reads its saved requests and history at start: none here.
    if (cmd.startsWith('db_list_')) return []
    if (cmd.startsWith('db_count_')) return 0
    if (cmd.startsWith('db_')) return null
    throw new Error(`no stand-in for ${cmd}`)
  }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))

import { createEnvironment as createRestEnvironment, createProject, loadEnvironments, loadEnvVars, restVariablesFor, saveRestVariables, upsertEnvVar } from '@/components/rest/rest-storage'
import { resetRestStoreForTests } from '@/components/rest/rest-store'
import { useAppStore } from '@/lib/store'
import { SIGNING_KEY_SET } from '../client/requestSigning'
import { act, renderHook } from '@testing-library/react'
import { useSiteLists } from '../client/siteLists'
import { removeSite, removeSiteEnv, renameSite, saveSiteEnv } from './siteCascade'
import { resetSitesForTests, setSitesForTests, type Site } from './sitesApi'
import { getPersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { onPlaceRenamed, tabStorageKey } from '../client/clientTabs'
import { PLACE_STORAGE_KEY, placeOn } from '../client/defaultPlace'
import { pairValues } from '../client/environmentPair'
import { siteListsOf } from '../client/siteLists'

const site = (key: string, envs: string[]): Site => ({ key, environments: envs.map((env) => ({ env, vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null })) })
const stored = (id: string, name: string, where?: string) => ({ id, name, color: 'green', variables: [{ key: 'URL', value: id }], ...(where ? { site: where } : {}) })

beforeEach(() => {
  ipc.calls.length = 0
  ipc.handlers.clear()
  resetSitesForTests()
  resetRestStoreForTests()
  useAppStore.setState({ grpcWebEnvironments: [stored('l', 'QAT'), stored('c', 'QAT', 'CP'), stored('n', 'QAT', 'NP')] as never, grpcEnvironments: [], sdkEnvironments: [] })
  setSitesForTests([site('HOME', ['QAT']), site('CP', ['QAT']), site('NP', ['QAT'])])
})

const sitesOf = () => useAppStore.getState().grpcWebEnvironments.map((one) => [one.id, (one as { site?: string }).site])

describe('renaming and removing: Rust moves the lists, this window reads them again', () => {
  const lists = new Map<string, string>()
  const restRows = { environments: [] as unknown[] }
  beforeEach(() => {
    lists.clear()
    restRows.environments = []
    ipc.handlers.set('db_get_app_value', (args) => lists.get(args.key as string) ?? null)
    ipc.handlers.set('rest_store_load', () => ({ environments: restRows.environments }))
  })

  it('a site removed (by the page or the AI) shows what Rust left, and its signing keys leave the keychain', async () => {
    useAppStore.setState({ grpcWebEnvironments: [stored('c', 'QAT', 'CP'), { ...stored('n', 'QAT', 'NP'), variables: [{ key: 'HMAC_PAY_KEY', value: SIGNING_KEY_SET }] }] as never })
    ipc.handlers.set('sites_delete', () => {
      lists.set('penguin-grpc-web-environments', JSON.stringify([stored('c', 'QAT', 'CP')]))
      restRows.environments = [{ id: 'r1', projectId: 'p', name: 'QAT', site: 'CP' }]
      return [site('CP', ['QAT'])]
    })
    ipc.handlers.set('signing_delete', () => null)
    await removeSite('NP')
    expect(sitesOf()).toEqual([['c', 'CP']])
    expect(loadEnvironments().map((one) => one.id)).toEqual(['r1'])
    const order = ipc.calls.map(([cmd]) => cmd)
    expect(order.indexOf('sites_delete')).toBeLessThan(order.indexOf('db_get_app_value'))
    expect(ipc.calls.find(([cmd]) => cmd === 'signing_delete')![1]).toEqual({ envId: 'n', variable: 'HMAC_PAY_KEY' })
  })

  it('a refusal in Rust reads nothing again and changes nothing', async () => {
    ipc.handlers.set('sites_upsert', () => { throw new Error('Site NP already exists') })
    await expect(renameSite('CP', 'NP')).rejects.toThrow('already exists')
    expect(sitesOf()).toEqual([['l', undefined], ['c', 'CP'], ['n', 'NP']])
    expect(ipc.calls.some(([cmd]) => cmd === 'db_get_app_value' || cmd === 'rest_store_load')).toBe(false)
  })

  it('a value saved just before is written before Rust moves the site', async () => {
    let seen: string | undefined
    ipc.handlers.set('db_set_app_value', (args) => { lists.set(args.key as string, args.value as string) })
    ipc.handlers.set('sites_upsert', () => {
      seen = lists.get('penguin-grpc-web-environments')
      lists.set('penguin-grpc-web-environments', seen!.replace('"CP"', '"CP1"'))
      return [site('CP1', ['QAT'])]
    })
    const { persistEnvironmentSnapshot } = await import('@/lib/environment-persistence')
    const next = [stored('c', 'QAT', 'CP')]
    useAppStore.setState({ grpcWebEnvironments: next as never })
    persistEnvironmentSnapshot('grpc-web', next as never, null)
    await renameSite('CP', 'CP1')
    expect(seen).toContain('"CP"')
    expect(sitesOf()).toEqual([['c', 'CP1']])
  })

  it('a renamed site or environment takes the stored and open Client tabs and the kept pick along', async () => {
    const tab = (id: string, environmentId: string | null) => ({ id, environmentId, definition: { protocol: 'grpc-web', url: '', body: '{}', metadata: [], package: {} }, result: null, resultFor: null })
    setPersistedValue(tabStorageKey(), JSON.stringify({ version: 1, activeTabId: 'a', tabs: [tab('a', 'CP/QAT'), tab('b', 'NP/QAT'), tab('c', null)] }))
    setPersistedValue(PLACE_STORAGE_KEY, 'CP/QAT')
    const heard: unknown[] = []
    const stop = onPlaceRenamed((from, to) => heard.push([from, to]))
    const environmentsOf = () => (JSON.parse(getPersistedValue(tabStorageKey())!) as { tabs: Array<{ environmentId: string | null }> }).tabs.map((one) => one.environmentId)
    try {
      // A case-only rename, which Rust allows: the tab still resolves its values.
      ipc.handlers.set('sites_upsert', () => {
        lists.set('penguin-grpc-web-environments', JSON.stringify([stored('c', 'QAT', 'cp'), stored('n', 'QAT', 'NP')]))
        return [site('cp', ['QAT']), site('NP', ['QAT'])]
      })
      await renameSite('CP', 'cp')
      expect(environmentsOf()).toEqual(['cp/QAT', 'NP/QAT', null])
      expect(getPersistedValue(PLACE_STORAGE_KEY)).toBe('cp/QAT')
      expect(heard).toEqual([[{ site: 'CP' }, { site: 'cp' }]])
      // An environment renamed: only that place moves.
      ipc.handlers.set('site_env_upsert', () => [site('cp', ['SIT']), site('NP', ['QAT'])])
      await saveSiteEnv({ site: 'cp', env: 'SIT', previousEnv: 'QAT' })
      expect(environmentsOf()).toEqual(['cp/SIT', 'NP/QAT', null])
      expect(getPersistedValue(PLACE_STORAGE_KEY)).toBe('cp/SIT')
    } finally {
      stop()
    }
  })

  it('a pair reads its values and stays on whatever the case of its site and environment', () => {
    const rows = [{ id: 'r', site_code: 'cp', environment_code: 'qat', variables: [{ key: 'URL', value: 'http://a' }] }] as never
    expect(pairValues('CP/QAT', rows)).toEqual([{ key: 'URL', value: 'http://a' }])
    const lists = siteListsOf({ 'grpc-web': [], grpc: [], sdk: [] } as never, [site('cp', ['qat'])])
    expect(placeOn(lists, 'CP/QAT')).toBe(true)
  })

  it('an environment saved without a new name needs no reload', async () => {
    ipc.handlers.set('site_env_upsert', () => [site('CP', ['QAT'])])
    await saveSiteEnv({ site: 'CP', env: 'QAT' })
    expect(ipc.calls.map(([cmd]) => cmd)).toEqual(['site_env_upsert'])
    ipc.handlers.set('site_env_delete', () => [site('CP', [])])
    await removeSiteEnv('CP', 'QAT')
    expect(ipc.calls.map(([cmd]) => cmd)).toContain('rest_store_load')
  })
})

describe('a page that lands environments (useSiteLists) while a cascade runs', () => {
  const lists = new Map<string, string>()
  beforeEach(() => {
    lists.clear()
    useAppStore.setState({ grpcWebEnvironments: [stored('c', 'QAT', 'CP')] as never })
    setSitesForTests([site('CP', ['QAT'])])
    ipc.handlers.set('db_get_app_value', (args) => lists.get(args.key as string) ?? null)
    ipc.handlers.set('rest_store_load', () => ({ environments: [] }))
    ipc.handlers.set('site_env_land', () => [site('CP', ['QAT'])])
  })
  const landed = () => ipc.calls.filter(([cmd]) => cmd === 'site_env_land')

  it('lands an environment the sites list lacks with the add-only command, never one that writes addresses', async () => {
    // An old copy of the sites list: QAT exists in Rust with its addresses, the copy here does not know it yet.
    setSitesForTests([site('CP', [])])
    renderHook(() => useSiteLists())
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(landed()).toEqual([['site_env_land', { site: 'CP', env: 'QAT' }]])
    expect(ipc.calls.some(([cmd]) => cmd === 'site_env_upsert')).toBe(false)
  })

  it('never puts back an environment just removed', async () => {
    ipc.handlers.set('site_env_delete', () => {
      lists.set('penguin-grpc-web-environments', '[]')
      return [site('CP', [])]
    })
    ipc.handlers.set('site_env_upsert', () => [site('CP', ['QAT'])])
    const page = renderHook(() => useSiteLists())
    await act(() => removeSiteEnv('CP', 'QAT'))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(landed()).toEqual([])
    expect(page.result.current.pairs.map((pair) => pair.environment)).toEqual([])
  })

  it('never puts back the old name of an environment just renamed', async () => {
    ipc.handlers.set('site_env_land', () => [site('CP', ['QAT2', 'QAT'])])
    ipc.handlers.set('site_env_upsert', () => {
      lists.set('penguin-grpc-web-environments', JSON.stringify([stored('c', 'QAT2', 'CP')]))
      return [site('CP', ['QAT2'])]
    })
    const page = renderHook(() => useSiteLists())
    await act(() => saveSiteEnv({ site: 'CP', env: 'QAT2', previousEnv: 'QAT' }))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(landed()).toEqual([])
    expect(page.result.current.pairs.map((pair) => pair.environment)).toEqual(['QAT2'])
  })
})

describe('REST variables per site × environment', () => {
  it('saves plain variables, leaves keychain ones alone, and refuses a clash with one', () => {
    const project = createProject({ name: 'FPMS-NT API' })
    // A REST environment without a site is the REST module's own: Settings never shows or writes it.
    const unsited = createRestEnvironment({ projectId: project.id, name: 'QAT' }).id
    saveRestVariables(project.id, 'HOME', 'QAT', [])
    const envId = restVariablesFor('HOME', 'QAT')[0]!.environment!.id
    expect(envId).not.toBe(unsited)
    upsertEnvVar({ id: 'sec', scope: 'env', scopeId: envId, key: 'API_TOKEN', value: null, isSecret: true, secretHandleId: 'h1', updatedAt: 1 })
    saveRestVariables(project.id, 'HOME', 'QAT', [{ key: 'BASE_URL', value: 'http://a' }, { key: ' ', value: 'dropped' }])
    const [row] = restVariablesFor('HOME', 'QAT')
    expect(row!.variables).toEqual([{ key: 'BASE_URL', value: 'http://a' }])
    expect(row!.secretCount).toBe(1)
    expect(row!.secretKeys).toEqual(['API_TOKEN'])
    expect(() => saveRestVariables(project.id, 'HOME', 'QAT', [{ key: 'api_token', value: 'x' }])).toThrow(/secret/)
    expect(() => saveRestVariables(project.id, 'HOME', 'QAT', [{ key: 'A', value: '1' }, { key: 'a', value: '2' }])).toThrow(/Duplicate/)
    expect(loadEnvVars().find((one) => one.id === 'sec')!.secretHandleId).toBe('h1')
    // Another site's environment of the same name is its own.
    saveRestVariables(project.id, 'CP', 'QAT', [{ key: 'BASE_URL', value: 'http://cp' }])
    expect(restVariablesFor('CP', 'QAT')[0]!.variables).toEqual([{ key: 'BASE_URL', value: 'http://cp' }])
    expect(restVariablesFor('HOME', 'QAT')[0]!.variables).toEqual([{ key: 'BASE_URL', value: 'http://a' }])
    expect(loadEnvVars().filter((one) => one.scopeId === unsited)).toEqual([])
  })
})
