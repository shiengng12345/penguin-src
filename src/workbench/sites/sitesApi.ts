// Penguin's sites (src-tauri/src/sites): one list every module reads. A site is a business instance key (CP, NP…),
// each with its own environments (QAT, UAT…). The list lives in Rust; this file keeps one copy for every page, so a
// change made anywhere (Settings, an MCP tool through the app) shows everywhere at once.
import { invoke } from '@tauri-apps/api/core'
import { useEffect, useSyncExternalStore } from 'react'

import { onNetwork } from '../ai/aiApi'

export type EndpointCheck = 'ok' | 'credentials_rejected' | 'unreachable' | 'sase_off' | 'error'

export interface EndpointStatus {
  status: EndpointCheck
  checkedAt: number
}

export interface SiteEnv {
  env: string
  vaultUrl: string | null
  argoUrl: string | null
  /** Pulsar connection ids bound to this site × environment. */
  pulsars: string[]
  vaultStatus: EndpointStatus | null
  argoStatus: EndpointStatus | null
  /** The Vault mount the Vault page opens on here, the owner's choice (none: the page picks). */
  vaultMount?: string | null
  /** SLS 日志: this place's logstores, in the owner's order, across projects (the page and the AI read them in this order). */
  slsLogstores?: SiteSlsLogstore[]
  /** Grafana: the label = value pairs that mean this place in Grafana's data (all must hold); empty until the owner fills it. */
  grafanaLabels?: GrafanaLabel[]
  /** The 平台环境 this place is linked to (null: not linked); changed only by `platform_route_set`. */
  platform?: PlatformLink | null
  /** How Vault and Argo CD are reached here: 直连 or 经过平台 (经过平台 only with a link). */
  vaultRoute?: PlatformWay
  argoRoute?: PlatformWay
}

/** A 平台环境: the three values the platform's /me lists it by. */
export interface PlatformLink {
  site: string
  project: string
  env: string
}

export type PlatformWay = 'direct' | 'platform'

export interface GrafanaLabel {
  name: string
  value: string
}

/** One logstore of a site × environment: its project, its name, and the project's own region (null: not known). */
export interface SiteSlsLogstore {
  project: string
  logstore: string
  region: string | null
}

export interface Site {
  key: string
  environments: SiteEnv[]
}

export interface SiteEnvInput {
  site: string
  env: string
  /** Renames this environment. */
  previousEnv?: string | null
  vaultUrl?: string | null
  argoUrl?: string | null
  /** The address fields the owner saved here: only their credentials (and those of a changed address) follow. */
  confirmed?: ('vault' | 'argocd')[]
}

export interface MergeReport {
  addedSites: string[]
  addedEnvironments: string[]
  conflicts: string[]
}

/** The same rule as Rust's `validate_code`: one plain word, so it can sit in a tab, a URL and an MCP call. */
export const CODE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/

