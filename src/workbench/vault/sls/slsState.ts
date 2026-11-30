// The log viewer's arithmetic, kept apart from the screen so it is tested by itself: time presets and the range each
// one means now, query terms a clicked value adds or excludes, the Alibaba Cloud console link for the same search,
// the pager's page numbers, a page as JSON / CSV, and what a value is (a pod, a namespace) for the links to Argo CD
// and Grafana.
import type { SlsField, SlsLog } from '../opsApi'
import type { SlsTime } from '../opsLocal'

/** The 17 presets of the SLS console, in its order (自定义 is the 18th choice, a fixed range). */
export const PRESETS = ['1m', '5m', '15m', '1h', '4h', '1d', 'today', 'yesterday', 'day-before', '1w', 'this-week', 'last-week', '30d', 'this-month', 'last-month', 'this-quarter', 'this-year'] as const
export type Preset = (typeof PRESETS)[number]

/** The presets counted back from now; 整点对齐 floors their start to the unit (SLS's 整点时间). */
const RELATIVE: Partial<Record<Preset, { seconds: number; unit: number }>> = {
  '1m': { seconds: 60, unit: 60 }, '5m': { seconds: 300, unit: 60 }, '15m': { seconds: 900, unit: 60 },
  '1h': { seconds: 3600, unit: 3600 }, '4h': { seconds: 4 * 3600, unit: 3600 },
  '1d': { seconds: 86_400, unit: 86_400 }, '1w': { seconds: 7 * 86_400, unit: 86_400 }, '30d': { seconds: 30 * 86_400, unit: 86_400 },
}
export const isRelative = (preset: string): boolean => preset in RELATIVE

export const DEFAULT_TIME: SlsTime = { preset: '15m' }

/** Every time the page shows and reads is Malaysia time, on a computer in any zone (owner, 2026-11-28): a moment as MYT's
 *  wall clock, read with the UTC getters (MYT is UTC+8 all year, no daylight saving). */
export const MYT = 8 * 3600
export const wall = (seconds: number): Date => new Date((seconds + MYT) * 1000)
/** The moment a MYT wall date-time is (month and day may run over, as Date.UTC's do). */
const mytAt = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number => Date.UTC(y, mo, d, h, mi, s) / 1000 - MYT
const sec = (ms: number): number => Math.floor(ms / 1000)

/** The unix-second range a choice means at `now` (ms); days, weeks and months are MYT's. Any length, as the SLS console. */
export function resolveTime(time: SlsTime, now: number = Date.now()): { from: number; to: number } {
  let from: number
  let to: number
  if ('from' in time) { from = time.from; to = time.to } else {
    to = sec(now)
    const today = wall(now / 1000)
    const [y, mo, d] = [today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()]
    const day = (offset: number): number => mytAt(y, mo, d + offset)
    const relative = RELATIVE[time.preset as Preset]
    // Monday starts a week.
    const weekStart = -((today.getUTCDay() + 6) % 7)
    if (relative) {
      from = to - relative.seconds
      if (time.align) {
        // A day is floored at MYT's midnight, not at UTC's.
        const at = wall(from)
        from = relative.unit === 86_400 ? mytAt(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()) : Math.floor(from / relative.unit) * relative.unit
      }
    } else {
      switch (time.preset as Preset) {
        case 'today': from = day(0); break
        case 'yesterday': from = day(-1); to = day(0); break
        case 'day-before': from = day(-2); to = day(-1); break
        case 'this-week': from = day(weekStart); break
        case 'last-week': from = day(weekStart - 7); to = day(weekStart); break
        case 'this-month': from = mytAt(y, mo, 1); break
        case 'last-month': from = mytAt(y, mo - 1, 1); to = mytAt(y, mo, 1); break
        case 'this-quarter': from = mytAt(y, mo - (mo % 3), 1); break
        case 'this-year': from = mytAt(y, 0, 1); break
        default: from = to - 900
      }
    }
  }
  if (to <= from) to = from + 1
  return { from, to }
}

/** A range typed as the console shows it, `2026-11-26 10:28:05 ~ 2026-11-26 10:43:05` (MYT; seconds may be left out,
 *  `至` / `to` may stand for `~`); null when it is not one, or ends before it starts. */
export function parseRange(text: string): { from: number; to: number } | null {
  const ends = text.split(/\s*(?:~|至|\bto\b)\s*/)
  if (ends.length !== 2) return null
  const from = parseStamp(ends[0]!)
  const to = parseStamp(ends[1]!)
  return from !== null && to !== null && to > from ? { from, to } : null
}

