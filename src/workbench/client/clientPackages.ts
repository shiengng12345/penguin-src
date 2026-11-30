// The installer's search logic: rows per package, filtering, stem suggestions, spec completion and the build stamp
// helpers. The registry list comes from Penguin's registry search (penguinClientApi.ts).
import type { ClientProtocol, ClientRegistryPackage } from './clientApi'
import { t, tn } from '../lib/i18n'
import { fuzzyFilter, fuzzyMatch, fuzzyRank } from '../lib/fuzzy'

export type PackageProtocolFilter = ClientProtocol | 'all'

/** One installable row: a package at one branch (dist-tag), or one SDK version. */
export interface PackageResultRow extends ClientRegistryPackage {
  protocol: ClientProtocol
  /** The dist-tag (branch); '' for SDK versions. */
  branch: string
  /** The exact version this row installs. */
  version: string
  install_tag: string
}

const RESULT_LIMIT = 50

/** `protocolFromSnsoftPackageName` (approved names only reach here). */
export function protocolOfPackage(name: string): ClientProtocol | null {
  if (name === '@snsoft/js-sdk') return 'sdk'
  if (name.endsWith('-grpc-web')) return 'grpc-web'
  if (name.endsWith('-grpc')) return 'grpc'
  return null
}

// Build stamps: 14-digit YYYYMMDDHHMMSS (grpc) or YYYY-MM-DDTHH-MM-SS (js-sdk).
function buildStampOf(version: string): number {
  const iso = version.match(/(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/)
  if (iso) return Number(iso.slice(1, 7).join(''))
  const m = version.match(/(?:^|\D)(\d{14})(?!\d)/)
  return m ? Number(m[1]) : 0
}

/** `stampFromVersion`: the build time encoded in a version. */
export function stampFromVersion(version: string): Date | null {
  const iso = version.match(/(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/)
  if (iso) {
    const dt = new Date(+iso[1]!, +iso[2]! - 1, +iso[3]!, +iso[4]!, +iso[5]!, +iso[6]!)
    if (!Number.isNaN(dt.getTime())) return dt
  }
  const m = version.match(/(\d{14})(?:\D|$)/)
  if (!m) return null
  const s = m[1]!
  const dt = new Date(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12), +s.slice(12, 14))
  return Number.isNaN(dt.getTime()) ? null : dt
}

export function fmtStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** Newest build first. The stamp is read once per row: a registry can list thousands of versions, and this runs per keystroke. */
function newestFirst(rows: PackageResultRow[]): PackageResultRow[] {
  return rows
    .map((row) => ({ row, stamp: buildStampOf(row.version) }))
    .sort((a, b) => b.stamp - a.stamp || a.row.name.localeCompare(b.row.name) || a.row.branch.localeCompare(b.row.branch))
    .map(({ row }) => row)
}

function barePackageName(name: string): string {
  return name.replace(/^@snsoft\//, '')
}

function normalizeSearchText(value: string): string {
  return value.toLowerCase().replace(/@snsoft\//g, '').replace(/[^a-z0-9]/g, '')
}

function packageStem(name: string, protocol: ClientProtocol): string {
  const bare = barePackageName(name)
  if (protocol === 'grpc-web') return bare.replace(/-grpc-web$/, '')
  if (protocol === 'grpc') return bare.replace(/-grpc$/, '')
  return bare.replace(/-sdk$/, '')
}

// Per package, not per row: one package can have thousands of version rows.
const aliasesOf = new Map<string, string[]>()
function packageAliases(row: Pick<PackageResultRow, 'name' | 'protocol'>): string[] {
  const key = `${row.protocol}|${row.name}`
  let aliases = aliasesOf.get(key)
  if (!aliases) {
    aliases = Array.from(new Set([normalizeSearchText(packageStem(row.name, row.protocol)), normalizeSearchText(barePackageName(row.name))])).filter(Boolean)
    aliasesOf.set(key, aliases)
  }
  return aliases
}

/** Letters in order anywhere, on the normalized forms. */
function fuzzyTokenMatches(query: string, target: string): boolean {
  const q = normalizeSearchText(query)
  const t = normalizeSearchText(target)
  if (!q) return true
  return t.length > 0 && fuzzyMatch(q, t)
}

function removeFirst(value: string, part: string): string {
  const i = value.indexOf(part)
  return i < 0 ? value : `${value.slice(0, i)}${value.slice(i + part.length)}`
}

function packageMatches(row: PackageResultRow, queryKey: string): boolean {
  return packageAliases(row).some((alias) => fuzzyTokenMatches(queryKey, alias))
}

function branchPackageMatches(row: PackageResultRow, queryKey: string): boolean {
  const branchKey = normalizeSearchText(row.branch)
  const aliases = packageAliases(row)
  if (branchKey && queryKey.includes(branchKey)) {
    const rest = removeFirst(queryKey, branchKey)
    return rest.length === 0 || aliases.some((alias) => fuzzyTokenMatches(rest, alias))
  }
  for (const alias of aliases) {
    if (queryKey.includes(alias)) {
      const rest = removeFirst(queryKey, alias)
      return rest.length === 0 || (branchKey.length > 0 && fuzzyTokenMatches(rest, branchKey))
    }
  }
  return branchKey.length > 0 && fuzzyTokenMatches(queryKey, branchKey)
}

function hasHiddenPackageSegment(name: string): boolean {
  return barePackageName(name).split(/[^a-z0-9]+/i).some((part) => part.toLowerCase() === 'coco')
}

function isResolvedVersion(version: string | undefined): boolean {
  const value = version?.trim() ?? ''
  return value.length > 0 && value !== '...'
}

function sortedResolvedVersions(pkg: ClientRegistryPackage): string[] {
  const unique = Array.from(new Set((pkg.versions ?? []).map((v) => v.trim()).filter(isResolvedVersion)))
  unique.sort((a, b) => buildStampOf(b) - buildStampOf(a) || b.localeCompare(a))
  if (unique.length > 0) return unique
  return [pkg.newest_version, pkg.latest_version].filter(isResolvedVersion)
}

/** `rowsForPackage`: one row per branch (dist-tag); JS-SDK one per version. */
export function rowsForPackage(pkg: ClientRegistryPackage): PackageResultRow[] {
  if (hasHiddenPackageSegment(pkg.name)) return []
  const protocol = protocolOfPackage(pkg.name)
  if (!protocol) return []
  if (!isResolvedVersion(pkg.latest_version) && !isResolvedVersion(pkg.newest_version)) return []
  if (protocol === 'sdk') {
    return sortedResolvedVersions(pkg).map((version) => ({ ...pkg, protocol, branch: '', version, install_tag: version }))
  }
  if (pkg.tags.length === 0) {
    const version = pkg.newest_version || pkg.latest_version
    return [{ ...pkg, protocol, branch: '', version, install_tag: version }]
  }
  return pkg.tags.map((tag) => ({ ...pkg, protocol, branch: tag, version: pkg.dist_tags[tag] ?? pkg.newest_version, install_tag: tag }))
}

function familyOf(name: string): string {
  return barePackageName(name).replace(/-(grpc-web|grpc-json|grpc)$/, '')
}

export function familyKeyOf(name: string): string {
  return normalizeSearchText(familyOf(name))
}

/** `filterPackageRows`: protocol, families, branch (prefix) AND query; newest build first. */
export function filterPackageRows(
  list: ClientRegistryPackage[],
  filters: { query: string; branch?: string; protocol: PackageProtocolFilter; families?: string[] },
): PackageResultRow[] {
  const branchQuery = (filters.branch ?? '').trim().toLowerCase()
  const familyKeys = new Set((filters.families ?? []).map((f) => familyKeyOf(f)).filter(Boolean))
  const scoped = list
    .flatMap(rowsForPackage)
    .filter((pkg) => filters.protocol === 'all' || pkg.protocol === filters.protocol)
    .filter((pkg) => familyKeys.size === 0 || familyKeys.has(familyKeyOf(pkg.name)))
    .filter((pkg) => !branchQuery || pkg.branch.toLowerCase().startsWith(branchQuery))
  const query = filters.query.trim()
  if (!query || familyKeys.size > 0) return newestFirst(scoped).slice(0, RESULT_LIMIT)
  const queryKey = normalizeSearchText(query)
  const structuredHits = scoped.filter((row) => branchPackageMatches(row, queryKey))
  if (structuredHits.length > 0) return closestNamesFirst(structuredHits, queryKey).slice(0, RESULT_LIMIT)
  return closestNamesFirst(scoped.filter((row) => packageMatches(row, queryKey)), queryKey).slice(0, RESULT_LIMIT)
}

/**
 * The closest names first (whole, starts-with, contains, scattered), newest within a rank: a whole name typed is
 * never pushed out of the window by newer looser matches, on either path.
 */
function closestNamesFirst(rows: PackageResultRow[], queryKey: string): PackageResultRow[] {
  return newestFirst(rows)
    .map((row, index) => ({ row, index, rank: fuzzyRank(queryKey, normalizeSearchText(row.name)) ?? 9 }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((entry) => entry.row)
}

/** `suggestPackageStems`: the product-line families for the name combobox. */
export function suggestPackageStems(list: ClientRegistryPackage[], query: string, limit = 8): string[] {
  const q = query.trim().toLowerCase()
  const set = new Set<string>()
  for (const pkg of list) {
    const fam = familyOf(pkg.name)
    if (fam) set.add(fam)
  }
  const stems = Array.from(set).sort((a, b) => a.localeCompare(b))
  return (q ? fuzzyFilter(stems, q, (s) => s) : stems).slice(0, limit)
}

/** `stripVersionRange`: `^3.0.1-…` → `3.0.1-…`. */
function stripVersionRange(version: string): string {
  return version.replace(/^[\^~><=]+\s*/, '')
}

/**
 * `normalizePackageSpec` (packages/core/src/package-spec.ts): a
 * pasted package.json line (`"@snsoft/x-grpc": "^1.0.0",`) or a yaml-ish
 * `name: version` becomes `name@version`; anything else is returned as typed.
 */
export function normalizePackageSpec(input: string): string {
  const cleaned = input.trim().replace(/,\s*$/, '').trim()
  const pj = cleaned.match(/^"([^"]+)"\s*:\s*"([^"]+)"$/)
  if (pj) return `${pj[1]}@${stripVersionRange(pj[2]!)}`
  const yaml = cleaned.match(/^(@?[\w/.-]+)\s*:\s*([\w.\-T]+)$/)
  if (yaml && !cleaned.includes('@', 1)) return `${yaml[1]}@${stripVersionRange(yaml[2]!)}`
  return input
}

/** `completePackageSpec`: no version → `@latest`. */
export function completePackageSpec(input: string): string {
  const trimmed = input.trim()
  if (!trimmed) return ''
  return trimmed.lastIndexOf('@') > 0 ? trimmed : `${trimmed}@latest`
}

/** `@snsoft/x-grpc@1.0.0` → name + version; null unless an approved @snsoft client package. */
export function parsePackageSpec(spec: string): { name: string; versionOrTag: string } | null {
  const at = spec.lastIndexOf('@')
  if (at <= 0) return null
  const name = spec.slice(0, at)
  const versionOrTag = spec.slice(at + 1)
  // A version, or a dist-tag in the server's charset (`feature/foo` too; never `..`).
  if (!/^@snsoft\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || !protocolOfPackage(name) || !/^[A-Za-z0-9][A-Za-z0-9._+/-]*$/.test(versionOrTag) || versionOrTag.includes('..') || versionOrTag.length > 128) return null
  return { name, versionOrTag }
}

/** Why the registry could not be read, from the listing's error codes (registry_cache.rs). */
export function registryFailure(errors: ReadonlyArray<{ code: string }>): { message: string; autoRetry: boolean } | null {
  if (errors.length === 0) return null
  const has = (...codes: string[]) => errors.some((error) => codes.includes(error.code))
  const count = tn('pkg.count', errors.length)
  if (has('unauthorized', 'forbidden')) return { message: t('pkg.refused', { count }), autoRetry: false }
  if (has('unavailable')) return { message: t('pkg.unreachable', { count }), autoRetry: false }
  if (has('rate_limited')) return { message: t('pkg.busy'), autoRetry: true }
  return { message: t('pkg.badAnswer', { count }), autoRetry: false }
}

/** The failed packages by name, the first few in full. */
export function failedPackageNames(errors: ReadonlyArray<{ name: string }>, shown = 3): string {
  const names = errors.slice(0, shown).map((error) => error.name).join(', ')
  return errors.length > shown ? t('pkg.andMore', { names, more: errors.length - shown }) : names
}

/** What an empty result list says: only the filter that really emptied it is blamed. */
export function emptyResultsMessage(
  list: ClientRegistryPackage[],
  filters: { query: string; branch: string; masterOnly: boolean; protocol: PackageProtocolFilter; families?: string[] },
): string {
  const { query, branch, masterOnly, ...rest } = filters
  const text = query.trim()
  const withoutBranch = filterPackageRows(list, { ...rest, query, branch: '' }).length
  if (withoutBranch === 0) return text ? t('pkg.noMatchText', { text }) : t('pkg.noMatch')
  if (masterOnly) return t('pkg.noMaster')
  return t('pkg.noBranch', { branch: branch.trim() })
}

const POLL_BUSY_MS = 1500
const POLL_FRESH_MS = 60_000
const POLL_FAILED_FIRST_MS = 5000
const POLL_FAILED_MAX_MS = 60_000

/** When to ask for the list again: soon while reads run, backing off while they fail (`failedPolls` in a row). */
export function registryPollDelay(listing: { refreshing: boolean; errors: readonly unknown[] }, failedPolls: number): number {
  if (listing.errors.length > 0) return Math.min(POLL_FAILED_FIRST_MS * 2 ** failedPolls, POLL_FAILED_MAX_MS)
  return listing.refreshing ? POLL_BUSY_MS : POLL_FRESH_MS
}
