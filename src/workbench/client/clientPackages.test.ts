import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { type ClientPinnedPackage, type ClientRegistryPackage } from './clientApi'
import { ClientPackageInstaller, packageRowKey, replacedBy, toggleSelection } from './ClientPackageInstaller'
import { completePackageSpec, filterPackageRows, fmtStamp, parsePackageSpec, protocolOfPackage, emptyResultsMessage, failedPackageNames, registryFailure, registryPollDelay, rowsForPackage, stampFromVersion, suggestPackageStems } from './clientPackages'

const pkg = (name: string, tags: Record<string, string>, versions?: string[]): ClientRegistryPackage => {
  const all = versions ?? Object.values(tags)
  return { name, latest_version: all[0]!, newest_version: all[0]!, description: null, tags: Object.keys(tags), versions: all, dist_tags: { latest: all[0]!, ...tags } }
}
const registry: ClientRegistryPackage[] = [
  pkg('@snsoft/player-grpc-web', { 'ap-master': '8.19.0-20261027124829', 'brazil-v2': '8.18.0-20261020100000' }),
  pkg('@snsoft/player-grpc', { 'ap-master': '8.19.0-20261027124828' }),
  pkg('@snsoft/promotion-grpc-web', { 'growth-task-v6': '15.3.0-20261027123730', master: '15.2.0-20261001000000' }),
  pkg('@snsoft/js-sdk', {}, ['1.2.0-2026-10-25T10-00-00', '1.1.0-2026-10-01T09-00-00']),
]

describe('installer search', () => {
  it('maps approved names to protocols', () => {
    expect(protocolOfPackage('@snsoft/CMS-grpc')).toBe('grpc')
    expect(protocolOfPackage('@snsoft/auth-grpc-web')).toBe('grpc-web')
    expect(protocolOfPackage('@snsoft/js-sdk')).toBe('sdk')
    expect(protocolOfPackage('@snsoft/x-sdk')).toBeNull()
  })

  it('makes one row per branch, one per JS-SDK version, newest build first', () => {
    expect(rowsForPackage(registry[0]!).map((row) => [row.branch, row.version])).toEqual([
      ['ap-master', '8.19.0-20261027124829'],
      ['brazil-v2', '8.18.0-20261020100000'],
    ])
    expect(rowsForPackage(registry[3]!).map((row) => [row.branch, row.version])).toEqual([
      ['', '1.2.0-2026-10-25T10-00-00'],
      ['', '1.1.0-2026-10-01T09-00-00'],
    ])
    const all = filterPackageRows(registry, { query: '', protocol: 'all' })
    expect(all.map((row) => row.version)[0]).toBe('8.19.0-20261027124829')
    expect(all).toHaveLength(7)
  })

  it('filters by type, branch prefix, master only, product line and text', () => {
    expect(filterPackageRows(registry, { query: '', protocol: 'grpc' }).map((row) => row.name)).toEqual(['@snsoft/player-grpc'])
    expect(filterPackageRows(registry, { query: '', branch: 'braz', protocol: 'all' }).map((row) => row.version)).toEqual(['8.18.0-20261020100000'])
    expect(filterPackageRows(registry, { query: '', branch: 'master', protocol: 'all' }).map((row) => row.name)).toEqual(['@snsoft/promotion-grpc-web'])
    expect(filterPackageRows(registry, { query: '', protocol: 'all', families: ['player'] })).toHaveLength(3)
    expect(filterPackageRows(registry, { query: 'promotion', protocol: 'all' }).map((row) => row.branch)).toEqual(['growth-task-v6', 'master'])
    expect(suggestPackageStems(registry, '', 50)).toEqual(['js-sdk', 'player', 'promotion'])
  })

  it('finds a package by scattered letters, like every search bar', () => {
    expect(filterPackageRows(registry, { query: 'prmtn', protocol: 'all' }).map((row) => row.name)).toEqual(['@snsoft/promotion-grpc-web', '@snsoft/promotion-grpc-web'])
    // A branch name is searched too: 'pmt' is in 'ap-master'.
    expect(filterPackageRows(registry, { query: 'pmt', protocol: 'all' }).map((row) => row.branch)).toContain('ap-master')
    expect(filterPackageRows(registry, { query: 'plr', protocol: 'grpc' }).map((row) => row.name)).toEqual(['@snsoft/player-grpc'])
    expect(filterPackageRows(registry, { query: 'pzz', protocol: 'all' })).toEqual([])
    expect(suggestPackageStems(registry, 'pm', 50)).toEqual(['promotion'])
    expect(suggestPackageStems(registry, 'p', 50)).toEqual(['player', 'promotion'])
  })

  it('reads the build time from the version, both stamp forms', () => {
    expect(fmtStamp(stampFromVersion('8.19.0-20261027124829')!)).toBe('2026-10-27 12:48:29')
    expect(fmtStamp(stampFromVersion('1.2.0-2026-10-25T10-00-00')!)).toBe('2026-10-25 10:00:00')
    expect(stampFromVersion('1.0.0')).toBeNull()
  })

  it('completes and checks a typed spec (latest by default; approved packages only)', () => {
    expect(completePackageSpec('@snsoft/example-grpc-web')).toBe('@snsoft/example-grpc-web@latest')
    expect(parsePackageSpec('@snsoft/example-grpc-web@1.0.0')).toEqual({ name: '@snsoft/example-grpc-web', versionOrTag: '1.0.0' })
    expect(parsePackageSpec('@evil/x-grpc@1.0.0')).toBeNull()
    expect(parsePackageSpec('@snsoft/x-sdk@1.0.0')).toBeNull()
    expect(parsePackageSpec('@snsoft/x-grpc@../x')).toBeNull()
    // dist-tags with `/`, as the server accepts.
    expect(parsePackageSpec('@snsoft/x-grpc@feature/foo')).toEqual({ name: '@snsoft/x-grpc', versionOrTag: 'feature/foo' })
    expect(parsePackageSpec('@snsoft/x-grpc@feature/../x')).toBeNull()
  })
})

