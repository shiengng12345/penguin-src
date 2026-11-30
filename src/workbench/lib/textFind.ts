// Find in a text, the way an editor's find bar does: every occurrence, left to right, never two that overlap,
// optionally matching case and whole words only. One Unicode regular expression does it, so the offsets are always
// into the text as given (lower-casing first would shift them for letters like İ) and word edges are judged on
// whole code points (a letter outside the Basic Multilingual Plane is one character, not two halves).

export interface FindOptions {
  matchCase: boolean
  wholeWord: boolean
}

/** More than this many and the count says so instead of growing: a find never stalls on a huge body. */
export const MAX_FIND_MATCHES = 10_000

const WORD = '[\\p{L}\\p{N}_]'
const WORD_AT_EDGE = new RegExp(`^${WORD}`, 'u')
const WORD_AT_END = new RegExp(`${WORD}$`, 'u')

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Each match as [start, end): non-overlapping, at most MAX_FIND_MATCHES. */
export function findMatches(text: string, query: string, options: FindOptions): Array<[number, number]> {
  if (query === '') return []
  // Whole word: no word character just before or just after, where the query itself starts or ends with one.
  const before = options.wholeWord && WORD_AT_EDGE.test(query) ? `(?<!${WORD})` : ''
  const after = options.wholeWord && WORD_AT_END.test(query) ? `(?!${WORD})` : ''
  const pattern = new RegExp(`${before}${escape(query)}${after}`, options.matchCase ? 'gu' : 'giu')
  const found: Array<[number, number]> = []
  for (const match of text.matchAll(pattern)) {
    found.push([match.index, match.index + match[0].length])
    if (found.length >= MAX_FIND_MATCHES) break
  }
  return found
}

/** The one expression findAnyMatches looks with, built once to test many texts (text.search(pattern) >= 0 says
 *  whether a text holds any of them); null without a term. */
export function anyPattern(terms: readonly string[], options: FindOptions): RegExp | null {
  const kept = [...new Set(terms)].filter((term) => term !== '').sort((a, b) => b.length - a.length)
  if (kept.length === 0) return null
  const one = (term: string): string =>
    `${options.wholeWord && WORD_AT_EDGE.test(term) ? `(?<!${WORD})` : ''}${escape(term)}${options.wholeWord && WORD_AT_END.test(term) ? `(?!${WORD})` : ''}`
  return new RegExp(kept.map(one).join('|'), options.matchCase ? 'gu' : 'giu')
}

/** As findMatches for several terms at once (the SLS find box's phrases and AND): each occurrence of any of them, left
 *  to right, never two that overlap; where two start at one place the longer wins. Empty terms are left out. */
export function findAnyMatches(text: string, terms: readonly string[], options: FindOptions): Array<[number, number]> {
  const pattern = anyPattern(terms, options)
  if (pattern === null) return []
  const found: Array<[number, number]> = []
  for (const match of text.matchAll(pattern)) {
    found.push([match.index, match.index + match[0].length])
    if (found.length >= MAX_FIND_MATCHES) break
  }
  return found
}
