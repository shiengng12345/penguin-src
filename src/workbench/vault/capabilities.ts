// What can be done at the place a Vault or Argo CD page shows: Rust's `ops_capabilities` answer, read once per place
// by the module and handed down next to PaneShown / PaneStale. Every button, tab, menu item and automatic read asks it:
// what cannot be done there is not drawn and never asked for. Nothing here knows an operation or a kind: the rows, the
// kinds and the reasons are Rust's table (`ops/platform/capability.rs`).
import { createContext, useContext, useEffect, useState } from 'react'

import { findEnv, findSite, useSites, type PlatformWay, type SiteEnv } from '../sites/sitesApi'
import { onPlatformToken, opsCapabilities, type Capabilities, type CapabilityRow, type OpsError, type Place } from './opsApi'
import { forgetReads, sharedRead } from './opsCache'

/** null: a page shown by itself, outside the module (nothing was read, so nothing is hidden). */
export const Caps = createContext<Capabilities | null>(null)
export const useCaps = (): Capabilities | null => useContext(Caps)

/** The row deciding `op` at this place. `on`: the resource kind (an operation split by kind), or `new` / `existing`
 *  (a write). As Rust's `Of::covers`: with no kind given, the `kinds` row decides. */
function rowOf(caps: Capabilities, op: string, on?: string): CapabilityRow | undefined {
  const listed = (row: CapabilityRow): boolean => on === undefined || (row.kinds ?? []).includes(on)
  return [...caps.vault.rows, ...caps.argocd.rows].find((row) => row.op === op && (row.of === 'any'
    || (row.of === 'kinds' ? listed(row) : row.of === 'otherKinds' ? on !== undefined && !listed(row) : row.of === on)))
}

/** `op` can be done at this place (either way). */
export function allowed(caps: Capabilities | null, op: string, on?: string): boolean {
  if (caps === null) return true
  const row = rowOf(caps, op, on)
  return row !== undefined && row.via !== 'none'
}

/** Rust's reason when `op` cannot be done at this place (the page shows it in place of asking); null when it can. */
export function whyNot(caps: Capabilities | null, op: string, on?: string): OpsError | null {
  const row = caps && rowOf(caps, op, on)
  return row && row.via === 'none' ? row.why ?? null : null
}

/** `read()` where `op` can be done at this place; else nothing is asked and the read fails with Rust's reason, which
 *  the page shows as it shows any refusal. */
export const guarded = <T>(caps: Capabilities | null, op: string, on: string | undefined, read: () => Promise<T>): Promise<T> =>
  (allowed(caps, op, on) ? read() : Promise.reject(whyNot(caps, op, on)))

/** `op` goes through the platform at this place. */
export const through = (caps: Capabilities | null, op: string, on?: string): boolean => caps !== null && rowOf(caps, op, on)?.via === 'platform'

/** A workload of `kind` can be restarted here: by the way its restart goes, one of the kinds that way restarts. */
export function restartable(caps: Capabilities | null, kind: string): boolean {
  if (caps === null) return false
  const row = rowOf(caps, 'argocd_restart', kind)
  return row !== undefined && row.via !== 'none' && caps.restartKinds[row.via].includes(kind)
}

/** How `system` is reached at an environment, as saved. */
export const wayOf = (env: SiteEnv, system: 'vault' | 'argocd'): PlatformWay => (system === 'vault' ? env.vaultRoute : env.argoRoute) ?? 'direct'

/** `system` has a way in at an environment: its own address, or the platform. */
export const servedAt = (env: SiteEnv, system: 'vault' | 'argocd'): boolean => (system === 'vault' ? env.vaultUrl : env.argoUrl) !== null || wayOf(env, system) === 'platform'

/** What decides an environment's answer on this side: its link, ways and addresses. */
export const stampOf = (env: SiteEnv): string => [env.platform?.site, env.platform?.project, env.platform?.env, env.vaultRoute, env.argoRoute, env.vaultUrl, env.argoUrl].map((one) => one ?? '').join('\u0001')

/** How many times Rust has said the platform token's state changed since this was mounted: what depends on the token
 *  is read again on each (what can be done at every place is forgotten first, so no page is shown an answer from before). */
export function useTokenTold(): number {
  const [told, setTold] = useState(0)
  useEffect(() => {
    let off: (() => void) | null = null
    let gone = false
    void onPlatformToken(() => { forgetReads('caps:'); setTold((n) => n + 1) }).then((stop) => { if (gone) stop(); else off = stop })
    return () => { gone = true; off?.() }
  }, [])
  return told
}

const FRESH_MS = 10_000
/** The same object for the same answer at a place: a page reads again only when what can be done there changed. The
 *  token's own word is left out: from 有效 to 快过期了 nothing at the place changes (a token that stopped changes its
 *  rows), and a page that read again would spend the platform's reads for nothing. */
const answers = new Map<string, { text: string; value: Capabilities }>()
function answered(place: Place, value: Capabilities): Capabilities {
  const at = `${place.site}/${place.env}`
  const text = JSON.stringify({ ...value, token: null })
  const had = answers.get(at)
  if (had?.text === text) return had.value
  answers.set(at, { text, value })
  return value
}
export type CapsRead = Capabilities | { failed: unknown } | undefined

/**
 * Rust's answer for `place`: undefined until it is in, `{ failed }` when it could not be read. One read per place for
 * every page asking within a moment (the module, the compare's other side, its picker). Read again when the place's
 * link, ways or addresses change, when a credential or the platform is saved (opsApi forgets it), when the token's state
 * changes, and whenever `again` changes.
 */
export function useCapabilities(place: Place | null, again?: unknown): CapsRead {
  const { sites, loaded } = useSites()
  const told = useTokenTold()
  const env = place ? findEnv(findSite(sites, place.site), place.env) : undefined
  // A place the site list no longer has is asked all the same: Rust says what stands there.
  const key = place && loaded ? `caps:${place.site}/${place.env}\u0001${env ? stampOf(env) : ''}` : null
  const [read, setRead] = useState<{ key: string; value: Capabilities | { failed: unknown } } | null>(null)
  useEffect(() => {
    if (key === null || !place) return
    let live = true
    sharedRead(key, FRESH_MS, FRESH_MS, () => opsCapabilities(place).then((value) => answered(place, value)), () => true).read
      .then((value) => { if (live) setRead({ key, value }) }, (failed: unknown) => { if (live) setRead({ key, value: { failed } }) })
    return () => { live = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, again, told])
  return read?.key === key ? read.value : undefined
}
