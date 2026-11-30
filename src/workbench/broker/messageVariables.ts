// `{{ NAME }}` in a message. The values live only in this page's memory, never in an environment of
// the Client's: the browser replaces them and the server receives the final message. In JSON only
// string values are touched, in the written text, so the rest stays byte for byte (a number too long
// for a double keeps its digits).
import { isRecord } from '../lib/isRecord'
import { replaceVariables, variableNames, wholeVariable } from '../features/workbench/variableFormat'

export type VariableValues = Readonly<Record<string, string>>

/** A name's value. Own properties only: a message may name `constructor`, and that is not a value. */
export const variableValue = (values: VariableValues, name: string): string =>
  Object.hasOwn(values, name) ? values[name]! : ''

export const isFilled = (values: VariableValues, name: string): boolean => variableValue(values, name) !== ''

export interface ResolvedText {
  text: string
  /** Every name used, each once, in order. */
  names: string[]
  /** A name whose value cannot be what its field's type asks for. */
  unconverted: string[]
  /** A name written in a key. A key is not replaced, so it goes as written, and the person is told. */
  literalKeys: string[]
}

const STRING_OR_STRUCTURE = /"(?:[^"\\]|\\.)*"|[{}[\],]/g
const COLON_NEXT = /\s*:/y

interface Level { array: boolean; index: number; key: string }

/** A key as the schema names it, whatever escapes it is written with. Half written, it is what it is so far. */
function decodedKey(literal: string): string {
  try {
    return JSON.parse(literal) as string
  } catch {
    return literal.slice(1, -1)
  }
}

/** Every string value of a JSON text through `value`, with where it is. A key stays. Works on unfinished JSON. */
function mapStringValues(
  json: string,
  value: (literal: string, path: string[], offset: number) => string,
  onKey: (literal: string) => void,
): string {
  const levels: Level[] = []
  return json.replace(STRING_OR_STRUCTURE, (token, offset: number) => {
    const level = levels[levels.length - 1]
    if (token === '{' || token === '[') levels.push({ array: token === '[', index: 0, key: '' })
    else if (token === '}' || token === ']') levels.pop()
    else if (token === ',') { if (level?.array) level.index += 1 }
    else {
      COLON_NEXT.lastIndex = offset + token.length
      if (!COLON_NEXT.test(json)) return value(token, levels.map((one) => one.array ? String(one.index) : one.key), offset)
      onKey(token)
      if (level !== undefined) level.key = decodedKey(token)
    }
    return token
  })
}

/**
 * Where Penguin's check says a finding is (an RFC 6901 pointer into the message as sent) in the text on screen: the
 * string value, quotes and all. `""` is the whole text (a body that is not JSON). A `{{ VAR }}` filled with an object
 * has more inside it than the text shows, so the longest part of the path the text has is used. A pointer cut at its
 * length (ending in `…`), or one the text does not have, is `null`. Two equal keys: the last, as the parser that checked it.
 */
export function rangeAtPointer(json: string, pointer: string): { from: number; to: number } | null {
  if (pointer === '') return { from: 0, to: json.length }
  if (!pointer.startsWith('/') || pointer.endsWith('…')) return null
  const want = pointer.slice(1).split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
  const at = new Map<string, { from: number; to: number }>()
  mapStringValues(json, (literal, path, offset) => {
    at.set(JSON.stringify(path), { from: offset, to: offset + literal.length })
    return literal
  }, () => undefined)
  for (let length = want.length; length > 0; length -= 1) {
    const found = at.get(JSON.stringify(want.slice(0, length)))
    if (found) return found
  }
  return null
}

/** The type the schema gives this place, when it gives one plainly. */
export function schemaTypeAt(schema: unknown, path: string[]): string | null {
  let at = schema
  for (const part of path) {
    if (!isRecord(at)) return null
    at = isRecord(at.properties) && Object.hasOwn(at.properties, part) ? at.properties[part] : at.items
  }
  return isRecord(at) && typeof at.type === 'string' ? at.type : null
}

