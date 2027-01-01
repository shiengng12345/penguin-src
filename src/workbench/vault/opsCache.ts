// What each Ops page showed last (Vault's mounts and key names, Argo CD's apps, Jenkins's jobs, Grafana's dashboards
// and alerts, SLS's projects and logstores), so a page opens on it at once and reads the fresh answer behind it.
// Never a secret's value, never logs or chart data: those are read each time (a chart's last answer is held in memory
// only, by sharedRead below). Kept in Penguin's app storage (not in a settings export); losing it costs one wait.
//
// One stored value per entry (`penguin.ops.cache.v1/<key>`) plus a small index: a refresh writes only what changed,
// never one large blob, so saving never holds up the page.
import { deletePersistedValue, getPersistedValue, setPersistedValue } from '@/lib/app-persistence'

export const OPS_CACHE_KEY = 'penguin.ops.cache.v1'
const MAX_ENTRIES = 60
const MAX_CHARS = 3_000_000
const WRITE_AFTER_MS = 1_000

export interface Cached<T> { value: T; at: number }
/** The index: each entry's key, when it was kept and its size. */
type Index = Record<string, { at: number; size: number }>

const memory = new Map<string, Cached<unknown>>()
let index: Index | null = null
const dirty = new Set<string>()
let timer: ReturnType<typeof setTimeout> | null = null

const entryKey = (key: string): string => `${OPS_CACHE_KEY}/${key}`

function readIndex(): Index {
  if (index) return index
  try {
    const parsed: unknown = JSON.parse(getPersistedValue(OPS_CACHE_KEY) ?? '{}')
    index = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Index) : {}
  } catch {
    index = {}
  }
  return index
}

/** What `key` showed last, with when. */
export function cached<T>(key: string): Cached<T> | undefined {
  const held = memory.get(key)
  if (held) return held as Cached<T>
  if (!readIndex()[key]) return undefined
  try {
    const found = JSON.parse(getPersistedValue(entryKey(key)) ?? 'null') as Cached<T> | null
    if (found && typeof found === 'object' && 'at' in found) { memory.set(key, found); return found }
  } catch { /* unreadable: as if never kept */ }
  return undefined
}

/** Keeps `value` as what `key` shows now; written to storage a moment later (one write per changed entry). */
export function keep(key: string, value: unknown): void {
  memory.set(key, { value, at: Date.now() })
  dirty.add(key)
  if (timer) clearTimeout(timer)
  timer = setTimeout(flush, WRITE_AFTER_MS)
}

function flush(): void {
  timer = null
  const all = readIndex()
  for (const key of dirty) {
    const entry = memory.get(key)
    if (!entry) continue
    const text = JSON.stringify(entry)
    all[key] = { at: entry.at, size: text.length }
    setPersistedValue(entryKey(key), text)
  }
  dirty.clear()
  // The newest first, cut to the limits; what falls out is deleted.
  let total = 0
  const ranked = Object.entries(all).sort(([, a], [, b]) => b.at - a.at)
  ranked.forEach(([key, meta], i) => {
    total += meta.size
    if (i >= MAX_ENTRIES || (i > 0 && total > MAX_CHARS)) { delete all[key]; memory.delete(key); deletePersistedValue(entryKey(key)) }
  })
  setPersistedValue(OPS_CACHE_KEY, JSON.stringify(all))
}

/** Reads in memory only (never stored, so Grafana's chart answers too: forgotten when Penguin closes): one out or just
 *  answered is shared; `last` is the newest good answer, kept `keep` ms, `size` its share of SHARED_MAX. */
type Read = { at: number; keep: number; read: Promise<unknown>; last?: unknown; lastAt?: number; size: number }
const reads = new Map<string, Read>()
/** All kept answers together stay under this (bytes, as the callers count them): the least recently used go first. */
export const SHARED_MAX = 32 * 1024 * 1024

/** Marks `key` as just used: the map runs from the least recently used to the most. */
function use(key: string, entry: Read): void { reads.delete(key); reads.set(key, entry) }

/**
 * `start()` for `key`, unless one is out or answered under `freshMs` ago (that one is shared); `last` (read at
 * `lastAt`): the newest answer `good` passed, under `keepMs` old, to show at once while the read is out. `size`: what a
 * good answer takes, counted against SHARED_MAX.
 */
export function sharedRead<T>(key: string, freshMs: number, keepMs: number, start: () => Promise<T>, good: (value: T) => boolean, /** A new read even if one is out or fresh (刷新). */ force = false, size: (value: T) => number = () => 0): { last?: T; lastAt?: number; read: Promise<T> } {
  const now = Date.now()
  for (const [k, e] of reads) if (now - Math.max(e.at, e.lastAt ?? 0) > e.keep) reads.delete(k)
  const had = reads.get(key)
  const kept = had?.last !== undefined && now - (had.lastAt ?? 0) < keepMs
  const last = kept ? (had.last as T) : undefined
  const lastAt = kept ? had.lastAt : undefined
  if (had && !force && now - had.at < freshMs) { use(key, had); return { last, lastAt, read: had.read as Promise<T> } }
  const entry: Read = { at: now, keep: keepMs, read: start(), last: had?.last, lastAt: had?.lastAt, size: had?.size ?? 0 }
  // A failed or partial answer is not shared on: the next asker reads again.
  entry.read.then((value) => {
    if (!good(value as T)) { entry.at = 0; return }
    entry.last = value
    entry.lastAt = Date.now()
    entry.size = size(value as T)
    let total = 0
    for (const e of reads.values()) total += e.size
    for (const [k, e] of reads) { if (total <= SHARED_MAX) break; if (e !== entry && e.size > 0) { total -= e.size; reads.delete(k) } }
  }, () => { entry.at = 0 })
  use(key, entry)
  return { last, lastAt, read: entry.read as Promise<T> }
}

/** The newest good answer for `key` under `keepMs` old and when it was read, without reading (it counts as used). */
export function lastRead<T>(key: string, keepMs: number): { value: T; at: number } | undefined {
  const entry = reads.get(key)
  if (entry?.last === undefined || entry.lastAt === undefined || Date.now() - entry.lastAt >= keepMs) return undefined
  use(key, entry)
  return { value: entry.last as T, at: entry.lastAt }
}

/** Forgets every held read whose key starts with `prefix` (`grafana:`): another credential or address saved for that
 *  system must not see what the last one read. */
export function forgetReads(prefix: string): void { for (const key of [...reads.keys()]) if (key.startsWith(prefix)) reads.delete(key) }

/** Tests: what the held answers take together, as counted against SHARED_MAX. */
export const sharedBytes = (): number => [...reads.values()].reduce((n, e) => n + e.size, 0)

/** Tests: start from nothing remembered. */
export function resetOpsCache(): void {
  reads.clear()
  memory.clear()
  dirty.clear()
  index = {}
  if (timer) clearTimeout(timer)
  timer = null
}
