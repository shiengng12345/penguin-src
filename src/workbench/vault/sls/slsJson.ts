// A log value that holds JSON, read as an object for the 对象 view (SlsObject.tsx), kept apart from the screen so it is
// tested by itself: the JSON in it (after a label such as a time and a process), JSON strings inside it unpacked,
// which parts start open, the one-line preview of a folded part, and which folds a find has to open so every match
// shows. Long numbers keep the digits they were written with (exactJson).
import { ExactNumber, parseExact } from '../../lib/exactJson'
import { anyPattern } from '../../lib/textFind'
import { Shown, Typed, fieldsIn, inspectIn, inspectWhole, trimSpace } from './slsLoose'
import { BATCH_MAX_BYTES, batchIn } from './slsAppLog'
import type { Json } from '../../components/json/jsonLines'

/** What a string was written as: JSON (or `key: value` lines), or what Node's util.inspect prints. */
export type UnpackedKind = 'json' | 'inspect'

/** A string inside the JSON that was itself JSON or Node's util.inspect text, unpacked (the view marks it which);
 *  `label`: the text before it (`[MKT] {…}`, a first line then `key: value` lines), shown before it; `source`: the
 *  string itself, to copy as it was. */
export class Unpacked {
  constructor(readonly value: unknown, readonly label: string | null = null, readonly kind: UnpackedKind = 'json', readonly source: string = '') {}
}

/** A string that was several application logs, one JSON object a line (pm2 in JSON mode, slsAppLog.batchIn), unpacked:
 *  the view shows them as logs (a table, a timeline or cards); everything else reads it as the list it is. */
export class Batch {
  constructor(readonly logs: unknown[]) {}
}

/** Where a part sits: the root, then each key (an index in a list), joined by a character no log key holds. */
export const ROOT = '$'
export const childOf = (path: string, key: string): string => `${path}\u0000${key}`
export const pathTo = (...keys: string[]): string => keys.reduce(childOf, ROOT)
/** A long string's "show its other lines", named after its path. */
export const linesAt = (path: string): string => `${path}\u0001`

/** The object, list or value inside an unpacked string, a batch or a prefixed box. */
export const bare = (value: unknown): unknown => (value instanceof Unpacked || value instanceof Typed ? bare(value.value) : value instanceof Batch ? value.logs : value)
/** The prefixes util.inspect wrote before a box (`<ref *1> Service`); '' for none. */
export const prefixOf = (value: unknown): string =>
  value instanceof Unpacked ? prefixOf(value.value) : value instanceof Typed ? [value.prefix, prefixOf(value.value)].filter(Boolean).join(' ') : ''

const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/
const ERROR_PREFIX = /^\[[\w$]*Error\b/
/** A number JSON can hold (not NaN, ±Infinity or a bigint `12n`). */
export const isJsonNumber = (value: ExactNumber): boolean => JSON_NUMBER.test(value.text)

/** A part as plain JSON, to copy (the JSON viewer's copies): an unpacked string as the JSON it holds, a long number
 *  with the digits it was written with (JSON.rawJSON), NaN, Infinity and a bigint as written, undefined as null, a
 *  loose value (slsLoose) as its text, a prefixed box as its box (an error's leads with `"[error]"`). */
export function plainOf(value: unknown): Json {
  if (value instanceof Unpacked) return plainOf(value.value)
  if (value instanceof Batch) return value.logs.map(plainOf)
  if (value instanceof Typed) {
    const inner = plainOf(value.value)
    return ERROR_PREFIX.test(value.prefix) ? Object.fromEntries([['[error]', value.prefix.slice(1, -1)], ...Object.entries(inner as object)]) : inner
  }
  // shortcut: an engine without JSON.rawJSON copies a long number rounded; every engine Penguin runs on has it.
  if (value instanceof ExactNumber) return isJsonNumber(value) ? ((JSON as { rawJSON?(text: string): unknown }).rawJSON?.(value.text) ?? Number(value.text)) as Json : value.text
  if (value instanceof Shown) return String(value)
  if (value === undefined) return null
  if (Array.isArray(value)) return value.map(plainOf)
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, plainOf(child)]))
  return value as Json
}
/** An object or a list (unpacked or not), not a string, a number or a literal. */
export const isBox = (value: unknown): boolean => { const one = bare(value); return one !== null && typeof one === 'object' && !(one instanceof ExactNumber) && !(one instanceof Shown) }
/** A box's entries, a list's keyed by index. */
export const entriesOf = (value: unknown): Array<[string, unknown]> => { const one = bare(value) as object; return Array.isArray(one) ? one.map((item, i) => [String(i), item]) : Object.entries(one) }
/** A string's lines, a last line break left out. */
export const linesOf = (text: string): string[] => text.replace(/\r?\n$/, '').split(/\r?\n/)

