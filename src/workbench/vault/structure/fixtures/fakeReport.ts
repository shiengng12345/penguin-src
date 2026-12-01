// A made-up 结构对比 report (the engine's shape) for tests and screenshots: invented services and key names only.
import type { ServiceGap, StructureReport } from '../structureApi'

const gap = (service: string, wholeService: boolean, fill: Record<string, unknown>): ServiceGap => {
  const leaves = (tree: Record<string, unknown>, prefix: string[]): string[][] => Object.entries(tree).flatMap(([name, value]) =>
    typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length > 0 ? leaves(value as Record<string, unknown>, [...prefix, name]) : [[...prefix, name]])
  const keys = leaves(fill, [])
  return { service, wholeService, keyCount: keys.length, items: keys.map((path) => ({ path, wholeBlock: false, keyCount: 1 })), fill }
}

const ORDERS = { ALPHA_URL: '', BETA_TOKEN: '', RETRY: { LIMIT: '', DELAY_MS: '', BACKOFF: { FACTOR: '', MAX: '' } }, HOSTS: [] }
const BILLING = { GAMMA_KEY: '', INVOICE: { PREFIX: '', TEMPLATE: '' }, EXTRA: {} }
const NOTICES = { DELTA_ENABLED: '' }

/** Against CP: AP lacks 12 keys (orders 7, billing 4 as a whole service, notices 1), NP lacks 3. No base is picked unless `base` is given. */
export function fakeReport(options: { base?: string; namespaces?: string[] } = {}): StructureReport {
  const namespaces = options.namespaces ?? ['main']
  const base = options.base ?? 'AP'
  const chosen = options.base !== undefined
  const siteReports = (ns: string) => (chosen && base === 'CP' ? [
    { site: 'AP', missingTotal: 12, missing: [gap('orders', false, ORDERS), gap('billing', true, BILLING), gap('notices', false, NOTICES)], ignoredTotal: 0, extraTotal: 2,
      extra: [{ service: 'orders', wholeService: false, keyCount: 2, items: [{ path: ['LEGACY_FLAG'], wholeBlock: false, keyCount: 1 }, { path: ['OLD_HOST'], wholeBlock: false, keyCount: 1 }] }],
      idKeyed: [{ service: 'orders', path: ['PARTNER', '1001', 'NAME'], baseHas: true }] },
    { site: 'NP', missingTotal: 3, missing: [gap('orders', false, { ALPHA_URL: '', BETA_TOKEN: '' }), gap(ns === 'main' ? 'notices' : 'alerts', false, NOTICES)], ignoredTotal: 0, extraTotal: 0, extra: [], idKeyed: [] },
  ] : [
    { site: 'CP', missingTotal: 1, missing: [gap('notices', false, NOTICES)], ignoredTotal: 0, extraTotal: 0, extra: [], idKeyed: [] },
    { site: 'NP', missingTotal: 1, missing: [gap('notices', false, NOTICES)], ignoredTotal: 0, extraTotal: 0, extra: [], idKeyed: [] },
  ])
  return {
    layout: 'sites',
    sites: ['AP', 'CP', 'NP'],
    namespaces,
    base: chosen ? base : 'AP',
    baseChosen: chosen,
    // i18n-ignore: the engine's own note, as it sends it
    baseNote: chosen ? null : 'No base site chosen yet: compared against AP, the first site alphabetically. Pick the base site.',
    renameHints: [{ folder: 'N', maybeSite: 'NP' }],
    reports: namespaces.map((namespace) => ({
      namespace, sites: ['AP', 'CP', 'NP'], basePresent: true,
      keyCounts: [{ service: 'orders', counts: { AP: 3, CP: 10, NP: 8 } }],
      totals: { AP: 20, CP: 30, NP: 27 },
      siteReports: siteReports(namespace),
      nearDuplicates: [{ service: 'orders', keys: [{ path: ['API_KEY'], sites: ['CP'] }, { path: ['APIKEY'], sites: ['AP'] }] }],
      shapeDifferences: [{ service: 'billing', path: ['ZONES'], kinds: { CP: 'list', NP: 'string' } }],
    })),
  }
}
