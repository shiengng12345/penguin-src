// Penguin's environments as the Client reads them. Penguin keeps one list of environments per protocol (gRPC-Web,
// gRPC, JS-SDK; REST's own list is the REST module's), each `{ name, color, variables, site? }`. The Client picks a
// site (src/workbench/sites) and an environment for a tab, so every site × environment name becomes one row, with the
// values of all three lists of that name on that site in one row. An environment without a `site` belongs to no site
// and is not listed (the person gives it one in Settings › 站点与环境):
//   - `URL` is the web address (gRPC-Web, then JS-SDK);
//   - the gRPC list's own `URL` is `GRPC_URL`, the native gRPC address (unless that list already names a GRPC_URL);
//   - a JS-SDK `URL` that differs from gRPC-Web's is `SDK_URL` (unless that list already names one), so the two
//     addresses stay apart and editing one never overwrites the other;
//   - every other name takes the first value found, the tab's own protocol first.
// A save writes back only what changed, into the lists it belongs to, so values that differ by protocol stay as they
// are until someone edits that name. Nothing is stored here: the lists stay where Penguin keeps them.
import type { ClientEnvironment, ClientProtocol, ClientVariable, EnvironmentPair } from './clientApi'
import { CODE as SITE_CODE, currentSites, findEnv, findSite, sameKey } from '../sites/sitesApi'

/** The protocols whose environment lists the Client reads, in their default order. */
export const ENVIRONMENT_PROTOCOLS: readonly ClientProtocol[] = ['grpc-web', 'sdk', 'grpc']

/** One environment as Penguin stores it (src/lib/store-types.ts `Environment`). */
export interface StoredEnvironment {
  id: string
  name: string
  color: string
  variables: ClientVariable[]
  /** The site's key; an environment without one belongs to no site. */
  site?: string
  /** The code it keeps on its site, written when a change of the lists would have moved it (`keepCodes`). */
  code?: string
}

export type EnvironmentLists = Record<ClientProtocol, readonly StoredEnvironment[]>

/** The site a stored environment belongs to ('' for none). */
export const siteOf = (stored: { site?: string }): string => stored.site?.trim() ?? ''

const nameKey = (name: string): string => name.trim().toLowerCase()

/** An environment's code, always one a site can hold (sitesApi `CODE`): its name when that is one plain word, else the
 *  name with every other character as `_`, after `env` when it would not start with a letter or digit (测试 is `env__`),
 *  cut to fit 32 characters with `suffix`. The same as Rust `sites::environment_code`. */
export function environmentCode(name: string, suffix = ''): string {
  const plain = name.trim().replace(/[^A-Za-z0-9_-]/g, '_')
  const code = /^[A-Za-z0-9]/.test(plain) ? plain : `env${plain}` // i18n-ignore: a code, not a word
  return code.slice(0, 32 - suffix.length) + suffix
}

export interface ListedEnvironment {
  site: string
  code: string
  name: string
}

/** A site environment's own spelling for a code, when the site has it (a tab keeps the site's spelling). */
function siteSpelling(site: string, code: string): string {
  return findEnv(findSite(currentSites(), site), code)?.env ?? code
}

/** A code an entry keeps (`code`), if it is one a site takes. */
function storedCode(stored: StoredEnvironment): string | undefined {
  const code = typeof stored.code === 'string' ? stored.code.trim() : ''
  return SITE_CODE.test(code) ? code : undefined
}

/**
 * Every site × environment name across the lists, first seen first (gRPC-Web's order, then JS-SDK's, then gRPC's).
 * A name keeps the code stored on its entries (`code`, the first in that order; one another name claimed first is
 * ignored). Every other name gets its code from its name, and two names on one site that make the same code are told
 * apart by a number, so each stays its own environment. The same as Rust `sites::codes_on`. `site`: only that site's.
 */
