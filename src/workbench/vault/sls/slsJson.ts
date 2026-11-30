// A log value that holds JSON, read as an object for the 对象 view (SlsObject.tsx), kept apart from the screen so it is
// tested by itself: the JSON in it (after a label such as a time and a process), JSON strings inside it unpacked,
// which parts start open, the one-line preview of a folded part, and which folds a find has to open so every match
// shows. Long numbers keep the digits they were written with (exactJson).
import { ExactNumber, parseExact } from '../../lib/exactJson'
import { anyPattern } from '../../lib/textFind'
import { Shown, fieldsIn, inspectIn } from './slsLoose'
import type { Json } from '../../components/json/jsonLines'

/** A string inside the JSON that was itself JSON, unpacked (the view marks it). */
export class Unpacked {
  constructor(readonly value: unknown) {}
}

/** Where a part sits: the root, then each key (an index in a list), joined by a character no log key holds. */
export const ROOT = '$'
export const childOf = (path: string, key: string): string => `${path}\u0000${key}`
export const pathTo = (...keys: string[]): string => keys.reduce(childOf, ROOT)
/** A long string's "show its other lines", named after its path. */
export const linesAt = (path: string): string => `${path}\u0001`

const bare = (value: unknown): unknown => (value instanceof Unpacked ? value.value : value)

/** A part as plain JSON, to copy (the JSON viewer's copies): an unpacked string as the JSON it holds, a long number
 *  with the digits it was written with (JSON.rawJSON), a loose value (slsLoose) as its text. */
export function plainOf(value: unknown): Json {
  const one = bare(value)
  // shortcut: an engine without JSON.rawJSON copies a long number rounded; every engine Penguin runs on has it.
  if (one instanceof ExactNumber) return ((JSON as { rawJSON?(text: string): unknown }).rawJSON?.(one.text) ?? Number(one.text)) as Json
  if (one instanceof Shown) return String(one)
  if (Array.isArray(one)) return one.map(plainOf)
  if (one !== null && typeof one === 'object') return Object.fromEntries(Object.entries(one).map(([key, child]) => [key, plainOf(child)]))
  return one as Json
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

function unpack(value: unknown): unknown {
  if (typeof value === 'string') {
    const text = value.trim()
    const inner = /^[[{]/.test(text) && /[\]}]$/.test(text) ? whole(text) : undefined
    return inner === undefined ? value : new Unpacked(unpack(inner))
  }
  if (Array.isArray(value)) return value.map(unpack)
  if (isBox(value)) return Object.fromEntries(Object.entries(value as object).map(([key, one]) => [key, unpack(one)]))
  return value
}

/** shortcut: the JSON is looked for from the first 8 brackets only; a log with more braces before its JSON stays text. */
const STARTS = 8

const filled = (value: unknown): boolean => isBox(value) && entriesOf(value).length > 0
/** Worth opening: an object with something in it, or a list holding such an object or a list with something in it.
 *  A plain line that only ends in {}, [] or [1, 2] is not an object to open. */
const worthOpening = (value: unknown): boolean => (Array.isArray(value) ? value.some(filled) : filled(value))

const labelled = (label: string, value: unknown): { label: string | null; value: unknown } => {
  const text = label.replace(/\s*\|\s*$/, '').trim()
  return { label: text === '' ? null : text, value }
}

/** The JSON object or list a value holds, to its end, with the text before it as a label; null when it holds none
 *  worth opening (it is then shown as it always was). Also read: a first line then `key: value` lines, and an object
 *  Node's util.inspect wrote (slsLoose.ts), each only when the whole text is that. */
export function jsonIn(text: string): { label: string | null; value: unknown } | null {
  // Before the JSON: `key: value` lines ending in a JSON block would else be one long label.
  const fields = fieldsIn(text)
  if (fields !== null) return labelled(fields.label, unpack(fields.value))
  const end = text.trimEnd().at(-1)
  if (end !== '}' && end !== ']') return null
  let tries = 0
  for (const start of text.matchAll(/[[{]/g)) {
    if (tries++ === STARTS) break
    const value = whole(text.slice(start.index))
    if (value === undefined) continue
    const read = unpack(value)
    if (!worthOpening(read)) continue
    return labelled(text.slice(0, start.index), read)
  }
  const inspected = inspectIn(text)
  if (inspected === null) return null
  const read = unpack(inspected.value)
  return worthOpening(read) ? labelled(inspected.label, read) : null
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

export interface Piece { kind: 'key' | 'text' | 'number' | 'literal' | 'mark'; text: string }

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
  if (isBox(value)) return { kind: 'mark', text: Array.isArray(bare(value)) ? '[…]' : '{…}' }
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