/** One end typed as `2026-11-26 10:28:05` (MYT, seconds optional); null when it is not a real moment. */
export function parseStamp(one: string): number | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(one.trim())
  if (!m) return null
  const [y, mo, d, h, mi, s] = m.slice(1).map((part) => Number(part ?? 0)) as [number, number, number, number, number, number]
  const at = mytAt(y, mo - 1, d, h, mi, s)
  const date = wall(at)
  // 2026-02-31 is not a day.
  if (date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) return null
  return at
}

export const sameTime = (a: SlsTime, b: SlsTime): boolean => JSON.stringify(a) === JSON.stringify(b)

/** The recent-times list with `time` first, at most 6. */
export const rememberTime = (list: readonly SlsTime[] | undefined, time: SlsTime): SlsTime[] => [time, ...(list ?? []).filter((one) => !sameTime(one, time))].slice(0, 6)

// --- queries --------------------------------------------------------------------------------------------------

/** The first `|` outside quotes splits the search from the analytic part (as Rust splits it). */
export function splitQuery(query: string): { search: string; analytic: string | null } {
  let quote: string | null = null
  for (let i = 0; i < query.length; i++) {
    const c = query[i]!
    if (quote) { if (c === quote) quote = null } else if (c === '"' || c === "'") quote = c
    else if (c === '|') return { search: query.slice(0, i).trim(), analytic: query.slice(i + 1).trim() }
  }
  return { search: query.trim(), analytic: null }
}

/** A text as an SLS phrase: in quotes, its backslashes and quotes escaped. */
const quoted = (text: string): string => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

/** `key: "value"`, quoted as SLS reads it; a key with characters SLS would split on is quoted too. */
export function term(key: string, value: string): string {
  const name = /^[\w.:@-]+$/u.test(key) ? key : `"${key.replace(/"/g, '\\"')}"`
  return `${name}: ${quoted(value)}`
}

// A phrase: a quote at the start or after a space, to a quote at the end or before a space (or to the end, while it is
// typed); or the word AND. A quote inside a word is a character (`id="42"` is found as typed).
const FIND_TOKEN = /(?<=^|\s)"(.*?)(?:"(?=\s|$)|$)|(?<=^|\s)and(?=\s|$)/giu

/** What the ⌘F box looks for: "quoted" text is one phrase and AND (any case) separates terms; text with neither is
 *  looked for as typed, as before. OR and NOT are words like any other. */
export function findTerms(text: string): string[] {
  const terms: string[] = []
  let from = 0
  const bare = (to: number): void => { const one = text.slice(from, to).trim(); if (one !== '') terms.push(one) }
  for (const token of text.matchAll(FIND_TOKEN)) {
    bare(token.index)
    if (token[1]) terms.push(token[1])
    from = token.index + token[0].length
  }
  if (from === 0) return text === '' ? [] : [text]
  bare(text.length)
  // Nothing but the word AND or empty quotes: looked for as typed.
  return terms.length > 0 ? terms : [text]
}

/** The find's terms as an SLS search (搜全部日志): a plain word as it is, anything else quoted, joined with and. */
export const findQuery = (terms: readonly string[]): string =>
  terms.map((one) => (/^\w+$/.test(one) && !/^(?:and|or|not)$/i.test(one) ? one : quoted(one))).join(' and ')

/** The query with `key: "value"` added (or, `exclude`, ruled out), before an analytic part if there is one. */
export function addTerm(query: string, key: string, value: string, exclude = false): string {
  const { search, analytic } = splitQuery(query)
  const one = term(key, value)
  const base = search === '' || search === '*' ? '' : search
  // i18n-ignore: query syntax
  const next = base === '' ? (exclude ? `* and not ${one}` : one) : `${base} and ${exclude ? 'not ' : ''}${one}`
  return analytic === null ? next : `${next} | ${analytic}`
}

/** The name a log value goes by in a query: a tag is `__tag__:<name>`, the source and topic their system fields. */
export const queryKey = (kind: 'field' | 'tag' | 'source' | 'topic', key: string): string =>
  kind === 'tag' ? `__tag__:${key}` : kind === 'source' ? '__source__' : kind === 'topic' ? '__topic__' : key

// --- the console link -----------------------------------------------------------------------------------------

/** The same search in the Alibaba Cloud SLS console (international site), for the owner's browser. */
export function consoleUrl(args: { project: string; logstore: string; region: string | null; query: string; from: number; to: number }): string {
  const bytes = new TextEncoder().encode(args.query)
  const base64 = btoa(String.fromCharCode(...bytes))
  const params = new URLSearchParams({ encode: 'base64', queryString: base64, queryTimeType: '99', startTime: String(args.from), endTime: String(args.to) })
  if (args.region) params.set('slsRegion', args.region)
  return `https://sls.console.alibabacloud.com/lognext/project/${encodeURIComponent(args.project)}/logsearch/${encodeURIComponent(args.logstore)}?${params.toString()}` // i18n-ignore: an address
}

