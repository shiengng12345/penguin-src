// Settings > Environments as variables: one table per site, one row per variable name. Values are stored as they
// always were: one set per site and environment (environmentPair.ts). A row reads a name across the site's sets; a
// save writes only the sets whose value changed.
import type { ClientEnvironment } from './clientApi'
import type { SiteLists } from './siteLists'

/** Names compare trimmed and case-insensitively, as a send matches them. */
export const nameKey = (name: string): string => name.trim().toLowerCase()

/** A site's environments a form offers: the ones switched on, in the site's order. */
export function siteEnvironments(lists: SiteLists, site: string): string[] {
  return lists.pairs.filter((pair) => pair.site === site && pair.active).map((pair) => pair.environment)
}

/** The sites this page lists: every site switched on that has an environment on, in the lists' order. */
export function pageSites(lists: SiteLists): Array<{ code: string; name: string; environments: string[] }> {
  return lists.sites
    .filter((site) => site.active)
    .map((site) => ({ code: site.code, name: site.name, environments: siteEnvironments(lists, site.code) }))
    .filter((site) => site.environments.length > 0)
}

export interface StoredSet<V> {
  site_code: string | null
  environment_code: string | null
  variables: V[]
}

/** The sets on a site. */
export function setsOn<S extends StoredSet<unknown>>(rows: readonly S[], site: string): S[] {
  return rows.filter((row) => row.site_code === site && row.environment_code !== null)
}

/** Names over a site's sets, first seen first: in the site's environment order, then any set of an environment now off. */
function namesOf<V extends { key: string }>(sets: ReadonlyArray<StoredSet<V>>, environments: readonly string[]): string[] {
  const rank = (code: string | null): number => { const at = environments.indexOf(code ?? ''); return at < 0 ? environments.length : at }
  const seen = new Map<string, string>()
  for (const set of [...sets].sort((a, b) => rank(a.environment_code) - rank(b.environment_code))) {
    for (const variable of set.variables) if (variable.key.trim() && !seen.has(nameKey(variable.key))) seen.set(nameKey(variable.key), variable.key)
  }
  return [...seen.values()]
}

export interface VariableRow {
  name: string
}

/** A site's rows: every name of its sets, in the site's environment order. */
export function variableRows(site: string, environments: readonly string[], mine: readonly ClientEnvironment[]): VariableRow[] {
  return namesOf(setsOn(mine, site), environments).map((name): VariableRow => ({ name }))
}

/** One name's value in each environment of the sets ('' where it is not set). */
export function valuesOf<V extends { key: string; value: string }>(sets: ReadonlyArray<StoredSet<V>>, name: string, environments: readonly string[]): Record<string, string> {
  return Object.fromEntries(environments.map((environment) => {
    const set = sets.find((candidate) => candidate.environment_code === environment)
    return [environment, set?.variables.find((variable) => nameKey(variable.key) === nameKey(name))?.value ?? '']
  }))
}

export interface SetWrite<S, V> {
  environment: string
  /** The stored set to update; none: a new set for this environment. */
  set?: S
  variables: V[]
}

/**
 * What a save writes, set by set. `from` is the name as stored (null for a new variable), `to` the name now,
 * `values` what the form holds per environment ('' = not set there). A rename also moves the name in the sets of an
 * environment the form does not show (switched off); every other variable of a set stays exactly as it was.
 */
export function variableWrites<V extends { key: string; value: string }, S extends StoredSet<V>>(
  sets: readonly S[], from: string | null, to: string, values: Readonly<Record<string, string>>, make: (key: string, value: string) => V,
): Array<SetWrite<S, V>> {
  const writes: Array<SetWrite<S, V>> = []
  const environments = [...new Set([...Object.keys(values), ...sets.map((set) => set.environment_code!)])]
  for (const environment of environments) {
    const set = sets.find((candidate) => candidate.environment_code === environment)
    const current = set?.variables ?? []
    const at = from === null ? -1 : current.findIndex((variable) => nameKey(variable.key) === nameKey(from))
    const held = at >= 0 ? current[at]! : undefined
    // Unchanged (not shown, or shown as it is, an empty slot included): kept, under the new name. Emptied: taken out.
    const value = !(environment in values) || values[environment] === held?.value ? held?.value : values[environment]!
    const next = current.filter((_, index) => index !== at)
    if (value !== undefined && (value !== '' || held?.value === '')) {
      const entry = held ? { ...held, key: to.trim(), value } : make(to.trim(), value)
      next.splice(at >= 0 ? at : next.length, 0, entry)
    }
    if (!set && next.length === 0) continue
    if (JSON.stringify(next) === JSON.stringify(current)) continue
    writes.push({ environment, set, variables: next })
  }
  return writes
}

/** Deleting a variable: the name leaves every set on the site; nothing else changes. */
export function deleteWrites<V extends { key: string; value: string }, S extends StoredSet<V>>(sets: readonly S[], name: string): Array<SetWrite<S, V>> {
  return sets
    .filter((set) => set.variables.some((variable) => nameKey(variable.key) === nameKey(name)))
    .map((set) => ({ environment: set.environment_code!, set, variables: set.variables.filter((variable) => nameKey(variable.key) !== nameKey(name)) }))
}

/**
 * Why a name cannot be saved, or null. A rename may go to another name only where the two never share an
 * environment's set: that finishes a rename that stopped half way, and never folds two values into one.
 */
export function nameProblem<V extends { key: string }>(name: string, from: string | null, sets: ReadonlyArray<StoredSet<V>>): 'empty' | 'taken' | null {
  if (!name.trim()) return 'empty'
  const has = (set: StoredSet<V>, other: string): boolean => set.variables.some((variable) => nameKey(variable.key) === nameKey(other))
  if (from === null || nameKey(name) !== nameKey(from)) {
    const exists = sets.some((set) => has(set, name))
    if (exists && (from === null || sets.some((set) => has(set, name) && has(set, from)))) return 'taken'
  }
  return null
}
