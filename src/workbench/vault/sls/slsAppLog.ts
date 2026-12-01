// Application logs inside an SLS log, kept apart from the screen so they are tested by themselves (owner 2026-12-01,
// docs/upgrade/sls-nested-logs-plan-2026-12-01.md). pm2 in JSON mode puts several pino lines into one SLS log, as one
// string of JSON lines (`batchIn`); once the services log one line a log, each SLS log holds one. Either way each
// application log reads the same (`appLogOf`): its time in MYT to the millisecond, its level by name, its text, its trace.
import { ExactNumber, parseExact } from '../../lib/exactJson'
// A cycle (slsJson reads batches with this file), used only inside functions: each module is whole by then.
import { Unpacked } from './slsJson'

/** shortcut: a string longer than this is not split (the list stays fast), it shows as the text it is. */
export const BATCH_MAX_BYTES = 256 * 1024

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof ExactNumber)

/** The objects a string of JSON lines holds, in order: two or more lines that are not blank, every one of them a whole
 *  JSON object with something in it; null for anything else (one bad line and the whole string stays text). */
export function batchIn(text: string): Array<Record<string, unknown>> | null {
  if (text.length > BATCH_MAX_BYTES || !text.includes('\n')) return null
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
  if (lines.length < 2) return null
  const logs: Array<Record<string, unknown>> = []
  for (const line of lines) {
    if (!line.startsWith('{') || !line.endsWith('}')) return null
    let value: unknown
    try { value = parseExact(line) } catch { return null }
    if (!isObject(value) || Object.keys(value).length === 0) return null
    logs.push(value)
  }
  return logs
}

export type LevelTone = 'quiet' | 'info' | 'warn' | 'bad' | 'plain'
export interface AppLog {
  /** Epoch milliseconds, when the log says when it was written. */
  at: number | null
  /** `HH:mm:ss.SSS` in MYT; '' without a time. */
  clock: string
  /** The level as written (30, "error", "INFO"); null without one. */
  level: string | null
  /** Its name to show (INFO, WARN…), or the level as written when it has none (pino's 35). */
  levelName: string | null
  tone: LevelTone
  /** What it says: msg, else message, else context; '' without any. */
  text: string
  trace: string | null
}

// pino / bunyan numbers. 35 is this company's own level between info and warn: shown as written, not guessed.
const NUMBERED: Record<number, [string, LevelTone]> = { 10: ['TRACE', 'quiet'], 20: ['DEBUG', 'quiet'], 30: ['INFO', 'info'], 40: ['WARN', 'warn'], 50: ['ERROR', 'bad'], 60: ['FATAL', 'bad'] }
const NAMED: Record<string, LevelTone> = { trace: 'quiet', debug: 'quiet', verbose: 'quiet', silly: 'quiet', info: 'info', notice: 'info', log: 'info', http: 'info',
  warn: 'warn', warning: 'warn', error: 'bad', err: 'bad', fatal: 'bad', critical: 'bad', crit: 'bad', alert: 'bad', emerg: 'bad', emergency: 'bad', panic: 'bad' }

const scalar = (value: unknown): string | number | null =>
  typeof value === 'string' ? value : typeof value === 'number' ? value : value instanceof ExactNumber ? Number(value.text) : null

function levelOf(log: Record<string, unknown>): Pick<AppLog, 'level' | 'levelName' | 'tone'> | null {
  const raw = scalar(log.level ?? log.severityText ?? log.severity ?? log.levelname)
  if (raw === null || raw === '') return null
  const number = typeof raw === 'number' ? raw : /^\d+$/.test(raw) ? Number(raw) : null
  if (number !== null) {
    const known = NUMBERED[number]
    return known ? { level: String(raw), levelName: known[0], tone: known[1] } : { level: String(raw), levelName: String(raw), tone: 'plain' }
  }
  const tone = NAMED[String(raw).toLowerCase()]
  return { level: String(raw), levelName: tone ? String(raw).toUpperCase() : String(raw), tone: tone ?? 'plain' }
}

/** Epoch milliseconds from a number of seconds, milliseconds, micro- or nanoseconds (by its size), or an ISO text. */
export function momentOf(value: unknown): number | null {
  const raw = scalar(value)
  if (raw === null || raw === '') return null
  const number = typeof raw === 'number' ? raw : /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : null
  if (number === null) {
    const parsed = Date.parse(String(raw))
    return Number.isFinite(parsed) ? parsed : null
  }
  // 2001–2286 in each unit: seconds 1e9–1e10, ms 1e12–1e13, µs 1e15–1e16, ns 1e18–1e19.
  if (number >= 1e18) return Math.floor(number / 1e6)
  if (number >= 1e15) return Math.floor(number / 1e3)
  if (number >= 1e12) return Math.floor(number)
  if (number >= 1e9 && number < 1e10) return Math.floor(number * 1000)
  return null
}

const MYT_MS = 8 * 3_600_000
/** `HH:mm:ss.SSS` in MYT, whatever the Mac's time zone. */
export function clockOf(at: number): string {
  const d = new Date(at + MYT_MS)
  const p = (n: number, w = 2): string => String(n).padStart(w, '0')
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.${p(d.getUTCMilliseconds(), 3)}`
}

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
/** A msg as text: a string, or what an unpacked one says (its own message or msg). */
const saidIn = (value: unknown): string | null =>
  text(value) ?? (value instanceof Unpacked && isObject(value.value) ? text(value.value.message) ?? text(value.value.msg) : null)

/** How an object reads as one application log; null when it is not one (it needs a level, and a time or some text). */
export function appLogOf(value: unknown): AppLog | null {
  if (!isObject(value)) return null
  const level = levelOf(value)
  if (level === null) return null
  const at = momentOf(value.time ?? value.timestamp ?? value['@timestamp'] ?? value.ts)
  const said = saidIn(value.msg) ?? saidIn(value.message) ?? text(value.context) ?? text(value.body) ?? ''
  if (at === null && said === '') return null
  const trace = text(value.trace_id) ?? text(value.traceId) ?? text(value.trace)
  return { at, clock: at === null ? '' : clockOf(at), ...level, text: said, trace }
}