describe('one version per package per member', () => {
  const rows = filterPackageRows(registry, { query: '', protocol: 'all' })
  const playerWeb = rows.filter((row) => row.name === '@snsoft/player-grpc-web')
  it('picking another version of the same package replaces the pick; other packages add up', () => {
    let picked = toggleSelection(new Map(), playerWeb[0]!)
    picked = toggleSelection(picked, playerWeb[1]!)
    expect([...picked.values()]).toEqual([packageRowKey(playerWeb[1]!)])
    picked = toggleSelection(picked, rows.find((row) => row.name === '@snsoft/player-grpc')!)
    expect(picked.size).toBe(2)
    picked = toggleSelection(picked, playerWeb[1]!)
    expect(picked.size).toBe(1)
  })

  it('tells which installed version a pick replaces', () => {
    const installed: ClientPinnedPackage[] = [{ protocol: 'grpc-web', package: { name: '@snsoft/player-grpc-web', version: '8.18.0-20261020100000' } }]
    expect(replacedBy(playerWeb[0]!, installed)?.package.version).toBe('8.18.0-20261020100000')
    expect(replacedBy(playerWeb[1]!, installed)).toBeNull()
  })
})

describe('ClientPackageInstaller', () => {
  const render = (props: Partial<Parameters<typeof ClientPackageInstaller>[0]>) => renderToStaticMarkup(createElement(ClientPackageInstaller, {
    registry, loading: false, error: null, onRefresh: () => undefined, installed: [],
    onInstall: async () => ({ ok: true, message: '' }), onClose: () => undefined, ...props,
  }))
  it('renders the installer: chips, search boxes, rows, manual box, footer', () => {
    const markup = render({})
    for (const text of ['Install packages', 'Install gRPC, gRPC-Web and JS-SDK packages', 'Package type', 'All', 'gRPC-Web', 'JS-SDK', 'Search packages', 'Search branches', 'master only', 'Results', '7 results', '@snsoft/player-grpc-web', '8.19.0-20261027124829', '2026-10-27 12:48:29', 'ap-master', 'Can&#x27;t find it? Install by package name', 'Without a version, latest is installed', 'Cancel', 'Install']) {
      expect(markup).toContain(text)
    }
    expect(markup).not.toMatch(/[\u4e00-\u9fff]/)
    // Install is disabled until something is picked.
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>.*Install<\/button>/)
  })

  it('every package failed: no spinner, the reason and Retry; some failed: the results and a quiet note', () => {
    const failed = render({ registry: null, loading: false, freshness: { stale: false, refreshing: true, freshAsOf: null, errors: [{ name: '@snsoft/a', code: 'unavailable' }] } })
    expect(failed).toContain('data-testid="client-registry-failed"')
    expect(failed).toContain('Could not reach the package registry (1 package).')
    expect(failed).toContain('@snsoft/a')
    expect(failed).not.toContain('VPN')
    expect(failed).toContain('>Retry<')
    expect(failed).not.toContain('Loading the package list')
    expect(failed).not.toContain('client-package-read-errors')
    const partial = render({ freshness: { stale: false, refreshing: false, freshAsOf: null, errors: [{ name: '@snsoft/a', code: 'unavailable' }, { name: '@snsoft/b', code: 'unavailable' }] } })
    expect(partial).toContain('2 packages couldn&#x27;t be read: @snsoft/a, @snsoft/b')
    expect(partial).not.toContain('client-registry-failed')
    expect(partial).toContain('@snsoft/player-grpc-web')
  })

  it('an empty list blames only what emptied it', () => {
    const empty = (query: string, branch: string, masterOnly: boolean) => emptyResultsMessage(registry, { query, branch, masterOnly, protocol: 'all' })
    // Nothing matches the text: not about master or a branch.
    expect(empty('asdas', 'master', true)).toBe('No packages match \u201casdas\u201d')
    expect(empty('asdas', 'braz', false)).toBe('No packages match \u201casdas\u201d')
    // The text matches, master only emptied it.
    expect(empty('player', 'master', true)).toBe('None of these has a master branch. Turn off master only to see them.')
    expect(empty('player', 'nope', false)).toBe('None of these has a branch matching \u201cnope\u201d')
    expect(emptyResultsMessage([], { query: '', branch: '', masterOnly: false, protocol: 'all' })).toBe('No packages match these filters')
  })

  it('says why from the error codes, and backs off while reads fail', () => {
    expect(registryFailure([])).toBeNull()
    expect(registryFailure([{ code: 'forbidden' }])!.message).toBe('The registry refused the credentials (1 package). Check them in Settings › Package Registry.')
    expect(failedPackageNames([{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }, { name: 'e' }])).toBe('a, b, c and 2 more')
    expect(registryFailure([{ code: 'unavailable' }, { code: 'unauthorized' }])!.message).toMatch(/refused the credentials/)
    expect(registryFailure([{ code: 'rate_limited' }])).toEqual({ message: 'The registry is busy. Retrying…', autoRetry: true })
    expect(registryFailure([{ code: 'invalid_response' }])!.message).toMatch(/can’t be used/)
    const failing = { refreshing: true, errors: [{}] }
    expect([0, 1, 2, 3, 4, 5].map((polls) => registryPollDelay(failing, polls))).toEqual([5000, 10_000, 20_000, 40_000, 60_000, 60_000])
    expect(registryPollDelay({ refreshing: true, errors: [] }, 0)).toBe(1500)
    expect(registryPollDelay({ refreshing: false, errors: [] }, 3)).toBe(60_000)
  })

  it('shows the read error and the loading state inside the dialog', () => {
    expect(render({ registry: null, error: 'UNAVAILABLE: down' })).toContain('Search unavailable: UNAVAILABLE: down')
    expect(render({ registry: null, loading: true })).toContain('Loading the package list from the registry')
  })
})

