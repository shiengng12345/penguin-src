// The sites and environments a tab may pick: Penguin's sites (src/workbench/sites, configured in Settings) and each
// site's environments, plus any environment a list already holds on a site (penguinEnvironments.ts). Read again
// whenever either changes.
import { useEffect, useMemo } from 'react'

import { useAppStore } from '@/lib/store'
import { cascading, CODE, landSiteEnv, sameKey, useSites, type Site } from '../sites/sitesApi'
import { listedEnvironments, type EnvironmentLists, type ListedEnvironment } from './penguinEnvironments'

export interface ListEnvironment {
  code: string
  name: string
  active: boolean
  version: number
}

export interface ListSite {
  code: string
  name: string
  active: boolean
  version: number
}

export interface SiteEnvironment {
  site: string
  environment: string
  environment_name: string
  active: boolean
  imported: boolean
  version: number
}

export interface SiteLists {
  /** The environments by code and name. */
  environments: ListEnvironment[]
  sites: ListSite[]
  /** Which environments each site has. */
  pairs: SiteEnvironment[]
}

/** Before the lists have loaded: nothing on offer. */
export const NO_LISTS: SiteLists = { environments: [], sites: [], pairs: [] }

/** For a module whose places are the sites' own environments, nothing listed beside them. */
export const NO_ENVIRONMENT_LISTS: EnvironmentLists = { 'grpc-web': [], grpc: [], sdk: [] }

/** The lists over Penguin's sites and its environment lists: every site, and each one's environments. */
export function siteListsOf(lists: EnvironmentLists, sites: readonly Site[]): SiteLists {
  const listed = listedEnvironments(lists)
  // Keyed lookups (site × code, case-insensitive) keep this linear in the number of pairs.
  const key = (site: string, code: string): string => `${site.trim().toLowerCase()}\u0000${code.trim().toLowerCase()}`
  const listedBySite = new Map<string, ListedEnvironment[]>()
  const listedName = new Map<string, string>()
  for (const one of listed) {
    const site = one.site.trim().toLowerCase()
    const onSite = listedBySite.get(site)
    if (onSite) onSite.push(one)
    else listedBySite.set(site, [one])
    if (!listedName.has(key(one.site, one.code))) listedName.set(key(one.site, one.code), one.name)
  }
  const pairs: SiteEnvironment[] = []
  const seen = new Set<string>()
  const environments = new Map<string, ListEnvironment>()
  const add = (site: string, code: string, name: string): void => {
    if (seen.has(key(site, code))) return
    seen.add(key(site, code))
    pairs.push({ site, environment: code, environment_name: name, active: true, imported: false, version: 1 })
    if (!environments.has(code.toLowerCase())) environments.set(code.toLowerCase(), { code, name, active: true, version: 1 })
  }
  for (const site of sites) {
    for (const env of site.environments) add(site.key, env.env, listedName.get(key(site.key, env.env)) ?? env.env)
    // An environment a list holds on this site that the site does not list yet (it is being landed there).
    for (const one of listedBySite.get(site.key.trim().toLowerCase()) ?? []) add(site.key, one.code, one.name)
  }
  return {
    environments: [...environments.values()],
    sites: sites.map((site) => ({ code: site.key, name: site.key, active: true, version: 1 })),
    pairs,
  }
}

/** Environments the lists hold on a site that the site does not list yet: what landing adds there. */
export function unlanded(listed: readonly ListedEnvironment[], sites: readonly Site[]): Array<{ site: string; env: string }> {
  return listed.flatMap((one) => {
    const site = sites.find((candidate) => sameKey(candidate.key, one.site))
    if (!site || !CODE.test(one.code) || site.environments.some((env) => sameKey(env.env, one.code))) return []
    return [{ site: site.key, env: one.code }]
  })
}

let landing = false

/**
 * Existing environments land on their site (one without a site lands nowhere): each one a list holds becomes an
 * environment of that site, so Settings and every picker list it. Adds only (Rust's `site_env_land`): an old copy of
 * the sites list can at worst add one back, never clear an environment's addresses.
 */
