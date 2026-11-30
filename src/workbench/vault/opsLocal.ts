// Per-person conveniences of the Vault module, in Penguin's app storage: the last system and place, Jenkins
// favourites, recent jobs and the parameters last used to trigger each job. Losing them loses nothing that matters
// (Jenkins itself keeps every build's parameters), so an unreadable value just starts empty.
import { getPersistedValue, setPersistedValue } from '@/lib/app-persistence'

export const OPS_LOCAL_KEY = 'penguin.ops.local.v1'

export interface OpsLocal {
  system?: 'vault' | 'argocd' | 'jenkins' | 'grafana' | 'sls' | 'agents'
  place?: { site: string; env: string }
  favourites?: string[]
  recent?: string[]
  /** Job full name -> the parameters last used to trigger it here. Password parameters are never kept. */
  params?: Record<string, Record<string, string>>
  /** Per Grafana address: the dashboard last opened, each dashboard's variable choices, favourites, recent, range. */
  grafana?: Record<string, GrafanaLocal>
  /** The log viewer's own conveniences (sls/slsState.ts). */
  sls?: SlsLocal
  /** Per site × environment (`CP/UAT`): the Vault mount picked last, opened first next time. */
  vaultMount?: Record<string, string>
}

/** A time range: a preset counted from now each time it runs, or two fixed unix seconds. */
export type SlsTime = { preset: string; align?: boolean } | { from: number; to: number }
export interface SlsSaved { name: string; project: string; logstore: string; query: string; time: SlsTime }
/** One open tab: a logstore, with the query, time, page, find text and scroll it was left with (several tabs may show
 *  one logstore). `name` is the owner's own; `pinned` keeps it first and out of 「关闭其他」; `notify` marks new logs. */
export interface SlsTab {
  id: string; project: string; logstore: string; query?: string; time?: SlsTime; page?: number; find?: string; scroll?: number; name?: string; pinned?: boolean; notify?: boolean
  /** The connection address (and its region's name) it was opened under. Under another one it is kept, greyed, and never
   *  queried: the address would be the wrong region's. Tabs from before it was kept get the one in use (stampTabs). */
  endpoint?: string; region?: string
  /** The one log a link opened (`<time>|<packId>|<packMeta>`), shown as a card above the list until closed, and the field
   *  names to mark in it. `logAt`: that link's own id (the view starts again for each). `logRan`: its related-id search
   *  (traceId, requestId) has run, so a change of query since stays. */
  log?: string; mark?: string[]; logAt?: string; logRan?: boolean
  /** The order and page size a link read the logs in (newest first and the owner's size when not given). */
  order?: 'newest' | 'oldest'; size?: number
  /** The site · environment it was opened for (Settings › 站点与环境, or a link): its header says it. */
  place?: { site: string; env: string }
}
/** One investigation (排查): its own tabs and the one shown. */
export interface SlsCase { id: string; name: string; tabs: SlsTab[]; active?: string }
/** `json`: how a value holding JSON is first shown (none kept yet: 对象). `colour`: 彩色 (none kept yet) or 黑白 (false). */
export interface SlsDisplay { wrap: boolean; timeFormat: 'short' | 'full' | 'iso'; hiddenTags: string[]; json?: 'object' | 'raw'; colour?: boolean }

export interface SlsLocal {
  /** The project whose logstores the side list shows (picked last in 切换 or ⌘K, or whose tab was opened or clicked). */
  project?: string
  /** Per connection address: the project browsed last there, shown again when that region is used again. */
  projectBy?: Record<string, string>
  /** Before 排查: the open tabs and the one shown (read once into the first case, see slsCases.ts). */
  tabs?: SlsTab[]
  active?: string
  cases?: SlsCase[]
  /** The case shown. */
  caseId?: string
  favourites?: string[]
  saved?: SlsSaved[]
  /** Queries run, newest first. */
  history?: string[]
  times?: SlsTime[]
  display?: SlsDisplay
  /** `project/logstore` -> the fields shown (none: all). */
  shown?: Record<string, string[]>
  perPage?: number
}

export const slsLocal = (): SlsLocal => readLocal().sls ?? {}
export const writeSlsLocal = (change: (current: SlsLocal) => SlsLocal): SlsLocal => writeLocal((local) => ({ ...local, sls: change(local.sls ?? {}) })).sls!

export const DEFAULT_SLS_DISPLAY: SlsDisplay = { wrap: true, timeFormat: 'short', hiddenTags: [], json: 'object', colour: true }
/** Told on `window` after every display change, so each open log page shows it (sls/SlsView.tsx). */
export const SLS_DISPLAY_EVENT = 'penguin:sls-display'

export const slsDisplay = (): SlsDisplay => ({ ...DEFAULT_SLS_DISPLAY, ...slsLocal().display })

/**
 * The one writer of the log viewer's display settings, for its own controls and for the AI (settings_sls_display_set,
 * through settings/aiSettingsApply.ts): `patch` checked, laid over what is kept, saved, and every open log page told.
 * Throws, with a sentence the AI gets back, on a field or value the page does not know; nothing is saved then. The AI's
 * count and length limits are its tool's schema (src-tauri settings.rs), so the page's own toggles never hit them; the
 * AI's call also carries `hiddenTagsWas`, the list the owner was shown, and is refused if the page changed it since.
 */