describe('registry list freshness (the registry cache metadata)', () => {
  it('reads the envelope fields beside data, defensively', async () => {
    const { registryListing } = await import('./clientApi')
    expect(registryListing(registry, { fresh_as_of: 1790000000000, stale: true, refreshing: false, partial: true, errors: [{ name: '@snsoft/a-grpc', code: 'forbidden' }, { bad: 1 }], revision: 4 })).toEqual({
      packages: registry, freshAsOf: 1790000000000, stale: true, refreshing: false, partial: true, errors: [{ name: '@snsoft/a-grpc', code: 'forbidden' }], revision: 4,
    })
    expect(registryListing(registry, {})).toMatchObject({ freshAsOf: null, stale: false, refreshing: false, errors: [], revision: 0 })
  })
})

describe('normalizePackageSpec', () => {
  it('converts package.json / yaml lines to canonical @name@version', async () => {
    const { normalizePackageSpec } = await import('./clientPackages')
    expect(normalizePackageSpec('"@snsoft/auth-grpc": "1.0.0-20260512103732"')).toBe('@snsoft/auth-grpc@1.0.0-20260512103732')
    expect(normalizePackageSpec('"@snsoft/player-grpc-web": "1.0.0-20260512103732"')).toBe('@snsoft/player-grpc-web@1.0.0-20260512103732')
    expect(normalizePackageSpec('"@snsoft/js-sdk": "1.0.0-20260512103732"')).toBe('@snsoft/js-sdk@1.0.0-20260512103732')
    expect(normalizePackageSpec('"@snsoft/js-sdk": "1.0.0-2026-03-05T06-26-26-341Z"')).toBe('@snsoft/js-sdk@1.0.0-2026-03-05T06-26-26-341Z')
    expect(normalizePackageSpec('"@snsoft/player-grpc-web": "1.0.0",')).toBe('@snsoft/player-grpc-web@1.0.0')
    expect(normalizePackageSpec('"@snsoft/player-grpc": "^1.0.0",')).toBe('@snsoft/player-grpc@1.0.0')
    expect(normalizePackageSpec('  "@snsoft/js-sdk": "1.0.0"   ')).toBe('@snsoft/js-sdk@1.0.0')
    expect(normalizePackageSpec('@snsoft/auth-grpc: 1.0.0')).toBe('@snsoft/auth-grpc@1.0.0')
    expect(normalizePackageSpec('@snsoft/player-grpc-web: 1.0.0')).toBe('@snsoft/player-grpc-web@1.0.0')
    expect(normalizePackageSpec('@snsoft/js-sdk: 1.0.0')).toBe('@snsoft/js-sdk@1.0.0')
    for (const canonical of ['@snsoft/auth-grpc@1.0.0', '@snsoft/player-grpc-web@1.0.0', '@snsoft/js-sdk@1.0.0']) {
      expect(normalizePackageSpec(canonical)).toBe(canonical)
    }
    expect(normalizePackageSpec('')).toBe('')
    expect(normalizePackageSpec('@snsoft/player-grpc')).toBe('@snsoft/player-grpc')
    expect(normalizePackageSpec('"unclosed')).toBe('"unclosed')
  })
  it('a whole name typed stays first, ahead of newer scattered matches', () => {
    const list = [
      ...Array.from({ length: 60 }, (_, i) => ({ name: '@snsoft/pow-grpc', latest_version: '9.0.0', newest_version: `9.0.0-2026110${String(i).padStart(2, '0')}`, description: null, tags: [`web${i}`], versions: [`9.0.0-2026110${String(i).padStart(2, '0')}`], dist_tags: { latest: '9.0.0', [`web${i}`]: `9.0.0-2026110${String(i).padStart(2, '0')}` } })),
      { name: '@snsoft/pow-grpc-web', latest_version: '1.0.0', newest_version: '1.0.0-20200101000000', description: null, tags: [], versions: ['1.0.0-20200101000000'], dist_tags: { latest: '1.0.0' } },
    ] as never[]
    const rows = filterPackageRows(list as never, { query: '@snsoft/pow-grpc-web', protocol: 'all' }) as Array<{ name: string }>
    expect(rows[0]?.name).toBe('@snsoft/pow-grpc-web')
  })
})