export function listedEnvironments(lists: EnvironmentLists, site?: string): ListedEnvironment[] {
  const seen = new Map<string, { where: string; name: string; stored?: string }>()
  for (const protocol of ENVIRONMENT_PROTOCOLS) {
    for (const environment of lists[protocol]) {
      const where = siteOf(environment)
      if (!where) continue
      if (site !== undefined && !sameKey(where, site)) continue
      if (!nameKey(environment.name)) continue
      const key = `${nameKey(where)}\u0000${nameKey(environment.name)}`
      const found = seen.get(key)
      if (!found) seen.set(key, { where, name: environment.name.trim(), stored: storedCode(environment) })
      else if (found.stored === undefined) found.stored = storedCode(environment)
    }
  }
  const codes = new Set<string>()
  const codeKey = (where: string, code: string): string => `${nameKey(where)}\u0000${code.toLowerCase()}`
  const chosen = new Map<string, string>()
  for (const [key, one] of seen) {
    if (one.stored === undefined || codes.has(codeKey(one.where, one.stored))) continue
    codes.add(codeKey(one.where, one.stored))
    chosen.set(key, one.stored)
  }
  return [...seen].map(([key, one]) => {
    let code = chosen.get(key)
    if (code === undefined) {
      code = environmentCode(one.name)
      for (let next = 2; codes.has(codeKey(one.where, code)); next += 1) code = environmentCode(one.name, `_${next}`)
      codes.add(codeKey(one.where, code))
    }
    return { site: one.where, code: siteSpelling(one.where, code), name: one.name }
  })
}

/**
 * After a change of the lists: each name `before` listed that the change would move to another code keeps its old one,
 * stored on its entries (`code`), so it stays the same environment (its values, addresses, credentials, Pulsar binding
 * and AI permissions stay on that code). A stale stored code of another name in the way goes. The same as Rust
 * `sites::keep_codes`. Returns `lists` itself when nothing moved.
 */
export function keepCodes(before: readonly ListedEnvironment[], lists: EnvironmentLists): EnvironmentLists {
  const was = (where: string, name: string): ListedEnvironment | undefined => before.find((one) => sameKey(one.site, where) && nameKey(one.name) === nameKey(name))
  let current = lists
  // Each round fixes at least one more name for good, so it ends.
  for (let round = 0; round <= before.length; round += 1) {
    const moved = listedEnvironments(current).flatMap((now) => {
      const old = was(now.site, now.name)
      return old && !sameKey(old.code, now.code) ? [old] : []
    })
    if (moved.length === 0) break
    const next = {} as Record<ClientProtocol, StoredEnvironment[]>
    for (const protocol of ENVIRONMENT_PROTOCOLS) {
      next[protocol] = current[protocol].map((stored) => {
        const where = siteOf(stored)
        if (!where) return stored
        const hit = moved.find((one) => sameKey(one.site, where) && nameKey(one.name) === nameKey(stored.name))
        if (hit) return stored.code === hit.code ? stored : { ...stored, code: hit.code }
        const own = storedCode(stored)
        if (!was(where, stored.name) && own !== undefined && moved.some((one) => sameKey(one.site, where) && sameKey(one.code, own))) {
          const { code: _dropped, ...rest } = stored
          return rest
        }
        return stored
      })
    }
    current = next
  }
  return current
}

/** The stored environment of one protocol behind a code, if that list has it. */
function storedFor(lists: EnvironmentLists, protocol: ClientProtocol, listed: ListedEnvironment): StoredEnvironment | undefined {
  return lists[protocol].find((environment) => sameKey(siteOf(environment), listed.site) && nameKey(environment.name) === nameKey(listed.name))
}

const isUrl = (key: string): boolean => key.trim().toUpperCase() === 'URL'
const isGrpcUrl = (key: string): boolean => key.trim().toUpperCase() === 'GRPC_URL'
const isSdkUrl = (key: string): boolean => key.trim().toUpperCase() === 'SDK_URL'

/** A list's own URL value, if it has one. */
const urlOf = (stored: StoredEnvironment | undefined): string | undefined => stored?.variables.find((variable) => isUrl(variable.key))?.value

/** The JS-SDK list's URL shows as SDK_URL when it differs from gRPC-Web's (and that list names no SDK_URL itself). */
function sdkRenamesUrl(lists: EnvironmentLists, listed: ListedEnvironment): boolean {
  const web = urlOf(storedFor(lists, 'grpc-web', listed))
  const sdk = storedFor(lists, 'sdk', listed)
  const own = urlOf(sdk)
  return web !== undefined && own !== undefined && web !== own && !sdk!.variables.some((variable) => isSdkUrl(variable.key))
}

/** The gRPC list's address is GRPC_URL in the Client unless that list already names one. */
const grpcRenamesUrl = (stored: StoredEnvironment | undefined): boolean => stored !== undefined && !stored.variables.some((variable) => isGrpcUrl(variable.key))