export function writeSlsDisplay(patch: Record<string, unknown>): SlsDisplay {
  const unknown = Object.keys(patch).filter((key) => !['wrap', 'timeFormat', 'json', 'colour', 'hiddenTags', 'hiddenTagsWas'].includes(key))
  if (unknown.length > 0) throw new Error(`${unknown.join(', ')}: not a display setting (wrap, timeFormat, json, colour, hiddenTags)`)
  const { wrap, timeFormat, json, colour, hiddenTags, hiddenTagsWas } = patch
  if (wrap !== undefined && typeof wrap !== 'boolean') throw new Error('wrap is true or false')
  if (colour !== undefined && typeof colour !== 'boolean') throw new Error('colour is true (彩色) or false (黑白)')
  if (timeFormat !== undefined && timeFormat !== 'short' && timeFormat !== 'full' && timeFormat !== 'iso') throw new Error('timeFormat is short, full or iso')
  if (json !== undefined && json !== 'object' && json !== 'raw') throw new Error('json is object or raw')
  if (hiddenTags !== undefined && !(Array.isArray(hiddenTags) && hiddenTags.every((tag) => typeof tag === 'string' && tag.length > 0))) {
    throw new Error('hiddenTags is a list of tag names (source, topic or a tag key), none empty')
  }
  if (Array.isArray(hiddenTagsWas)) {
    const now = new Set(slsDisplay().hiddenTags)
    if (now.size !== new Set(hiddenTagsWas).size || !hiddenTagsWas.every((tag) => now.has(tag as string))) {
      throw new Error('hiddenTags changed on the page while the owner was asked; nothing was changed. Read it with settings_sls_display_get and try again')
    }
  }
  const given = Object.fromEntries(Object.entries({ wrap, timeFormat, json, colour }).filter(([, value]) => value !== undefined))
  const display: SlsDisplay = { ...slsDisplay(), ...given, ...(hiddenTags ? { hiddenTags: [...new Set(hiddenTags as string[])] } : {}) }
  writeSlsLocal((current) => ({ ...current, display }))
  window.dispatchEvent(new Event(SLS_DISPLAY_EVENT))
  return display
}

export interface GrafanaLocal {
  dashboard?: string
  /** Dashboard uid -> variable name -> the values chosen. */
  vars?: Record<string, Record<string, string[]>>
  favourites?: string[]
  recent?: string[]
  range?: string
}

export function readLocal(): OpsLocal {
  try {
    const raw = getPersistedValue(OPS_LOCAL_KEY)
    const value: unknown = raw ? JSON.parse(raw) : {}
    return typeof value === 'object' && value !== null ? (value as OpsLocal) : {}
  } catch {
    return {}
  }
}

export function writeLocal(change: (current: OpsLocal) => OpsLocal): OpsLocal {
  const next = change(readLocal())
  setPersistedValue(OPS_LOCAL_KEY, JSON.stringify(next))
  return next
}

export const grafanaLocal = (address: string): GrafanaLocal => readLocal().grafana?.[address] ?? {}

export const writeGrafanaLocal = (address: string, change: (current: GrafanaLocal) => GrafanaLocal): GrafanaLocal =>
  writeLocal((local) => ({ ...local, grafana: { ...(local.grafana ?? {}), [address]: change(local.grafana?.[address] ?? {}) } })).grafana![address]!

export const toggleFavourite = (job: string): OpsLocal =>
  writeLocal((local) => {
    const list = local.favourites ?? []
    return { ...local, favourites: list.includes(job) ? list.filter((one) => one !== job) : [...list, job] }
  })

export const touchRecent = (job: string): OpsLocal =>
  writeLocal((local) => ({ ...local, recent: [job, ...(local.recent ?? []).filter((one) => one !== job)].slice(0, 8) }))

export const rememberParams = (job: string, params: Record<string, string>, passwordNames: readonly string[]): OpsLocal =>
  writeLocal((local) => ({
    ...local,
    params: { ...(local.params ?? {}), [job]: Object.fromEntries(Object.entries(params).filter(([name]) => !passwordNames.includes(name))) },
  }))

/** `run` over every item, at most `limit` at a time (a mount with 300 service folders is not 300 calls at once). */
export async function eachLimited<T>(items: readonly T[], limit: number, run: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) await run(items[next++]!)
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

/** A console as lines, its newest `KEEP_CONSOLE_LINES` kept; `dropped` says how many of the oldest went. */
export interface ConsoleLog { lines: readonly string[]; dropped: number }

export const KEEP_CONSOLE_LINES = 50_000

/** The log with a new piece appended (its first part continues the last line), the oldest lines over `keep` dropped. */
export function appendConsole(log: ConsoleLog, text: string, keep = KEEP_CONSOLE_LINES): ConsoleLog {
  const parts = text.split('\n')
  const last = log.lines.length - 1
  const lines = [...log.lines.slice(0, last), (log.lines[last] ?? '') + parts[0], ...parts.slice(1)]
  const over = lines.length - keep
  return over > 0 ? { lines: lines.slice(over), dropped: log.dropped + over } : { lines, dropped: log.dropped }
}