async function land(lists: EnvironmentLists, sites: readonly Site[]): Promise<void> {
  if (landing || cascading()) return
  landing = true
  try {
    // shortcut: one at a time, few environments; a failure is left for the next change to retry.
    for (const missing of unlanded(listedEnvironments(lists), sites)) await landSiteEnv(missing.site, missing.env).catch(() => undefined)
  } finally {
    landing = false
  }
}

/** Penguin's three environment lists as they are now in its store. */
export function useEnvironmentLists(): EnvironmentLists {
  const grpcWeb = useAppStore((state) => state.grpcWebEnvironments)
  const grpc = useAppStore((state) => state.grpcEnvironments)
  const sdk = useAppStore((state) => state.sdkEnvironments)
  return useMemo(() => ({ 'grpc-web': grpcWeb, grpc, sdk }), [grpcWeb, grpc, sdk])
}

/** The lists every picker offers; they follow Penguin's sites and environment lists as they change. */
export function useSiteLists(): SiteLists {
  const lists = useEnvironmentLists()
  const { sites, loaded } = useSites()
  useEffect(() => { if (loaded) void land(lists, sites) }, [lists, sites, loaded])
  return useMemo(() => siteListsOf(lists, sites), [lists, sites])
}

type ListValue = ListEnvironment | ListSite

/** What a person reads for a stored code. A code off the list (archived rows may hold one) shows as it is. */
export const valueName = (values: ReadonlyArray<Pick<ListValue, 'code' | 'name'>>, code: string | null | undefined): string =>
  values.find((value) => value.code === code)?.name ?? code ?? ''

/** What a form offers: the active values, and whatever this row already holds even once turned off. */
export function offeredValues<V extends ListValue>(values: readonly V[], held: string | null | undefined): V[] {
  return values.filter((value) => value.active || value.code === held)
}

/** Whether a tab's pair is still one of the lists' (its site or environment may have been removed since). */
export const pairListed = (lists: SiteLists, pair: { site: string; environment: string }): boolean =>
  lists.pairs.some((one) => sameKey(one.site, pair.site) && sameKey(one.environment, pair.environment))

/** The place a row already holds: kept on offer even once switched off. */
export type Held = { site: string | null; environment: string | null }

/** A site's environments a form offers: the ones switched on, and whatever this row already holds. */
export function sitePairs(lists: SiteLists, site: string | null | undefined, held?: Held): SiteEnvironment[] {
  return lists.pairs.filter((pair) => pair.site === site && (pair.active || (held?.site === site && held?.environment === pair.environment)))
}

/** Sites a form offers: the ones switched on that have at least one environment on, and the one this row holds. */
export function offeredSites(lists: SiteLists, held?: string | null): ListSite[] {
  return lists.sites.filter((site) => site.code === held || (site.active && lists.pairs.some((pair) => pair.site === site.code && pair.active)))
}

/** Sites a form offers for this environment: the offered sites that have it switched on; any of them while none is chosen. */
export const sitesWithEnvironment = (lists: SiteLists, environment: string): ListSite[] =>
  offeredSites(lists).filter((site) => environment === '' || sitePairs(lists, site.code).some((pair) => pair.environment === environment))

export interface Choice { value: string; label: string }

/**
 * The environments on offer for these sites. A form offers what every one of them has switched on (and what
 * the row holds); with no site yet, what any offered site has. A filter lists a site's every environment, or
 * the whole dictionary when no one site is chosen, so old rows stay findable.
 */
export function environmentChoices(lists: SiteLists, sites: readonly string[], filter = false, held?: Held): Choice[] {
  const named = (code: string): Choice => ({ value: code, label: valueName(lists.environments, code) })
  const [first, ...rest] = sites
  if (first === undefined) {
    if (filter) return lists.environments.map(({ code }) => named(code))
    const offered = new Set(offeredSites(lists).map((site) => site.code))
    return [...new Set(lists.pairs.filter((pair) => pair.active && offered.has(pair.site)).map((pair) => pair.environment))].map(named)
  }
  const of = (site: string): SiteEnvironment[] => filter ? lists.pairs.filter((pair) => pair.site === site) : sitePairs(lists, site, held)
  return of(first)
    .filter((pair) => rest.every((site) => of(site).some((other) => other.environment === pair.environment)))
    .map((pair) => ({ value: pair.environment, label: pair.environment_name }))
}


