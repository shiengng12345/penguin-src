import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>, answer: (_cmd: string, _args: Record<string, unknown>): unknown => [] }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return tauri.answer(cmd, args) }),
}))

import {
  bindPulsar, currentSites, landSiteEnv, deleteSite, envProblems, listSites, mergeSites, problemFirst, resetSitesForTests, setJenkinsUrl, siteHealth, subscribeSites,
  upsertSite, upsertSiteEnv, type Site, type SiteEnv,
} from './sitesApi'

const env = (name: string, patch: Partial<SiteEnv> = {}): SiteEnv => ({ env: name, vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null, ...patch })
const site = (key: string, environments: SiteEnv[] = []): Site => ({ key, environments })

beforeEach(() => {
  tauri.calls = []
  tauri.answer = () => []
  resetSitesForTests()
})

describe('the shared sites list', () => {
  it('reads once while a read is under way, and tells every listener', async () => {
    tauri.answer = () => [site('HOME', []), site('CP', [env('QAT')])]
    const heard = vi.fn()
    const stop = subscribeSites(heard)
    const [a, b] = await Promise.all([listSites(), listSites()])
    expect(a).toBe(b)
    expect(tauri.calls.filter((call) => call.cmd === 'sites_list')).toHaveLength(1)
    expect(currentSites().map((one) => one.key)).toEqual(['HOME', 'CP'])
    expect(heard).toHaveBeenCalled()
    stop()
  })

  it('two writes that answer in the reverse order: the list read after both has both changes', async () => {
    // The database after both writes; the land command read its list before the owner's write committed.
    const both = [site('CP', [env('QAT'), env('env__'), env('UAT')])]
    const releases: Array<() => void> = []
    tauri.answer = (cmd) => {
      if (cmd === 'sites_list') return both
      if (cmd === 'site_env_land') return new Promise((resolve) => { releases.push(() => resolve([site('CP', [env('QAT'), env('env__')])])) })
      return [site('CP', [env('QAT'), env('UAT')])]
    }
    const land = landSiteEnv('CP', 'env__')
    const owner = upsertSiteEnv({ site: 'CP', env: 'UAT' })
    await owner
    expect(currentSites()[0]!.environments.map((one) => one.env)).toEqual(['QAT', 'UAT'])
    releases[0]!()
    // The land answer is older than the owner's write; published last, it alone would hide UAT.
    expect((await land).map((one) => one.environments.map((e) => e.env))).toEqual([['QAT', 'env__', 'UAT']])
    expect(currentSites()[0]!.environments.map((one) => one.env)).toEqual(['QAT', 'env__', 'UAT'])
    expect(tauri.calls.filter((call) => call.cmd === 'sites_list')).toHaveLength(1)
    // One write alone trusts its own answer: no extra read.
    await upsertSiteEnv({ site: 'CP', env: 'UAT' })
    expect(tauri.calls.filter((call) => call.cmd === 'sites_list')).toHaveLength(1)
  })

  it('a read that a write published over meanwhile is dropped: a deleted site does not come back', async () => {
    let release: ((sites: Site[]) => void) | undefined
    tauri.answer = (cmd) => (cmd === 'sites_list' ? new Promise((resolve) => { release = resolve }) : [site('NP')])
    const stale = listSites()
    await deleteSite('CP')
    expect(currentSites().map((one) => one.key)).toEqual(['NP'])
    release!([site('CP'), site('NP')])
    expect((await stale).map((one) => one.key)).toEqual(['NP'])
    expect(currentSites().map((one) => one.key)).toEqual(['NP'])
    // The next read is a new one, not the stale read.
    tauri.answer = () => [site('NP'), site('XX')]
    await listSites()
    expect(currentSites().map((one) => one.key)).toEqual(['NP', 'XX'])
  })

  it('refuses an answer that is not a list of sites, and keeps the copy it had', async () => {
    tauri.answer = () => [site('CP')]
    await listSites()
    tauri.answer = () => null
    await expect(listSites()).rejects.toThrow(/unexpected shape/)
    tauri.answer = () => [{ key: 1 }]
    await expect(listSites()).rejects.toThrow(/unexpected shape/)
    expect(currentSites().map((one) => one.key)).toEqual(['CP'])
  })

  it('every write sends the same arguments the Rust command takes and the answer becomes the copy', async () => {
    tauri.answer = () => [site('HOME', []), site('NP')]
    await upsertSite('NP')
    expect(tauri.calls.at(-1)).toEqual({ cmd: 'sites_upsert', args: { key: 'NP', previousKey: null } })
    expect(currentSites().map((one) => one.key)).toEqual(['HOME', 'NP'])
    await upsertSite('CP', 'HOME')
    expect(tauri.calls.at(-1)!.args).toEqual({ key: 'CP', previousKey: 'HOME' })
    await upsertSiteEnv({ site: 'NP', env: 'QAT', vaultUrl: 'http://v' })
    expect(tauri.calls.at(-1)).toEqual({ cmd: 'site_env_upsert', args: { input: { site: 'NP', env: 'QAT', previousEnv: null, vaultUrl: 'http://v', argoUrl: null }, confirmed: [] } })
    await bindPulsar('c1', { site: 'NP', env: 'QAT' })
    expect(tauri.calls.at(-1)).toEqual({ cmd: 'sites_pulsar_bind', args: { connectionId: 'c1', site: 'NP', env: 'QAT' } })
    await bindPulsar('c1', null)
    expect(tauri.calls.at(-1)!.args).toEqual({ connectionId: 'c1', site: null, env: null })
    await deleteSite('NP')
    expect(tauri.calls.at(-1)).toEqual({ cmd: 'sites_delete', args: { key: 'NP' } })
    await setJenkinsUrl(null)
    expect(tauri.calls.at(-1)).toEqual({ cmd: 'jenkins_url_set', args: { url: null } })
  })

  it('a refusal from Rust reaches the caller and changes nothing here', async () => {
    tauri.answer = () => [site('CP')]
    await listSites()
    tauri.answer = (cmd) => { if (cmd === 'sites_upsert') throw new Error('Site CP already exists'); return [] }
    await expect(upsertSite('cp')).rejects.toThrow('already exists')
    expect(currentSites().map((one) => one.key)).toEqual(['CP'])
  })

  it('a merge reports what it added and reads the list again', async () => {
    tauri.answer = (cmd) => (cmd === 'sites_merge' ? { addedSites: ['NP'], addedEnvironments: [], conflicts: [] } : [site('NP')])
    expect(await mergeSites([site('NP')])).toEqual({ addedSites: ['NP'], addedEnvironments: [], conflicts: [] })
    expect(currentSites().map((one) => one.key)).toEqual(['NP'])
  })
})

