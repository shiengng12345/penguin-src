// JSON whose numbers keep the spelling they were written with: JSON.parse rounds a long ID to what a
// browser number can hold, and JSON.stringify sends the rounded one. A number a browser cannot give
// back as written is an ExactNumber here. Going out, it needs a body already written: see JsonText.

export class ExactNumber {
  constructor(readonly text: string) {}
}

/** A request body already written as JSON text, which goes as it is. */
export class JsonText {
  constructor(readonly text: string) {}
}

/** Strings whole, so what looks like a number inside one is left alone; else numbers. */
export const JSON_TOKEN = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g

const keepsSpelling = (token: string): boolean => String(Number(token)) === token

const STRING = /"(?:[^"\\]|\\.)*"/y
const NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y
const LITERALS = { t: true, f: false, n: null } as const

/**
 * As JSON.parse, and it throws as JSON.parse does, with long numbers kept as written: or every number, when
 * asked. A real parser and not a rewrite of the text, so nothing a person wrote can be taken for a number.
 */
export function parseExact(text: string, everyNumber = false): unknown {
  JSON.parse(text) // What is not JSON is refused here, so what follows reads only valid JSON.
  let at = 0
  const skipSpace = (): void => {
    while (text[at] === ' ' || text[at] === '\n' || text[at] === '\t' || text[at] === '\r') at += 1
  }
  const match = (pattern: RegExp): string => {
    pattern.lastIndex = at
    const token = pattern.exec(text)![0]
    at += token.length
    return token
  }
  const string = (): string => JSON.parse(match(STRING)) as string
  const number = (): number | ExactNumber => {
    const token = match(NUMBER)
    return !everyNumber && keepsSpelling(token) ? Number(token) : new ExactNumber(token)
  }
  /** The items up to `close`, each read by `item`, the commas between them consumed. */
  const items = <T>(close: string, item: () => T): T[] => {
    const found: T[] = []
    at += 1
    skipSpace()
    while (text[at] !== close) {
      found.push(item())
      skipSpace()
      if (text[at] === ',') at += 1
      skipSpace()
    }
    at += 1
    return found
  }
  const entry = (): [string, unknown] => {
    const key = string()
    skipSpace()
    at += 1
    return [key, value()]
  }
  const value = (): unknown => {
    skipSpace()
    const first = text[at]!
    if (first === '{') return Object.fromEntries(items('}', entry)) // Own properties, `__proto__` too, as JSON.parse.
    if (first === '[') return items(']', value)
    if (first === '"') return string()
    if (first === 't' || first === 'f' || first === 'n') {
      at += first === 'f' ? 5 : 4
      return LITERALS[first]
    }
    return number()
  }
  return value()
}

function write(value: unknown, indent: number, depth: number): string | undefined {
  if (value instanceof ExactNumber) return value.text
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  const inner = ' '.repeat(indent * (depth + 1))
  const wrap = (open: string, close: string, parts: string[]): string => {
    if (parts.length === 0) return open + close
    if (indent === 0) return open + parts.join(',') + close
    return `${open}\n${inner}${parts.join(`,\n${inner}`)}\n${' '.repeat(indent * depth)}${close}`
  }
  if (Array.isArray(value)) return wrap('[', ']', value.map((one) => write(one, indent, depth + 1) ?? 'null'))
  const colon = indent === 0 ? ':' : ': '
  return wrap('{', '}', Object.entries(value).flatMap(([key, one]) => {
    const written = write(one, indent, depth + 1)
    return written === undefined ? [] : [`${JSON.stringify(key)}${colon}${written}`]
  }))
}

/** As JSON.stringify, with an ExactNumber written as the number it is. */
export const stringifyExact = (value: unknown, indent = 0): string => write(value, indent, 0) ?? 'null'

export const formatExact = (text: string): string => stringifyExact(parseExact(text), 2)

const numbersIn = (text: string): string[] =>
  (text.match(JSON_TOKEN) ?? []).filter((token) => !token.startsWith('"'))

/** Whether parsing this in a browser would change how one of its numbers reads. */
export const hasLongNumber = (text: string): boolean => numbersIn(text).some((token) => !keepsSpelling(token))

const I64_MIN = -(2n ** 63n)
const U64_MAX = 2n ** 64n - 1n
/** Every decimal of this many significant digits comes back from a 64-bit float as the same value. */
const FLOAT_DIGITS = 15
const SMALLEST_NORMAL = 2.2250738585072014e-308

function serverKeeps(token: string): boolean {
  if (/^-?\d+$/.test(token)) {
    const whole = BigInt(token)
    return whole >= I64_MIN && whole <= U64_MAX
  }
  const digits = token.replace(/[eE].*$/, '').replace(/[-.]/g, '').replace(/^0+/, '')
  // Nothing but zeros is zero, at any exponent. Below a normal float the digits run out; past the largest, it refuses.
  if (digits === '') return true
  const size = Math.abs(Number(token))
  return digits.length <= FLOAT_DIGITS && size >= SMALLEST_NORMAL && size !== Infinity
}

/**
 * Whether the Rust side would hold every number here as written: an event's payload is a serde_json Value
 * there, with no arbitrary precision, so a whole number is exact from i64's floor to u64's ceiling and
 * anything else is a 64-bit float. exactJson.boundary.json is the table.
 */
export const numbersServerChanges = (text: string): string[] => numbersIn(text).filter((token) => !serverKeeps(token))

export const serverKeepsNumbers = (text: string): boolean => numbersServerChanges(text).length === 0