/** One protocol's variables as the Client names them. `renameSdk`: the JS-SDK URL shows as SDK_URL. */
function viewOf(protocol: ClientProtocol, stored: StoredEnvironment | undefined, renameSdk: boolean): ClientVariable[] {
  if (!stored) return []
  const alias = protocol === 'grpc' && grpcRenamesUrl(stored) ? 'GRPC_URL' : protocol === 'sdk' && renameSdk ? 'SDK_URL' : null
  return stored.variables.map(({ key, value }) => ({ key: alias !== null && isUrl(key) ? alias : key, value }))
}

/** The protocols' order for a tab of `first`: its own list first, then the default order. */
function order(first?: ClientProtocol): ClientProtocol[] {
  return first ? [first, ...ENVIRONMENT_PROTOCOLS.filter((protocol) => protocol !== first)] : [...ENVIRONMENT_PROTOCOLS]
}

/** The stored environment of each list that has this one, `first`'s list first (the order a send reads values in). */
export function storedEnvironments(lists: EnvironmentLists, listed: ListedEnvironment, first?: ClientProtocol): StoredEnvironment[] {
  return order(first).flatMap((protocol) => storedFor(lists, protocol, listed) ?? [])
}

/** One environment's values: each name once, first value found wins (`first`'s list first). */
export function environmentValues(lists: EnvironmentLists, listed: ListedEnvironment, first?: ClientProtocol): ClientVariable[] {
  const values: ClientVariable[] = []
  // A JS-SDK tab reads its own URL as URL (what it always sent to); every other view shows it apart, as SDK_URL.
  const renameSdk = first !== 'sdk' && sdkRenamesUrl(lists, listed)
  for (const protocol of order(first)) {
    // The web address is the web lists' URL: a gRPC tab's own list never stands in for it, and the other way round.
    for (const variable of viewOf(protocol, storedFor(lists, protocol, listed), renameSdk)) {
      if (!variable.key.trim() || values.some((known) => nameKey(known.key) === nameKey(variable.key))) continue
      values.push(variable)
    }
  }
  return values
}

/** A stable number for what a row holds: it changes whenever a value does. */
export function contentVersion(text: string): number {
  let hash = 5381
  for (let index = 0; index < text.length; index += 1) hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0
  return hash
}

export const environmentRowId = (code: string, site: string): string => `${site}/${code}`

/** A row's colour: the first list's colour for that environment. */
const rowColorOf = (lists: EnvironmentLists, listed: ListedEnvironment): string =>
  ENVIRONMENT_PROTOCOLS.map((protocol) => storedFor(lists, protocol, listed)?.color).find(Boolean) ?? 'green'

/** The rows the Client reads: one per environment, on the one site. `first`: whose values win for a tab. */
export function environmentRows(lists: EnvironmentLists, first?: ClientProtocol): ClientEnvironment[] {
  return listedEnvironments(lists).map((listed) => {
    const variables = environmentValues(lists, listed, first)
    const color = rowColorOf(lists, listed)
    return {
      id: environmentRowId(listed.code, listed.site),
      name: null,
      site_code: listed.site,
      environment_code: listed.code,
      color,
      variables,
      version: contentVersion(JSON.stringify([color, ENVIRONMENT_PROTOCOLS.map((protocol) => storedFor(lists, protocol, listed)?.variables ?? [])])),
    }
  })
}

/**
 * The listed environment of a pair, or null. A site environment no list has yet is listed too (with no values), so a
 * first save there creates it; a pair on no known site is null.
 */
export function listedFor(lists: EnvironmentLists, pair: EnvironmentPair): ListedEnvironment | null {
  const found = listedEnvironments(lists, pair.site).find((listed) => sameKey(listed.code, pair.environment))
  if (found) return found
  const site = findSite(currentSites(), pair.site)
  if (!site || !SITE_CODE.test(pair.environment)) return null
  const env = findEnv(site, pair.environment)
  if (!env) return null
  return { site: site.key, code: env.env, name: env.env }
}

/** The row id of a listed environment (what `environmentRows` gives it). */
export const rowIdOf = (listed: ListedEnvironment): string => environmentRowId(listed.code, listed.site)

/**
 * Which lists one Client name is written to, and under which name there. `shownUrl` is the URL the edited row
 * showed: only lists that held that address get the new one, so a list with an address of its own keeps it.
 */