/** The object or list `text` is, all of it; undefined when it is not one. */
function whole(text: string): object | undefined {
  try {
    const value = parseExact(text)
    return value !== null && typeof value === 'object' && !(value instanceof ExactNumber) ? value : undefined
  } catch {
    return undefined
  }
}

/** Most characters of a label before JSON inside a string (`[MKT] {…}`): a longer text is a sentence, not a label. */
const LABEL_MOST = 120

/** The JSON a string holds after a short one-line label, or after a first line as `key: value` lines; null for any
 *  other string. */
function labelledIn(text: string, depth: number, source: string): Unpacked | null {
  if (text.length > BATCH_MAX_BYTES) return null
  const fields = fieldsIn(text)
  if (fields !== null) return new Unpacked(unpack(fields.value, depth), fields.label, 'json', source)
  const end = text.at(-1)
  if (end !== '}' && end !== ']') return null
  const short = (start: number): boolean => start <= LABEL_MOST && !text.slice(0, start).includes('\n')
  // A bracket in the label itself (`[MKT] {…}`) is passed over; the first 8 brackets only, as jsonIn and applog.rs.
  let tries = 0
  for (const found of text.matchAll(/[[{]/g)) {
    const start = found.index
    if (!short(start) || tries++ === STARTS) break
    if (start === 0) continue
    const inner = whole(text.slice(start))
    if (inner === undefined) continue
    const read = unpack(inner, depth)
    return worthOpening(read) ? new Unpacked(read, text.slice(0, start).trim(), 'json', source) : null
  }
  // Then what Node's util.inspect wrote after the label, under the same rule for the label.
  const loose = inspectIn(text)
  // Worth opening as written, before its strings are unpacked, as loose.rs: a list of JSON strings stays text.
  if (loose === null || loose.label === '' || !short(loose.label.length) || !worthOpening(loose.value)) return null
  return new Unpacked(unpack(loose.value, depth), loose.label.trim(), 'inspect', source)
}

/** How many strings deep JSON inside JSON is unpacked (a string in a string in a string); deeper stays text. */
export const UNPACK_DEPTH = 3

/** `value` with the JSON strings in it unpacked, `depth` strings deep already; a string over 256 KB stays text. */
function unpack(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    if (depth >= UNPACK_DEPTH || value.length > BATCH_MAX_BYTES) return value
    const next = depth + 1
    const text = trimSpace(value, true)
    const boxed = /^[[{]/.test(text) && /[\]}]$/.test(text)
    const inner = boxed ? whole(text) : undefined
    if (inner !== undefined) return new Unpacked(unpack(inner, next), null, 'json', value)
    // An object Node's util.inspect wrote (`{\n  a: 1,\n}`, `Service {…}`), the whole string: as the JSON it stands for.
    const loose = /[\]}]$/.test(text) ? inspectWhole(text) : null
    if (loose !== null && worthOpening(loose)) return new Unpacked(unpack(loose, next), null, 'inspect', value)
    const logs = batchIn(value)
    // The batch is a container, as in applog.rs: each line's values start at this string's depth, not one deeper.
    if (logs !== null) return new Batch(logs.map((one) => unpack(one, depth)))
    return labelledIn(text, next, value) ?? value
  }
  if (value instanceof Typed) return new Typed(value.prefix, unpack(value.value, depth))
  if (Array.isArray(value)) return value.map((one) => unpack(one, depth))
  if (isBox(value)) return Object.fromEntries(Object.entries(value as object).map(([key, one]) => [key, unpack(one, depth)]))
  return value
}

