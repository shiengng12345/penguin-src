// The log viewer's colours (sls-colour B, approved by the owner 2026-11-29: docs/upgrade/final/mockups/sls-colour-2026-11-29).
// Levels, HTTP statuses and value kinds inside a log's text, the red bar of an error row, a chip's kind. Colours come
// only from the --pg-ly-log-* tokens (components/page/layered.css). 显示设置 › 黑白 turns all of it off (SlsView).
// Kinds are guessed from the text's look (an IP, a path): a wrong guess is only a colour; the text is never changed.
import { createContext, type ReactNode } from 'react'

/** 显示设置 › 彩色 (true) or 黑白: given by SlsView to everything that draws a log. */
export const SlsColour = createContext(true)

type Kind = 'bad' | 'warn' | 'info' | 'debug' | 'ok' | 'num' | 'ip' | 'time' | 'str' | 'path' | 'id'
const INK: Record<Kind, string> = {
  bad: 'font-semibold text-[var(--pg-ly-log-bad)]', warn: 'font-semibold text-[var(--pg-ly-log-warn)]', info: 'font-semibold text-[var(--pg-ly-log-info)]', debug: 'font-semibold text-muted-foreground',
  ok: 'font-semibold text-[var(--pg-ly-log-ok)]', num: 'text-[var(--pg-ly-log-num)]', ip: 'text-[var(--pg-ly-log-ip)]',
  // A timestamp inside the text repeats the time column: dimmed, not another colour.
  time: 'text-muted-foreground', str: 'text-[var(--pg-ly-log-str)]', path: 'text-[var(--pg-ly-log-path)]', id: 'text-[var(--pg-ly-log-trace)]',
}
// `\w*Exception`: a Java exception's name (java.io.IOException) is red too.
const LEVEL = String.raw`\b(?:FATAL|PANIC|CRITICAL|ERROR|\w*Exception|WARN(?:ING)?|INFO|DEBUG|TRACE)\b`
/** A level after a level key, either case, with its quotes (`level: 'warn'`, `"level":"ERROR"`): before a string. The
 *  spaces are bounded: an unbounded run made a 256 KB value of blanks take seconds (review 2026-11-29). */
const KEYED = String.raw`(?<=\blevel["']?[ \t]{0,3}[:=][ \t]{0,3})["']?(?:fatal|panic|critical|error|warn(?:ing)?|info|debug|trace|FATAL|PANIC|CRITICAL|ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE)\b["']?`
const STATUS = String.raw`(?<=" )[1-5]\d\d(?= )|(?<=\bstatus["']?\s?[=:]\s?)[1-5]\d\d\b`
// The order is the priority where two start at the same place (a timestamp before its numbers, a URL before its path).
const PARTS = [
  ['keyed', KEYED], ['lvl', LEVEL], ['st', STATUS],
  ['time', String.raw`\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\[\d{2}\/\w{3}\/\d{4}:\d{2}:\d{2}:\d{2} [+-]\d{4}\]`],
  ['url', String.raw`https?:\/\/[^\s"'<>]+`],
  ['id', String.raw`\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b[0-9a-f]{16,}\b`],
  ['ip', String.raw`\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b`],
  // A ' after a letter is an apostrophe (user's), not the start of a string.
  ['str', String.raw`"(?:[^"\\\n]|\\.)*"|(?<!\w)'(?:[^'\\\n]|\\.)*'`],
  ['path', String.raw`(?<![\w/.])\/[\w.\-/]+`],
  ['dur', String.raw`\b\d+(?:\.\d+)?(?:ms|µs|us|ns|s)\b`],
  ['num', String.raw`(?<![\w.-])\d+(?:\.\d+)?\b`],
] as const
const ALL = new RegExp(PARTS.map(([name, re]) => `(?<${name}>${re})`).join('|'), 'g')