describe('a site\'s health', () => {
  const rejected = { status: 'credentials_rejected' as const, checkedAt: 1 }
  const ok = { status: 'ok' as const, checkedAt: 1 }

  it('counts address checks and Pulsar probes that failed; never checked is not a problem', () => {
    const qat = env('QAT', { vaultStatus: ok, argoStatus: rejected, pulsars: ['p1', 'p2', 'p3'] })
    const status = (id: string) => ({ p1: 'unauthorized', p2: 'ok', p3: 'unknown' } as Record<string, string>)[id]
    expect(envProblems(qat, status)).toBe(2)
    expect(siteHealth(site('CP', [qat]), status)).toEqual({ health: 'problem', problems: 2 })
    expect(siteHealth(site('NP', [env('QAT')]))).toEqual({ health: 'ok', problems: 0 })
    expect(siteHealth(site('BP'))).toEqual({ health: 'unconfigured', problems: 0 })
  })

  it('lists problem sites first, then the rest in their own order, unconfigured last', () => {
    const sites = [site('BP'), site('NP', [env('QAT')]), site('CP', [env('QAT', { argoStatus: rejected })]), site('ZP', [env('UAT')])]
    expect(problemFirst(sites).map((one) => one.key)).toEqual(['CP', 'NP', 'ZP', 'BP'])
  })
})
