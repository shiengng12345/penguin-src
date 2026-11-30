// A pod's log line read for people: a JSON line becomes its time, level and message, the other fields kept short.
/** `time`: the clock shown; `stamp`: the time as the line wrote it. `source`: what came before the JSON on the line (a
 * process manager's `2|cms-app`), when anything did. */
export interface ReadLine { time: string; stamp: string; level: string; message: string; rest: string; source: string }

const TIME = ['time', 'ts', 'timestamp', '@timestamp', 'datetime']
const LEVEL = ['level', 'severity', 'lvl', 'severityText', 'log.level']
const MESSAGE = ['msg', 'message', 'body', 'event']
// pino's (and bunyan's) numeric levels, by their names.
const PINO = new Map(Object.entries({ 10: 'TRACE', 20: 'DEBUG', 30: 'INFO', 40: 'WARN', 50: 'ERROR', 60: 'FATAL' }))

const flat = (value: unknown, prefix = '', out: Record<string, unknown> = {}): Record<string, unknown> => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) flat(v, prefix ? `${prefix}.${k}` : k, out)
  } else out[prefix] = value
  return out
}

const pick = (fields: Record<string, unknown>, names: string[]): [string, string] | null => {
  for (const name of names) {
    const key = Object.keys(fields).find((k) => k === name || k.endsWith(`.${name}`))
    if (key !== undefined && fields[key] !== null && fields[key] !== undefined && typeof fields[key] !== 'object') return [key, String(fields[key])]
  }
  return null
}

// shortcut: made once, so a change of this computer's time zone shows after Penguin restarts; make it per read if that matters.
let CLOCK: Intl.DateTimeFormat | null = null

/** The clock part of a time, in this computer's time zone when the time names its zone (`…T09:30:01Z`) or is an epoch
 * number (10, 13, 16 or 19 digits: seconds, milliseconds, microseconds, nanoseconds); anything else as it is. */
export function clockOf(time: string): string {
  const epoch = /^(\d{10}(?:\d{3}){0,3})(?:\.(\d+))?$/.exec(time)
  // Milliseconds cut from the digits, not divided: 19 digits are more than a number holds, and rounding could tip a time into the next second.
  const at = epoch ? new Date(Number(`${epoch[1]}${epoch[2] ?? ''}000`.slice(0, 13))) : /\dT\d.*(Z|[+-]\d{2}:?\d{2})$/.test(time) ? new Date(time) : null
  if (at && !Number.isNaN(at.getTime())) return (CLOCK ??= new Intl.DateTimeFormat('en-GB', { hour: 'numeric', minute: 'numeric', second: 'numeric', hour12: false })).format(at)
  const m = /T?(\d{2}:\d{2}:\d{2})/.exec(time)
  return m ? m[1]! : time
}

/** Null when the line holds no JSON object. A prefix before the object (pm2's `2|cms-app |`) is kept as the source. */
export function readLine(content: string): ReadLine | null {
  const text = content.trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let parsed: unknown
  try { parsed = JSON.parse(text.slice(start, end + 1)) } catch { return null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const fields = flat(parsed)
  const time = pick(fields, TIME)
  const level = pick(fields, LEVEL)
  const message = pick(fields, MESSAGE)
  // A process manager's stream name stands in for a level when there is none: stderr reads as a warning.
  const stream = fields.type === 'err' || fields.type === 'stderr' ? 'STDERR' : ''
  const used = new Set([time?.[0], level?.[0], message?.[0], ...(fields.type === 'out' || stream ? ['type'] : [])])
  // Resource attributes repeat on every line: they are left out of the short rest.
  const rest = Object.entries(fields)
    .filter(([k, v]) => !used.has(k) && !k.startsWith('resource.') && v !== '' && v !== null && v !== undefined)
    .map(([k, v]) => `${k.split('.').pop()}=${typeof v === 'string' && /\s/.test(v) ? JSON.stringify(v) : String(v)}`)
    .join(' ')
  const source = text.slice(0, start).replace(/[\s|]+$/, '').replace(/^\d{1,2}:\d{2}:\d{2}(\.\d+)?\s*/, '').trim()
  return { time: time ? clockOf(time[1]) : '', stamp: time?.[1] ?? '', level: (level ? PINO.get(level[1]) ?? level[1] : stream).toUpperCase(), message: (message?.[1] ?? '').replace(/\s+$/, ''), rest, source }
}

export const levelTone = (level: string): 'bad' | 'warn' | 'info' | 'quiet' =>
  /^(ERR|ERROR|FATAL|CRIT|PANIC)/.test(level) ? 'bad' : /^(WARN|STDERR)/.test(level) ? 'warn' : /^(INFO|NOTICE)/.test(level) ? 'info' : 'quiet'
