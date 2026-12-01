// Two log shapes that are not JSON, read for the 对象 view (slsJson.jsonIn): an object Node's util.inspect wrote after a
// label (`… response: {\n  action: 'x',\n}`), and a first line followed by `key: value` lines (a value may be a JSON
// block over several lines). A text that is not wholly one of them is refused (null) and stays text, as it was.
// The AI side reads the same shapes (src-tauri/src/ops/sls/loose.rs, fixtures/looseLogs.json).
import { ExactNumber } from '../../lib/exactJson'

export type ShownType = 'object' | 'array' | 'function' | 'class' | 'circular' | 'getter' | 'more' | 'symbol' | 'buffer' | 'date' | 'error'
const SHOWN_TYPES: Array<[RegExp, ShownType]> = [
  [/^\.\.\./, 'more'], [/^<Buffer/, 'buffer'], [/^(?:Symbol\(|\[Symbol\b)/, 'symbol'], [/^\[(?:Async)?(?:Generator)?Function\b/, 'function'],
  [/^\[class\b/, 'class'], [/^\[Circular\b/, 'circular'], [/^\[(?:Getter|Setter)\b/, 'getter'], [/^\[Array\b/, 'array'],
  [/^(?:\d{4}-|Invalid Date$)/, 'date'], [/^\[[\w$]*Error\b/, 'error'],
]
/** What kind of value a placeholder stands for, from its text. */
export const shownType = (text: string): ShownType => SHOWN_TYPES.find(([pattern]) => pattern.test(text))?.[1] ?? 'object'

/** What util.inspect writes in place of a value it does not show (`[Object]`, `... 3 more items`), or a value JSON has
 *  no word for (`Symbol(x)`, `<Buffer 68 69>`, a date), kept as written. */
export class Shown {
  constructor(readonly text: string, readonly type: ShownType = shownType(text)) {}
  toString(): string { return this.text }
}

/** A box util.inspect wrote after a prefix (`Map(2)`, `Service`, `[Object: null prototype]`, `<ref *1>`, `[Error: x]`):
 *  the object or list, the prefix kept to be shown. */
export class Typed {
  constructor(readonly prefix: string, readonly value: unknown) {}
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
const SHOWN = /\[(?:Object|Array|Function|AsyncFunction|GeneratorFunction|AsyncGeneratorFunction|class|Circular|Getter|Setter|Symbol)\b[^\]\n]*\]|\.\.\. \d+ more items?/y
/** Values JSON has no word for, kept as written: a date, a symbol, a buffer. */
const ATOM = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z|Invalid Date|Symbol\([^()\n]*\)|<Buffer(?: [0-9a-f]{2})*(?: \.\.\. \d+ more bytes?)?>/y
const SYMBOL = /Symbol\([^()\n]*\)/y
const MINUS_INFINITY = /-Infinity\b/y
// Prefixes of a box: a reference mark, an object with no prototype, an error with properties, a class (a Map, a Set,
// a typed array with its size). A class needs a capital, so `saved {` in a sentence is not one.
const REF = /<ref \*\d+> /y
const NULL_PROTO = /\[Object: null prototype\] (?=\{)/y
const ERR = /\[(?:[A-Z][\w$]*)?Error(?:: [^\]\n]*)?\]/y
const CLASS = /([A-Z][\w$]*)(?:\(\d+\))? (?=[[{])/y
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
  const space = (): void => { while (isSpace(text[at])) at += 1 }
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
      if (hex) {
        at += hex[0].length
        // Half of a pair only with its other half (`\uD83D\uDE00`), never in braces; one alone is not text JSON can hold.
        if (code >= 0xd800 && code <= 0xdfff && (code >= 0xdc00 || hex[0].startsWith('{'))) refuse()
        if (code >= 0xd800 && code <= 0xdbff) {
          const low = /^\\u([dD][c-fC-F][\da-fA-F]{2})/.exec(text.slice(at, at + 6)) ?? refuse()
          out += String.fromCharCode(code, parseInt(low[1]!, 16))
          at += 6
        } else out += String.fromCodePoint(code)
      } else if (Object.hasOwn(ESCAPES, next)) out += ESCAPES[next]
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
    const prefixed = typed(depth)
    if (prefixed !== null) return prefixed
    const shown = sticky(SHOWN)
    if (shown !== null) return new Shown(shown)
    const one = text[at]
    if (one === "'" || one === '"' || one === '`') return quoted(depth > 0)
    if (one === '{') return box('object', '}', depth)
    if (one === '[') return box('list', ']', depth)
    if (sticky(MINUS_INFINITY) !== null) return new ExactNumber('-Infinity')
    // Before a number: a date starts with one.
    const atom = sticky(ATOM)
    if (atom !== null) return new Shown(atom)
    const number = sticky(NUMBER)
    if (number !== null) return number.endsWith('n') || String(Number(number)) !== number ? new ExactNumber(number) : Number(number)
    const word = sticky(IDENT)
    if (word !== null && Object.hasOwn(WORDS, word)) return WORDS[word]
    if (word === 'NaN' || word === 'Infinity') return new ExactNumber(word)
    return refuse()
  }
  /** A box after its prefix (Typed), an error with no box (Shown); null when no prefix is here. */
  const typed = (depth: number): unknown => {
    const ref = sticky(REF)
    if (ref !== null) {
      // One reference mark a box, never a run of them; the box is at the mark's depth, as loose.rs.
      if (text.startsWith('<ref ', at)) refuse()
      const inner = value(depth)
      return isBoxed(inner) ? new Typed(ref.trimEnd(), inner) : refuse()
    }
    const proto = sticky(NULL_PROTO)
    if (proto !== null) return new Typed(proto.trimEnd(), box('object', '}', depth))
    const error = sticky(ERR)
    if (error !== null) {
      if (!text.startsWith(' {', at)) return new Shown(error, 'error')
      at += 1
      const inner = box('object', '}', depth) as Record<string, unknown>
      // Its plain JSON leads with the error as `[error]` (slsJson.plainOf): a key of that name would be lost.
      return Object.hasOwn(inner, '[error]') ? refuse() : new Typed(error, inner)
    }
    CLASS.lastIndex = at
    const found = CLASS.exec(text)
    if (found === null) return null
    at += found[0].length
    const [name, open] = [found[1], text[at]]
    // A Map's entries are `'key' => value`, a Set's items sit in braces; any other body that does not read refuses.
    const body = name === 'Map' ? (open === '{' ? box('map', '}', depth) : refuse())
      : name === 'Set' ? (open === '{' ? box('list', '}', depth) : refuse())
      : open === '[' ? box('list', ']', depth) : box('object', '}', depth)
    return new Typed(found[0].trimEnd(), body)
  }
  const box = (kind: 'list' | 'object' | 'map', close: string, depth: number): unknown => {
    at += 1
    const items: unknown[] = []
    const keys = new Map<string, unknown>()
    for (space(); text[at] !== close; space()) {
      if (kind === 'list') items.push(value(depth + 1))
      else {
        // A Map's key is a string here (a number or an object key would not be one key of plain JSON).
        const key = /['"]/.test(text[at] ?? '') ? piece() : kind === 'map' ? refuse() : sticky(SYMBOL) ?? sticky(IDENT) ?? refuse()
        if (keys.has(key) || INDEX.test(key)) refuse()
        space()
        const between = kind === 'map' ? '=>' : ':'
        if (!text.startsWith(between, at)) refuse()
        at += between.length
        space()
        keys.set(key, value(depth + 1))
      }
      space()
      if (text[at] === ',') at += 1
      else if (text[at] !== close) refuse()
    }
    at += 1
    // fromEntries, not assignment: a `__proto__` key is a key like any other.
    return kind === 'list' ? items : Object.fromEntries(keys)
  }
  try {
    return { value: value(0), end: at }
  } catch (error) {
    if (error === REFUSED) return null
    throw error
  }
}

/** ASCII whitespace, as loose.rs reads it (`is_ascii_whitespace`): JS `\s` and Rust's `trim` differ on NBSP, U+0085, U+FEFF. */
const isSpace = (one: string | undefined): boolean => one === ' ' || one === '\t' || one === '\n' || one === '\f' || one === '\r'
/** `text` without the ASCII whitespace at its end, and at its start too with `both`. A loop: `/\s+$/` is quadratic. */
export function trimSpace(text: string, both = false): string {
  let [from, to] = [0, text.length]
  while (to > 0 && isSpace(text[to - 1])) to -= 1
  while (both && from < to && isSpace(text[from])) from += 1
  return text.slice(from, to)
}
const isBoxed = (value: unknown): boolean => value !== null && typeof value === 'object' && !(value instanceof Shown) && !(value instanceof ExactNumber)

/** The object or list (a Typed one too) util.inspect wrote as all of `text`; null when `text` is not wholly one. */
export function inspectWhole(text: string): unknown {
  const end = trimSpace(text)
  if (text.length > MOST || !/[\]}]$/.test(end)) return null
  const read = readAt(end, 0)
  return read !== null && read.end === end.length && isBoxed(read.value) ? read.value : null
}

/** The object or list util.inspect wrote at the end of `text`, with the text before it; null when there is none.
 *  All of it first, so a prefixed box (`Service {…}`, `<ref *1> {…}`) is that box, not a label before it. */
export function inspectIn(text: string): { label: string; value: unknown } | null {
  const end = trimSpace(text)
  if (text.length > MOST || !/[\]}]$/.test(end)) return null
  const whole = inspectWhole(end)
  if (whole !== null) return { label: '', value: whole }
  let tries = 0
  for (const start of text.matchAll(/[[{]/g)) {
    if (tries++ === STARTS) break
    if (start.index === 0) continue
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
    } else if (read === null || read.end !== at + rest.trimEnd().length || rest.trimEnd() === '') {
      read = { value: rest, end: stop }
    }
    // A whole-line value Node prints without quotes (a date, `Symbol(x)`, `[Error: x]`, `-Infinity`) is that line's
    // text as written (loose.rs keeps the same string), to query by as any other; a long number keeps its digits.
    if (read.value instanceof Shown || (read.value instanceof ExactNumber && !/^-?\d/.test(read.value.text))) read = { value: read.value.text, end: stop }
    fields.set(field[1]!, read.value)
    at = stop + 1
  }
  return fields.size >= 2 ? { label, value: Object.fromEntries(fields) } : null
}
