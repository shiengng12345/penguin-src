// Two log shapes that are not JSON, read for the 对象 view (slsJson.jsonIn): an object Node's util.inspect wrote after a
// label (`… response: {\n  action: 'x',\n}`), and a first line followed by `key: value` lines (a value may be a JSON
// block over several lines). A text that is not wholly one of them is refused (null) and stays text, as it was.
// The AI side reads the same shapes (src-tauri/src/ops/sls/loose.rs, fixtures/looseLogs.json).
import { ExactNumber } from '../../lib/exactJson'

/** What util.inspect writes in place of a value it does not show (`[Object]`, `... 3 more items`), kept as written. */
export class Shown {
  constructor(readonly text: string) {}
  toString(): string { return this.text }
}

/** Texts larger than this, and objects nested deeper, are not read loosely: they stay text. */
const MOST = 256 * 1024
const DEEPEST = 64
/** shortcut: the object is looked for from the first 8 brackets only, as for JSON. */
const STARTS = 8
/** Most pieces of one split string joined. */
const PIECES = 1000

const IDENT = /[A-Za-z_$][\w$]*/y
const NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?n?/y
const SHOWN = /\[(?:Object|Array|Function|class|Circular|Getter|Setter|Symbol)\b[^\]\n]*\]|\.\.\. \d+ more items?/y
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0' }
const WORDS: Record<string, unknown> = { true: true, false: false, null: null, undefined: undefined }
/** A key that is a list index: an object would put it first, out of the order it was written in. */
const INDEX = /^(?:0|[1-9]\d*)$/
const REFUSED = Symbol('refused')

/** The value written at `start` and where it ends; null when none is there. */
function readAt(text: string, start: number): { value: unknown; end: number } | null {
  let at = start
  const refuse = (): never => { throw REFUSED }
  const sticky = (pattern: RegExp): string | null => { pattern.lastIndex = at; const found = pattern.exec(text); if (found) at += found[0].length; return found?.[0] ?? null }
  const space = (): void => { while (/\s/.test(text[at] ?? '')) at += 1 }
  const piece = (): string => {
    const quote = text[at++]
    let out = ''
    for (;;) {
      const one = text[at++]
      if (one === undefined || one === '\n') refuse()
      if (one === quote) break
      if (one !== '\\') { out += one; continue }
      const next = text[at++] ?? refuse()
      const hex = next === 'x' ? /^[\da-fA-F]{2}/.exec(text.slice(at, at + 2)) : next === 'u' ? /^(?:[\da-fA-F]{4}|\{[\da-fA-F]{1,6}\})/.exec(text.slice(at, at + 8)) : null
      const code = hex ? parseInt(hex[0].replace(/[{}]/g, ''), 16) : -1
      if (code > 0x10ffff) refuse()
      if (hex) { out += String.fromCodePoint(code); at += hex[0].length } else if (Object.hasOwn(ESCAPES, next)) out += ESCAPES[next]
      // An escape util.inspect never writes: refused, so the text keeps its backslash.
      else if (`\\'"\``.includes(next)) out += next
      else refuse()
    }
    return out
  }
  /** A string; inside an object one util.inspect split (`'a' +\n  'b'`) is joined, a bounded number of pieces. */
  const quoted = (join: boolean): string => {
    let out = piece()
    for (let pieces = 1; join && pieces < PIECES; pieces += 1) {
      const after = at
      space()
      if (text[at] !== '+') { at = after; break }
      at += 1
      space()
      if (!/['"`]/.test(text[at] ?? '')) { at = after; break }
      out += piece()
    }
    return out
  }
  const value = (depth: number): unknown => {
    if (depth > DEEPEST) refuse()
    const shown = sticky(SHOWN)
    if (shown !== null) return new Shown(shown)
    const one = text[at]
    if (one === "'" || one === '"' || one === '`') return quoted(depth > 0)
    if (one === '{' || one === '[') return box(one === '[', depth)
    const number = sticky(NUMBER)
    if (number !== null) return number.endsWith('n') || String(Number(number)) !== number ? new ExactNumber(number) : Number(number)
    const word = sticky(IDENT)
    if (word !== null && Object.hasOwn(WORDS, word)) return WORDS[word]
    if (word === 'NaN' || word === 'Infinity') return new ExactNumber(word)
    return refuse()
  }
  const box = (list: boolean, depth: number): unknown => {
    at += 1
    const items: unknown[] = []
    const keys = new Map<string, unknown>()
    for (space(); text[at] !== (list ? ']' : '}'); space()) {
      if (list) items.push(value(depth + 1))
      else {
        const key = /['"]/.test(text[at] ?? '') ? piece() : sticky(IDENT) ?? refuse()
        if (keys.has(key) || INDEX.test(key)) refuse()
        space()
        if (text[at++] !== ':') refuse()
        space()
        keys.set(key, value(depth + 1))
      }
      space()
      if (text[at] === ',') at += 1
      else if (text[at] !== (list ? ']' : '}')) refuse()
    }
    at += 1
    // fromEntries, not assignment: a `__proto__` key is a key like any other.
    return list ? items : Object.fromEntries(keys)
  }
  try {
    return { value: value(0), end: at }
  } catch (error) {
    if (error === REFUSED) return null
    throw error
  }
}

const isBoxed = (value: unknown): boolean => value !== null && typeof value === 'object' && !(value instanceof Shown) && !(value instanceof ExactNumber)

/** The object or list util.inspect wrote at the end of `text`, with the text before it; null when there is none. */
export function inspectIn(text: string): { label: string; value: unknown } | null {
  const end = text.trimEnd()
  if (text.length > MOST || !/[\]}]$/.test(end)) return null
  let tries = 0
  for (const start of text.matchAll(/[[{]/g)) {
    if (tries++ === STARTS) break
    const read = readAt(end, start.index)
    if (read !== null && read.end === end.length && isBoxed(read.value)) return { label: text.slice(0, start.index), value: read.value }
  }
  return null
}

const END = /\s*$/y
const FIELD = /([A-Za-z_$][\w$.-]*):(?: |(?=\r?\n|$))/y

/** A first line, then two or more `key: value` lines, each value the rest of its line or a block over several lines;
 *  null unless every line after the first is one of them. */
export function fieldsIn(text: string): { label: string; value: Record<string, unknown> } | null {
  const first = text.indexOf('\n')
  if (text.length > MOST || first < 0) return null
  const label = text.slice(0, first).trim()
  if (label === '') return null
  const fields = new Map<string, unknown>()
  let at = first + 1
  for (;;) {
    END.lastIndex = at
    if (at >= text.length || END.test(text)) break
    FIELD.lastIndex = at
    const field = FIELD.exec(text)
    if (field === null || fields.has(field[1]!) || INDEX.test(field[1]!)) return null
    at += field[0].length
    let stop = text.indexOf('\n', at)
    if (stop < 0) stop = text.length
    const rest = text.slice(at, stop).replace(/\r$/, '')
    let read = readAt(text, at)
    if (/^[[{]/.test(rest)) {
      // A block: it ends a line, maybe a later one.
      if (read === null) return null
      stop = text.indexOf('\n', read.end)
      if (stop < 0) stop = text.length
      if (text.slice(read.end, stop).trim() !== '') return null
    } else if (read === null || read.end !== at + rest.trimEnd().length || rest.trimEnd() === '') read = { value: rest, end: stop }
    fields.set(field[1]!, read.value)
    at = stop + 1
  }
  return fields.size >= 2 ? { label, value: Object.fromEntries(fields) } : null
}