// --- the pager --------------------------------------------------------------------------------------------------

/** Page numbers to show around `page` of `pages`: the first, the last, two either side, `null` for a gap. */
export function pagerPages(page: number, pages: number): Array<number | null> {
  const shown = new Set([1, pages, page - 1, page, page + 1].filter((n) => n >= 1 && n <= pages))
  if (page <= 3) for (let n = 2; n <= Math.min(4, pages); n++) shown.add(n)
  if (page >= pages - 2) for (let n = Math.max(1, pages - 3); n < pages; n++) shown.add(n)
  const sorted = [...shown].sort((a, b) => a - b)
  const out: Array<number | null> = []
  sorted.forEach((n, i) => { if (i > 0 && n - sorted[i - 1]! > 1) out.push(null); out.push(n) })
  return out
}

// --- a page as a file ---------------------------------------------------------------------------------------------

const flat = (log: SlsLog): Record<string, string> => {
  const row: Record<string, string> = {}
  if (log.time !== null) row.__time__ = String(log.time)
  if (log.source !== null) row.__source__ = log.source
  if (log.topic) row.__topic__ = log.topic
  for (const [key, value] of Object.entries(log.tags)) row[`__tag__:${key}`] = valueText(value)
  for (const [key, value] of Object.entries(log.fields)) row[key] = valueText(value)
  return row
}

export const valueText = (value: unknown): string => (value === null || value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value))

export const logsJson = (logs: readonly SlsLog[]): string => JSON.stringify(logs.map(flat), null, 2)

export function logsCsv(logs: readonly SlsLog[]): string {
  const rows = logs.map(flat)
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))]
  const cell = (text: string): string => (/[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text)
  return [columns.map(cell).join(','), ...rows.map((row) => columns.map((column) => cell(row[column] ?? '')).join(','))].join('\n')
}

// --- what a value is ---------------------------------------------------------------------------------------------

export type ValueKind = 'pod' | 'namespace' | null

/** A Kubernetes pod or namespace, by the field it is in (`_pod_name_`, `pod`, `k8s.namespace` …). */
export function valueKind(key: string): ValueKind {
  const bare = key.toLowerCase().replace(/^__tag__:/, '').replace(/[_.]+/g, ' ').trim()
  if (/(^| )pod( name)?$/.test(bare)) return 'pod'
  if (/(^| )(namespace|ns)( name)?$/.test(bare)) return 'namespace'
  return null
}

/** A Deployment's pod `name-<replicaset>-<pod>` is its app `name`; a StatefulSet's `name-0` too. */
export function appOfPod(pod: string): string {
  const parts = pod.split('-')
  if (parts.length >= 3 && /^[a-z0-9]{5}$/.test(parts.at(-1)!) && /^[a-z0-9]{6,10}$/.test(parts.at(-2)!)) return parts.slice(0, -2).join('-')
  if (parts.length >= 2 && /^\d+$/.test(parts.at(-1)!)) return parts.slice(0, -1).join('-')
  return pod
}

/** The log's namespace, from whichever of its fields or tags names one. */
export function namespaceOf(log: SlsLog): string | null {
  for (const [key, value] of [...Object.entries(log.fields), ...Object.entries(log.tags)]) if (valueKind(key) === 'namespace' && typeof value === 'string' && value) return value
  return null
}

/** Words that tint a log's text: errors red, warnings amber. */
export const LEVEL_WORDS = /\b(ERROR|FATAL|PANIC|CRITICAL|Exception|WARN(?:ING)?)\b/g

/** The lines a long value shows folded. */
export const FOLDED_LINES = 8

/** An index's fields with their JSON keys, flat (as the 索引字段 list shows them). */
export const flatFields = (fields: readonly SlsField[]): SlsField[] => fields.flatMap((field) => [field, ...flatFields(field.jsonKeys)])

/** A short stand-in for a long text (FNV-1a): for a name only, never for anything that must not collide. */
const stamped = (text: string): string => {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) }
  return (h >>> 0).toString(36)
}

/**
 * A name for each log of a page that stays the same when the page is read again: where SLS keeps it (its pack and its
 * place in it), else its time, source and what it says; a repeat is numbered. The same names in the same order are the
 * same page: a refresh that brings nothing new moves nothing, and a log that is new is told apart from the rest.
 */
export function logKeys(logs: readonly SlsLog[]): string[] {
  const seen = new Map<string, number>()
  return logs.map((log) => {
    const name = log.packId && log.packMeta ? `${log.packId}|${log.packMeta}` : `${log.time}|${log.source}|${stamped(JSON.stringify([log.tags, log.fields]))}`
    const n = seen.get(name) ?? 0
    seen.set(name, n + 1)
    return n === 0 ? name : `${name}#${n}`
  })
}