export const sameKey = (a: string | null | undefined, b: string | null | undefined): boolean =>
  (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase()

// --- the one copy --------------------------------------------------------------------------------

interface Snapshot {
  sites: readonly Site[]
  loaded: boolean
  error: string | null
}

let snapshot: Snapshot = { sites: [], loaded: false, error: null }
const listeners = new Set<() => void>()
let loading: Promise<readonly Site[]> | null = null
/** Bumped by every list a write publishes: a read begun before one is older than it. */
let generation = 0

function publish(next: Snapshot): void {
  snapshot = next
  for (const listener of listeners) listener()
}

/** What Rust answered, as a list of sites; anything else is refused rather than shown. */
function checked(answer: unknown): Site[] {
  if (!Array.isArray(answer) || !answer.every((site) => typeof site === 'object' && site !== null && typeof site.key === 'string' && Array.isArray(site.environments))) {
    throw new Error('The sites list came back in an unexpected shape')
  }
  return answer as Site[]
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Writes sent and not yet published. */
let writesOpen = 0
/** Two writes were open at once since the list was last read fresh. */
let overlapped = false

/**
 * Runs one write, from sending it to publishing the list it answers, which becomes the copy everyone reads. Each write
 * runs on its own connection, so two at once can answer in any order, and the later answer can be the older list. The
 * last of writes that overlapped therefore reads the list again once every one of them is done, and that is what stays.
 */
export async function writing(run: () => Promise<unknown>): Promise<Site[]> {
  writesOpen += 1
  if (writesOpen > 1) overlapped = true
  try {
    const sites = publishSites(await run())
    // A failed read leaves this write's answer up (the listSites error is on the snapshot).
    return writesOpen === 1 && overlapped ? await readAfterOverlap().catch(() => sites) : sites
  } catch (error) {
    if (writesOpen === 1 && overlapped) void readAfterOverlap().catch(() => undefined)
    throw error
  } finally {
    writesOpen -= 1
  }
}

function readAfterOverlap(): Promise<Site[]> {
  overlapped = false
  return listSites().then((sites) => [...sites])
}

const written = (run: Promise<Site[]>): Promise<Site[]> => writing(() => run)

/** Makes a list Rust answered the copy everyone reads (siteCascade publishes one only after the lists that follow it). */
export function publishSites(answer: unknown): Site[] {
  const sites = checked(answer)
  generation += 1
  // A read under way began before this write: the next caller starts a new one.
  loading = null
  publish({ sites, loaded: true, error: null })
  return sites
}

/** Reads the list from Rust (once at a time) and shares it. A read a write published over meanwhile is dropped: its
 *  answer may predate the write (a removed site would show again); the caller gets the newer list. */
export function listSites(): Promise<readonly Site[]> {
  if (loading) return loading
  const began = generation
  const read: Promise<readonly Site[]> = invoke<Site[]>('sites_list')
    .then(checked)
    .then((sites) => {
      if (generation !== began) return snapshot.sites
      publish({ sites, loaded: true, error: null })
      return sites
    })
    .catch((error: unknown) => {
      if (generation !== began) return snapshot.sites
      publish({ ...snapshot, loaded: true, error: messageOf(error) })
      throw error
    })
    .finally(() => { if (loading === read) loading = null })
  loading = read
  return read
}

/** Checks again every address whose last check was not ok (Rust `sites::recheck`: once per 30 s each, sooner once the
 *  network check sees it answer) and shares the list Rust answers. That is always the list as stored now, so a status
 *  that turned ok by another path (an AI call) shows too. A failure leaves the list as it is. */
export async function recheckSites(): Promise<void> {
  try {
    await writing(() => invoke<Site[]>('sites_recheck'))
  } catch { /* nothing changed */ }
}

/** A status the re-check looks at again. A login Argo CD refused is not one (Rust never sends it again by itself: failed
 *  logins lock the account), so the page does not keep asking for it. */
const staleStatus = (sites: readonly Site[]): boolean => sites.some(({ environments }) => environments.some((env) =>
  (env.vaultStatus != null && env.vaultStatus.status !== 'ok') || (env.argoStatus != null && !['ok', 'credentials_rejected'].includes(env.argoStatus.status))))

/** A stale "cannot be reached" clears by itself on every page that shows it (the app mounts this once): every address
 *  whose last check was not ok is checked again when the app opens, when the window comes back to the front, when the
 *  network check sees a Vault or Argo CD address answer, and every 35 s while one is stale and the window is in sight. */
export function useStaleRecheck(): void {
  useEffect(() => {
    void recheckSites()
    const back = (): void => { void recheckSites() }
    window.addEventListener('focus', back)
    let answering = new Set<string>()
    let live = true
    let stop: (() => void) | undefined
    // Longer than Rust's 30 s per address, so a tick never arrives a moment too early. Out of sight nothing is asked:
    // coming back asks (focus).
    const retry = window.setInterval(() => {
      if (document.visibilityState !== 'hidden' && staleStatus(snapshot.sites)) void recheckSites()
    }, 35_000)
    void onNetwork((status) => {
      if (!live) return
      const now = new Set(status.checks.filter((check) => (check.module === 'vault' || check.module === 'argocd') && check.ok === true).map((check) => check.target))
      // An address that answers and did not before; the first round heard counts.
      const turned = [...now].some((target) => !answering.has(target))
      answering = now
      if (turned) void recheckSites()
    }).then((off) => { if (live) stop = off; else off() })
    return () => { live = false; window.clearInterval(retry); window.removeEventListener('focus', back); stop?.() }
  }, [])
}

export function currentSites(): readonly Site[] {
  return snapshot.sites
}

export function subscribeSites(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

const getSnapshot = (): Snapshot => snapshot

/** The list for a page: loaded on first use, and kept current. */
export function useSites(): Snapshot & { reload(): Promise<readonly Site[]> } {
  const current = useSyncExternalStore(subscribeSites, getSnapshot, getSnapshot)
  useEffect(() => { if (!snapshot.loaded && loading === null) void listSites().catch(() => undefined) }, [])
  return { ...current, reload: listSites }
}

export const findSite = (sites: readonly Site[], key: string): Site | undefined => sites.find((site) => sameKey(site.key, key))

export const findEnv = (site: Site | undefined, env: string): SiteEnv | undefined => site?.environments.find((one) => sameKey(one.env, env))

// --- writes (the same Rust functions the MCP tools call) -----------------------------------------

let cascades = 0

/** A site or environment renamed or removed is moving the lists that follow it (siteCascade): landing waits. */
export const cascading = (): boolean => cascades > 0

/** Runs `run` as such a move; whoever runs it publishes the sites after it, so landing then sees both lists fresh. */
export async function whileCascading<T>(run: () => Promise<T>): Promise<T> {
  cascades += 1
  try { return await run() } finally { cascades -= 1 }
}

/** The writes as Rust answers them, not yet published (siteCascade). */
export const siteCommands = {
  upsertSite: (key: string, previousKey?: string | null): Promise<Site[]> => invoke<Site[]>('sites_upsert', { key, previousKey: previousKey ?? null }),
  deleteSite: (key: string): Promise<Site[]> => invoke<Site[]>('sites_delete', { key }),
  upsertSiteEnv: (input: SiteEnvInput): Promise<Site[]> =>
    invoke<Site[]>('site_env_upsert', {
      input: { site: input.site, env: input.env, previousEnv: input.previousEnv ?? null, vaultUrl: input.vaultUrl ?? null, argoUrl: input.argoUrl ?? null },
      confirmed: input.confirmed ?? [],
    }),
  deleteSiteEnv: (site: string, env: string): Promise<Site[]> => invoke<Site[]>('site_env_delete', { site, env }),
}

export const upsertSite = (key: string, previousKey?: string | null): Promise<Site[]> => written(siteCommands.upsertSite(key, previousKey))

export const deleteSite = (key: string): Promise<Site[]> => written(siteCommands.deleteSite(key))

export const upsertSiteEnv = (input: SiteEnvInput): Promise<Site[]> => written(siteCommands.upsertSiteEnv(input))

export const deleteSiteEnv = (site: string, env: string): Promise<Site[]> => written(siteCommands.deleteSiteEnv(site, env))

/** The owner's order (dragged in Settings): every site key once, or every environment of one site once. */
export const reorderSites = (keys: readonly string[]): Promise<Site[]> => written(invoke<Site[]>('sites_reorder', { keys }))
export const reorderSiteEnvs = (site: string, envs: readonly string[]): Promise<Site[]> => written(invoke<Site[]>('site_envs_reorder', { site, envs }))

/** Adds an environment the Client lists to its site; one already there is left exactly as it is. */
export const landSiteEnv = (site: string, env: string): Promise<Site[]> => written(invoke<Site[]>('site_env_land', { site, env }))

/** Binds a Pulsar to a site × environment; null unbinds it. */
export const bindPulsar = (connectionId: string, place: { site: string; env: string } | null): Promise<Site[]> =>
  written(invoke<Site[]>('sites_pulsar_bind', { connectionId, site: place?.site ?? null, env: place?.env ?? null }))

/** Adds the sites and environments that are missing here; an address set here is never overwritten. */
export async function mergeSites(sites: readonly Site[]): Promise<MergeReport> {
  const report = await invoke<MergeReport>('sites_merge', { sites })
  await listSites()
  return report
}

/** The Vault mount the Vault page opens on at a site × environment (the owner's default); null clears it. */
export const setVaultDefaultMount = (place: { site: string; env: string }, mount: string | null): Promise<Site[]> =>
  written(invoke<Site[]>('vault_default_mount_set', { site: place.site, env: place.env, mount }))

/** SLS 日志: adds logstores to the end of a site × environment's list (one already there is not added twice). */
export const addSiteSls = (place: { site: string; env: string }, logstores: readonly SiteSlsLogstore[]): Promise<Site[]> =>
  written(invoke<Site[]>('site_env_sls_add', { site: place.site, env: place.env, logstores }))

/** SLS 日志: the whole list of a site × environment in its new order (the page's ↑ ↓ and 移除; not an AI tool). */
export const setSiteSls = (place: { site: string; env: string }, logstores: readonly SiteSlsLogstore[]): Promise<Site[]> =>
  written(invoke<Site[]>('site_env_sls_set', { site: place.site, env: place.env, logstores }))

/** Grafana: the whole label list of a site × environment (the card's 保存; empty clears; not an AI tool, which only adds). */
export const setSiteGrafana = (place: { site: string; env: string }, labels: readonly GrafanaLabel[]): Promise<Site[]> =>
  written(invoke<Site[]>('site_env_grafana_set', { site: place.site, env: place.env, labels }))

/** Links a place to a 平台环境 (`link`; null: not linked, only with both ways direct) and says how its Vault and Argo CD
 *  are reached. Rust refuses a 平台环境 the saved token's `/me` does not list. */
export const setPlatformRoute = (place: { site: string; env: string }, link: PlatformLink | null, vaultRoute: PlatformWay, argoRoute: PlatformWay): Promise<Site[]> =>
  written(invoke<Site[]>('platform_route_set', { site: place.site, env: place.env, link, vaultRoute, argoRoute }))

export const jenkinsUrl = (): Promise<string | null> => invoke<string | null>('jenkins_url_get')

/** Jenkins' clock in minutes from UTC, as image tags write a build's start (UTC+8 until set). */
export const jenkinsTagOffset = (): Promise<number> => invoke<number>('jenkins_tag_offset_get')

/** null goes back to UTC+8. */
export const setJenkinsTagOffset = (minutes: number | null): Promise<number> => invoke<number>('jenkins_tag_offset_set', { minutes })

export const setJenkinsUrl = (url: string | null): Promise<string | null> => invoke<string | null>('jenkins_url_set', { url })

// --- health --------------------------------------------------------------------------------------

/** Pulsar statuses Penguin's connection probe stores that mean something is wrong. */
const PULSAR_PROBLEMS = new Set(['unauthorized', 'forbidden', 'tls_error', 'unreachable'])

export const isProblem = (status: EndpointStatus | null | undefined): boolean => status != null && status.status !== 'ok'

export const isPulsarProblem = (lastStatus: string | undefined): boolean => lastStatus !== undefined && PULSAR_PROBLEMS.has(lastStatus)

export type SiteHealth = 'problem' | 'ok' | 'unconfigured'

/** How many things in one site × environment need fixing. `pulsarStatus`: a connection id's last probe status. */
export function envProblems(env: SiteEnv, pulsarStatus: (id: string) => string | undefined = () => undefined): number {
  return [env.vaultStatus, env.argoStatus].filter(isProblem).length + env.pulsars.filter((id) => isPulsarProblem(pulsarStatus(id))).length
}

export function siteHealth(site: Site, pulsarStatus?: (id: string) => string | undefined): { health: SiteHealth; problems: number } {
  if (site.environments.length === 0) return { health: 'unconfigured', problems: 0 }
  const problems = site.environments.reduce((sum, env) => sum + envProblems(env, pulsarStatus), 0)
  return { health: problems > 0 ? 'problem' : 'ok', problems }
}

/** Problems first, then the list's own order (never alphabetical). */
export function problemFirst(sites: readonly Site[], pulsarStatus?: (id: string) => string | undefined): Site[] {
  const rank = (site: Site): number => ({ problem: 0, ok: 1, unconfigured: 2 })[siteHealth(site, pulsarStatus).health]
  return sites.map((site, index) => ({ site, index })).sort((a, b) => rank(a.site) - rank(b.site) || a.index - b.index).map(({ site }) => site)
}

/** For tests: forget the shared copy. */
export function resetSitesForTests(): void {
  loading = null
  overlapped = false
  snapshot = { sites: [], loaded: false, error: null }
}

/** For tests: the shared copy as if Rust had answered with `sites`. */
export function setSitesForTests(sites: readonly Site[]): void {
  publish({ sites, loaded: true, error: null })
}
