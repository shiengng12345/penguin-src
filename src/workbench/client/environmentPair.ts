// The Client's values belong to a site and an environment. A tab keeps its choice as `SITE/ENV` (both codes are
// letters, digits, `_` and `-`). For that pair there is one row of values, and the request's own variables win over it.
import type { ClientEnvironment, ClientExecuteInput, ClientVariable, EnvironmentPair } from './clientApi'
import { sameKey } from '../sites/sitesApi'

const CHOICE = /^([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/

export const pairChoice = (pair: EnvironmentPair): string => `${pair.site}/${pair.environment}`

/** The pair a tab's choice names, or null for none. */
export function pairOf(choice: string | null | undefined): EnvironmentPair | null {
  const match = CHOICE.exec(choice ?? '')
  return match ? { site: match[1]!, environment: match[2]! } : null
}

/** "LOCAL · QAT": how a pair reads everywhere. */
export const pairLabel = (pair: EnvironmentPair): string => `${pair.site} · ${pair.environment}`

/** A row's pair; null on a row without one. */
export function rowPair(row: { site_code: string | null; environment_code: string | null }): EnvironmentPair | null {
  return row.site_code && row.environment_code ? { site: row.site_code, environment: row.environment_code } : null
}

// Case-insensitive, as Rust matches a site and an environment (a case-only rename keeps the place).
const samePair = (a: EnvironmentPair | null, b: EnvironmentPair): boolean => a !== null && sameKey(a.site, b.site) && sameKey(a.environment, b.environment)

/** The row for the tab's pair. */
export function pairRows(choice: string | null | undefined, environments: readonly ClientEnvironment[]): { pair: EnvironmentPair | null; mine?: ClientEnvironment } {
  const pair = pairOf(choice)
  if (!pair) return { pair }
  return { pair, mine: environments.find((row) => samePair(rowPair(row), pair)) }
}

/** The pair's values as a send resolves them. */
export function pairValues(choice: string | null | undefined, environments: readonly ClientEnvironment[]): ClientVariable[] {
  return [...(pairRows(choice, environments).mine?.variables ?? [])]
}

/** The pair part of a call, preview or network check. */
export function pairFields(choice: string | null | undefined): Pick<ClientExecuteInput, 'site' | 'environment'> {
  const pair = pairOf(choice)
  return pair ? { ...pair } : {}
}

/** What a result depends on, per pair: the version of the row its values came from. */
export function choiceVersions(environments: readonly ClientEnvironment[]): Array<{ id: string; version: string }> {
  return environments.flatMap((row) => {
    const pair = rowPair(row)
    return pair ? [{ id: pairChoice(pair), version: String(row.version) }] : []
  })
}