/** shortcut: the JSON is looked for from the first 8 brackets only; a log with more braces before its JSON stays text. */
const STARTS = 8

const filled = (value: unknown): boolean => isBox(value) && entriesOf(value).length > 0
/** Worth opening: an object with something in it, or a list holding such an object or a list with something in it.
 *  A plain line that only ends in {}, [] or [1, 2] is not an object to open. */
const worthOpening = (value: unknown): boolean => { const one = bare(value); return Array.isArray(one) ? one.some(filled) : filled(one) }

/** A value read for the 对象 view: the text before it (null for none), and what it was written as. */
export interface JsonIn { label: string | null; value: unknown; kind: UnpackedKind }

const labelled = (label: string, value: unknown, kind: UnpackedKind): JsonIn => {
  const text = label.replace(/\s*\|\s*$/, '').trim()
  return { label: text === '' ? null : text, value, kind }
}

/** The JSON object or list a value holds, to its end, with the text before it as a label; null when it holds none
 *  worth opening (it is then shown as it always was). Also read: a first line then `key: value` lines, and an object
 *  Node's util.inspect wrote (slsLoose.ts), each only when the whole text is that. */
export function jsonIn(text: string): JsonIn | null {
  // Before the JSON: `key: value` lines ending in a JSON block would else be one long label.
  const fields = fieldsIn(text)
  if (fields !== null) return labelled(fields.label, unpack(fields.value), 'json')
  const end = text.trimEnd().at(-1)
  if (end !== '}' && end !== ']') return null
  let tries = 0
  for (const start of text.matchAll(/[[{]/g)) {
    if (tries++ === STARTS) break
    const value = whole(text.slice(start.index))
    if (value === undefined) continue
    const read = unpack(value)
    if (!worthOpening(read)) continue
    return labelled(text.slice(0, start.index), read, 'json')
  }
  const inspected = inspectIn(text)
  return inspected !== null && worthOpening(inspected.value) ? labelled(inspected.label, unpack(inspected.value), 'inspect') : null
}

/** The outer two levels: the root and the boxes right inside it. */
export function firstFolds(root: unknown): Set<string> {
  const open = new Set([ROOT])
  for (const [key, child] of entriesOf(root)) if (isBox(child)) open.add(childOf(ROOT, key))
  return open
}

/** Every box and every long string's other lines (全部展开). */
export function allFolds(root: unknown): Set<string> {
  const open = new Set<string>()
  const walk = (value: unknown, path: string): void => {
    open.add(path)
    for (const [key, child] of entriesOf(value)) {
      const at = childOf(path, key)
      if (isBox(child)) walk(child, at)
      else if (typeof child === 'string' && linesOf(child).length > 1) open.add(linesAt(at))
    }
  }
  walk(root, ROOT)
  return open
}

/** A value as one line shows it: a text in quotes, a number or literal as written. */
export const scalarText = (value: unknown): string =>
  typeof value === 'string' ? `"${linesOf(value)[0]}"` : value instanceof ExactNumber ? value.text : String(value)

export interface Piece { kind: 'key' | 'text' | 'number' | 'literal' | 'mark' | 'shown'; text: string }

/** About this many characters of a folded part's preview, then "…". */
const ROOM = 100

/** One line saying what a folded object or list holds: its first entries, short, then "…" for the rest. */
export function previewOf(value: unknown): Piece[] {
  const list = Array.isArray(bare(value))
  const entries = entriesOf(value)
  if (entries.length === 0) return [{ kind: 'mark', text: list ? '[]' : '{}' }]
  const pieces: Piece[] = [{ kind: 'mark', text: list ? '[ ' : '{ ' }]
  let used = 0
  for (const [index, [key, child]] of entries.entries()) {
    if (index > 0) {
      if (used > ROOM) { pieces.push({ kind: 'mark', text: ', …' }); break }
      pieces.push({ kind: 'mark', text: ', ' })
    }
    if (!list) pieces.push({ kind: 'key', text: key }, { kind: 'mark', text: ': ' })
    const one = short(child)
    pieces.push(one)
    used += (list ? 0 : key.length + 2) + one.text.length + 2
  }
  pieces.push({ kind: 'mark', text: list ? ' ]' : ' }' })
  return pieces
}

function short(value: unknown): Piece {
  if (isBox(value)) { const prefix = prefixOf(value); return { kind: 'mark', text: `${prefix && `${prefix} `}${Array.isArray(bare(value)) ? '[…]' : '{…}'}` } }
  if (value instanceof Shown) return { kind: 'shown', text: value.text }
  if (typeof value !== 'string') return { kind: typeof value === 'number' || value instanceof ExactNumber ? 'number' : 'literal', text: scalarText(value) }
  const lines = linesOf(value)
  const first = lines[0]!.length > 48 ? `${lines[0]!.slice(0, 46)}…` : lines[0]!
  return { kind: 'text', text: `"${first}${lines.length > 1 ? ' …' : ''}"` }
}

const PLAIN = { matchCase: false, wholeWord: false }
/** Chinese, Japanese and Korean, where two characters already make a word. */
const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
/** Long enough to open folds for: one or two letters (one wide character) would match, and open, nearly everything. */
const opensFolds = (term: string): boolean => [...term].length >= (WIDE.test(term) ? 2 : 3)

/**
 * The folds a find opens so that every match shows: each box holding a match and every box around it, and a long
 * string's other lines when a match is in them. A line is matched as it reads (`key: "value"`), so a phrase across a
 * key and its value counts; a key that matches opens only what it sits in. A term too short (opensFolds) opens nothing.
 */
export function foldsFor(root: unknown, terms: readonly string[]): Set<string> {
  const open = new Set<string>()
  const pattern = anyPattern(terms.filter(opensFolds), PLAIN)
  if (pattern === null) return open
  const hit = (text: string): boolean => text.search(pattern) >= 0
  const walk = (value: unknown, path: string): boolean => {
    const list = Array.isArray(bare(value))
    let found = false
    for (const [key, child] of entriesOf(value)) {
      const at = childOf(path, key)
      const name = list ? '' : `${key}: `
      let here: boolean
      if (isBox(child)) here = walk(child, at) || hit(name)
      else if (typeof child === 'string' && linesOf(child).length > 1) {
        const [first, ...rest] = linesOf(child)
        here = hit(rest.join('\n'))
        if (here) open.add(linesAt(at))
        here = here || hit(name + first!)
      } else here = hit(name + scalarText(child))
      found = found || here
    }
    if (found) open.add(path)
    return found
  }
  walk(root, ROOT)
  return open
}

/** Where each named key sits in `root` (an object key, never a list index), the shallowest first, at any depth (JSON
 *  strings inside included), and every box to open so it shows. A name that is nowhere is left out of `found`. */
export function markPaths(root: unknown, names: readonly string[]): { found: Array<{ name: string; path: string; value: unknown }>; open: Set<string> } {
  const found: Array<{ name: string; path: string; value: unknown }> = []
  const open = new Set<string>()
  if (!isBox(root)) return { found, open }
  const wanted = new Set(names)
  // Breadth first: each level's boxes with the boxes on their way.
  let level: Array<{ value: unknown; path: string; way: string[] }> = [{ value: root, path: ROOT, way: [] }]
  while (level.length > 0 && wanted.size > 0) {
    const next: typeof level = []
    for (const { value, path, way } of level) {
      const list = Array.isArray(bare(value))
      for (const [key, child] of entriesOf(value)) {
        const at = childOf(path, key)
        if (!list && wanted.has(key)) {
          wanted.delete(key)
          found.push({ name: key, path: at, value: bare(child) })
          for (const one of [...way, path]) open.add(one)
        }
        if (isBox(child)) next.push({ value: child, path: at, way: [...way, path] })
      }
    }
    level = next
  }
  // In the order the names were asked for.
  found.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name))
  return { found, open }
}