function targets(key: string, lists: EnvironmentLists, listed: ListedEnvironment, shownUrl: string | undefined): Array<{ protocol: ClientProtocol; key: string }> {
  const grpc = storedFor(lists, 'grpc', listed)
  if (isGrpcUrl(key)) return [{ protocol: 'grpc', key: grpcRenamesUrl(grpc) || !grpc ? 'URL' : key }]
  if (isSdkUrl(key) && sdkRenamesUrl(lists, listed)) return [{ protocol: 'sdk', key: 'URL' }]
  if (isUrl(key)) {
    // A gRPC list that names its own GRPC_URL keeps a URL of its own, which is the web address.
    const web: ClientProtocol[] = grpc && !grpcRenamesUrl(grpc) ? ['grpc-web', 'sdk', 'grpc'] : ['grpc-web', 'sdk']
    const held = web.filter((protocol) => urlOf(storedFor(lists, protocol, listed)) !== undefined)
    // No list has an address yet: every web list gets the first one.
    const written = held.length === 0 ? web : held.filter((protocol) => urlOf(storedFor(lists, protocol, listed)) === shownUrl)
    return written.map((protocol) => ({ protocol, key }))
  }
  const holding = ENVIRONMENT_PROTOCOLS.filter((protocol) => storedFor(lists, protocol, listed) !== undefined)
  return (holding.length > 0 ? holding : [...ENVIRONMENT_PROTOCOLS]).map((protocol) => ({ protocol, key }))
}

export interface ListWrite {
  protocol: ClientProtocol
  environments: StoredEnvironment[]
}

/**
 * What a save of one environment's values writes: for each list it touches, that list as it will be. Only names
 * whose value changed (or that were added or removed) are written; a list without this environment gets it when a
 * value belongs there. `makeId` names an environment new to a list.
 */
export function environmentWrites(lists: EnvironmentLists, listed: ListedEnvironment, next: readonly ClientVariable[], makeId: () => string, color?: string): ListWrite[] {
  const before = environmentValues(lists, listed)
  const valueOf = (variables: readonly ClientVariable[], key: string): string | undefined => variables.find((variable) => nameKey(variable.key) === nameKey(key))?.value
  const shownUrl = valueOf(before, 'URL')
  const changed = next.filter((variable) => variable.key.trim() && valueOf(before, variable.key) !== variable.value)
  const removed = before.filter((variable) => valueOf(next, variable.key) === undefined)
  const edits = new Map<ClientProtocol, { set: ClientVariable[]; remove: string[] }>()
  const edit = (protocol: ClientProtocol) => edits.get(protocol) ?? edits.set(protocol, { set: [], remove: [] }).get(protocol)!
  for (const variable of changed) for (const target of targets(variable.key, lists, listed, shownUrl)) edit(target.protocol).set.push({ key: target.key, value: variable.value })
  for (const variable of removed) for (const target of targets(variable.key, lists, listed, shownUrl)) edit(target.protocol).remove.push(target.key)
  // A list new to this environment takes the row's colour; `color` itself is only a change the person made.
  const rowColor = color ?? rowColorOf(lists, listed)
  const writes: ListWrite[] = []
  for (const protocol of ENVIRONMENT_PROTOCOLS) {
    const change = edits.get(protocol)
    if (!change && color === undefined) continue
    const stored = storedFor(lists, protocol, listed)
    if (!stored && (!change || change.set.length === 0)) continue
    const current = stored?.variables ?? []
    const kept = current.filter((variable) => !change?.remove.some((key) => nameKey(key) === nameKey(variable.key)))
    const set = change?.set ?? []
    const updated = kept.map((variable) => set.find((entry) => nameKey(entry.key) === nameKey(variable.key)) ?? variable)
    const added = set.filter((entry) => !kept.some((variable) => nameKey(variable.key) === nameKey(entry.key)))
    const variables = [...updated, ...added]
    // Nothing of this list changes: it is not written.
    if (stored && (color === undefined || color === stored.color) && JSON.stringify(variables) === JSON.stringify(stored.variables)) continue
    const environment: StoredEnvironment = stored
      ? { ...stored, ...(color === undefined ? {} : { color }), variables }
      : { id: makeId(), name: listed.name, color: rowColor, variables: added, site: listed.site }
    writes.push({ protocol, environments: stored ? lists[protocol].map((item) => (item === stored ? environment : item)) : [...lists[protocol], environment] })
  }
  return writes
}

/** Taking an environment away: its entry leaves every list that has it. */
export function environmentRemovals(lists: EnvironmentLists, listed: ListedEnvironment): ListWrite[] {
  return ENVIRONMENT_PROTOCOLS.flatMap((protocol) => {
    const stored = storedFor(lists, protocol, listed)
    return stored ? [{ protocol, environments: lists[protocol].filter((item) => item !== stored) }] : []
  })
}