const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/
const JSON_INTEGER = /^-?(?:0|[1-9]\d*)$/
const STRING_OR_NUMBER = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g
const MOST_DIGITS_A_DOUBLE_KEEPS = 15
const SMALLEST_NORMAL_DOUBLE = 2.2250738585072014e-308

function survivesDouble(literal: string): boolean {
  const value = Number(literal)
  if (!Number.isFinite(value)) return false
  if (JSON_INTEGER.test(literal)) return Number.isSafeInteger(value)
  const digits = literal.replace(/[eE].*$/, '').replace(/[-.]/g, '').replace(/^0+/, '').replace(/0+$/, '')
  if (digits === '') return true
  // Below the normal range a double keeps ever fewer digits, and at the bottom a value turns into 0.
  return Math.abs(value) >= SMALLEST_NORMAL_DOUBLE && digits.length <= MOST_DIGITS_A_DOUBLE_KEEPS
}

/**
 * The numbers in a JSON text a parse here would change. Anything that goes through `JSON.parse` on this
 * page (an event's payload, the form, Format) cannot carry these; a body sent as its own bytes can.
 */
export function lossyNumbers(json: string): string[] {
  return [...json.matchAll(STRING_OR_NUMBER)]
    .map((match) => match[0])
    .filter((token) => !token.startsWith('"') && !survivesDouble(token))
}

function isJsonOf(type: 'object' | 'array' | 'null', text: string): boolean {
  try {
    const value: unknown = JSON.parse(text)
    if (type === 'null') return value === null
    return type === 'array' ? Array.isArray(value) : isRecord(value)
  } catch {
    return false
  }
}

/** The JSON a value makes in a field of this type; null when it cannot be one. An unknown type is a string. */
function convertedValue(value: string, type: string | null, parsedLater: boolean): string | null {
  const text = value.trim()
  const fits = (shape: RegExp): boolean => shape.test(text) && (!parsedLater || survivesDouble(text))
  switch (type) {
    case 'number': return fits(JSON_NUMBER) ? text : null
    case 'integer': return fits(JSON_INTEGER) ? text : null
    case 'boolean': return text === 'true' || text === 'false' ? text : null
    case 'object':
    case 'array':
    case 'null': return isJsonOf(type, text) ? text : null
    default: return JSON.stringify(value)
  }
}

/**
 * A JSON text with its variables replaced. A tag alone in a string takes its field's type; in text, it is text.
 * `parsedLater`: this goes on as a parsed object, so a number a double cannot hold is refused rather than rounded.
 */
export function resolveJson(json: string, values: VariableValues, schema: unknown, parsedLater = false): ResolvedText {
  const names = new Set<string>()
  const unconverted = new Set<string>()
  const literalKeys = new Set<string>()
  const text = mapStringValues(json, (literal, path) => {
    const inner = literal.slice(1, -1)
    variableNames(inner).forEach((name) => names.add(name))
    const whole = wholeVariable(inner)
    if (whole !== null) {
      if (!isFilled(values, whole)) return literal
      const converted = convertedValue(variableValue(values, whole), schemaTypeAt(schema, path), parsedLater)
      if (converted === null) unconverted.add(whole)
      return converted ?? literal
    }
    return `"${replaceVariables(inner, (name) => JSON.stringify(variableValue(values, name)).slice(1, -1))}"`
  }, (key) => variableNames(key).forEach((name) => literalKeys.add(name)))
  return { text, names: [...names], unconverted: [...unconverted], literalKeys: [...literalKeys] }
}

/** Plain text, or a property's value: every tag, as text. */
export function resolveText(text: string, values: VariableValues): ResolvedText {
  return {
    text: replaceVariables(text, (name) => variableValue(values, name)),
    names: variableNames(text),
    unconverted: [],
    literalKeys: [],
  }
}