function levelKind(word: string): Kind {
  const w = word.replace(/["']/g, '').toUpperCase()
  return /^(FATAL|PANIC|CRITICAL|ERROR)$|EXCEPTION$/.test(w) ? 'bad' : w.startsWith('WARN') ? 'warn' : /^(DEBUG|TRACE)$/.test(w) ? 'debug' : 'info'
}
const statusKind = (code: string): Kind => (code[0] === '5' ? 'bad' : code[0] === '4' ? 'warn' : code[0] === '3' ? 'info' : 'ok')

/** Each text painted once: a page drawn again (a scroll, ⌘F, a fold) reuses its pieces. */
const painted = new Map<string, ReactNode>()
/** shortcut: the memo is dropped whole when it reaches this many texts; an LRU if big pages ever repaint. */
const MOST_PAINTED = 4000
/** shortcut: only a value's first 16 KB is coloured (one 256 KB line would be ~20k pieces); the rest stays plain text. */
const MOST_COLOURED = 16 * 1024

/** `text` with its parts coloured: level words, HTTP statuses and value kinds. The words stay exactly as they were. */
export function paint(text: string): ReactNode {
  const kept = painted.get(text)
  if (kept !== undefined) return kept
  const out: ReactNode[] = []
  let at = 0
  for (const m of (text.length > MOST_COLOURED ? text.slice(0, MOST_COLOURED) : text).matchAll(ALL)) {
    const groups = m.groups!
    const name = Object.keys(groups).find((key) => groups[key] !== undefined)!
    const word = m[0]
    if (word.length === 0) continue
    if (m.index > at) out.push(text.slice(at, m.index))
    if (name === 'dur') {
      // A duration: its number coloured, its unit dimmer.
      const unit = /[a-zµ]+$/.exec(word)![0]
      out.push(<span key={m.index} className={INK.num}>{word.slice(0, -unit.length)}<span className="text-muted-foreground">{unit}</span></span>)
    } else {
      const kind: Kind = name === 'lvl' || name === 'keyed' ? levelKind(word) : name === 'st' ? statusKind(word) : name === 'url' ? 'path' : (name as Kind)
      out.push(<span key={m.index} className={INK[kind]}>{word}</span>)
    }
    at = m.index + word.length
  }
  if (at < text.length && out.length > 0) out.push(text.slice(at))
  const result: ReactNode = out.length === 0 ? text : out
  if (painted.size >= MOST_PAINTED) painted.clear()
  painted.set(text, result)
  return result
}

const BAD_WORD = /\b(?:FATAL|PANIC|CRITICAL|ERROR)\b/
const BAD_LEVEL = /\blevel["']?[ \t]{0,3}[:=][ \t]{0,3}["']?(?:fatal|panic|critical|error)\b/i
const BAD_STATUS = /" 5\d\d |\bstatus["']?\s?[:=]\s?5\d\d\b/

/** An error log (the row's red bar): an error level word, an error level under a level key, or an HTTP 5xx. A warning
 *  gets no bar (the owner's choice: one colour of bar stays noticeable). */
export function isBadRow(fields: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(fields)) {
    const line = `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`
    if (BAD_WORD.test(line) || BAD_LEVEL.test(line) || BAD_STATUS.test(line)) return true
  }
  return false
}

/** A chip's kind, from its key (IP, host, cluster, pod, namespace, image, an id); null keeps it plain. */
export function chipKind(key: string): keyof typeof CHIP | null {
  const k = key.toLowerCase()
  if (k === '__source__' || k.includes('_ip')) return 'ip'
  if (k.includes('hostname')) return 'host'
  if (k.includes('cluster')) return 'cluster'
  if (k.includes('pod_name') || k.includes('container_name')) return 'pod'
  if (k.includes('namespace')) return 'ns'
  if (k.includes('image')) return 'image'
  if (k.includes('trace') || k.includes('span') || k.includes('pod_uid')) return 'trace'
  return null
}
export const CHIP = {
  ip: 'border-[var(--pg-ly-log-ip-line)] bg-[var(--pg-ly-log-ip-soft)] text-[var(--pg-ly-log-ip)]',
  host: 'border-[var(--pg-ly-log-path-line)] bg-[var(--pg-ly-log-path-soft)] text-[var(--pg-ly-log-path)]',
  cluster: 'border-[var(--pg-ly-log-time-line)] bg-[var(--pg-ly-log-time-soft)] text-[var(--pg-ly-log-time)]',
  pod: 'border-[var(--pg-ly-log-num-line)] bg-[var(--pg-ly-log-num-soft)] text-[var(--pg-ly-log-num)]',
  ns: 'border-[var(--pg-ly-log-ns-line)] bg-[var(--pg-ly-log-ns-soft)] text-[var(--pg-ly-log-ns)]',
  image: 'border-[var(--pg-ly-log-image-line)] bg-[var(--pg-ly-log-image-soft)] text-[var(--pg-ly-log-image)]',
  trace: 'border-[var(--pg-ly-log-trace-line)] bg-[var(--pg-ly-log-trace-soft)] text-[var(--pg-ly-log-trace)]',
} as const
