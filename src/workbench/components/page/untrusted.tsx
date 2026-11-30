// The one way the product shows text it did not write: message bodies, responses, activity values,
// API Docs comments. Never HTML. Invisible, bidi and look-alike characters are marked where they are,
// never removed, so what is copied is what was sent. Only http(s) addresses become links, and a link shows its
// real host. Every mark keeps the text node as it was, so find, copy and selection see the original bytes.
import type { ReactElement, ReactNode } from 'react'

import { t } from '../../lib/i18n'
import { askToLeave } from './leaveSite'

/** Unicode's Default_Ignorable_Code_Point: bidi controls and marks, zero-width and invisible format characters,
 * joiners, variation selectors, fillers, the soft hyphen, the tag block. */
const HIDDEN = /\p{Default_Ignorable_Code_Point}/u
/** Letters that look like Latin ones, from scripts mixed into a Latin word, and fullwidth forms. */
const LOOKALIKE_SCRIPT = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}]/u
const FULLWIDTH = /[！-～]/u
const WORD = /[\p{L}\p{M}\p{N}_]+/gu
const LINK = /https?:\/\/[^\s<>"'`]+/g
const PLAIN = /^[\x09\x0A\x0D\x20-\x7E]*$/

export type UntrustedPart =
  | { kind: 'text'; text: string }
  | { kind: 'hidden'; text: string; code: string }
  | { kind: 'lookalike'; text: string; code: string }
  | { kind: 'link'; text: string; href: string; host: string }

const codeOf = (char: string): string => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`

/** An address safe to open: http or https only, with the host the browser would really go to (IDN as punycode). */
export function safeLink(href: string): { href: string; host: string } | null {
  if ([...href].some((char) => HIDDEN.test(char))) return null
  try {
    const url = new URL(href)
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') return null
    return { href: url.href, host: url.host }
  } catch {
    return null
  }
}

/** One word's look-alike letters: only when Latin letters are mixed with another script's, or fullwidth. */
function markWord(word: string, out: UntrustedPart[]): void {
  const chars = [...word]
  const mixed = chars.some((char) => /\p{Script=Latin}/u.test(char) && !FULLWIDTH.test(char)) && chars.some((char) => LOOKALIKE_SCRIPT.test(char))
  for (const char of chars) {
    // Some hidden characters are marks or letters (U+034F, U+3164) and so sit inside a word.
    if (HIDDEN.test(char)) out.push({ kind: 'hidden', text: char, code: codeOf(char) })
    else if (FULLWIDTH.test(char) || (mixed && LOOKALIKE_SCRIPT.test(char))) out.push({ kind: 'lookalike', text: char, code: codeOf(char) })
    else push(out, char)
  }
}

function push(out: UntrustedPart[], text: string): void {
  const last = out.at(-1)
  if (last?.kind === 'text') last.text += text
  else out.push({ kind: 'text', text })
}

function markChars(text: string, out: UntrustedPart[]): void {
  let at = 0
  for (const match of text.matchAll(WORD)) {
    markHidden(text.slice(at, match.index), out)
    markWord(match[0], out)
    at = match.index + match[0].length
  }
  markHidden(text.slice(at), out)
}

function markHidden(text: string, out: UntrustedPart[]): void {
  for (const char of text) {
    if (HIDDEN.test(char)) out.push({ kind: 'hidden', text: char, code: codeOf(char) })
    else push(out, char)
  }
}

/** The parts of untrusted text, in order; their texts joined are the text itself. Exported for its test. */
export function untrustedParts(text: string, links = true): UntrustedPart[] {
  if (PLAIN.test(text) && !(links && text.includes('://'))) return [{ kind: 'text', text }]
  const out: UntrustedPart[] = []
  let at = 0
  for (const match of links ? text.matchAll(LINK) : []) {
    markChars(text.slice(at, match.index), out)
    const link = safeLink(match[0])
    if (link === null) markChars(match[0], out)
    else out.push({ kind: 'link', text: match[0], ...link })
    at = match.index + match[0].length
  }
  markChars(text.slice(at), out)
  return out
}

function partNode(part: UntrustedPart, key: number): ReactNode {
  switch (part.kind) {
    case 'text':
      return part.text
    case 'hidden':
      return <mark key={key} className="pg-hidden-char" data-code={part.code} title={t('kit.untrusted.hidden', { code: part.code })}>{part.text}</mark>
    case 'lookalike':
      return <mark key={key} className="pg-lookalike" title={t('kit.untrusted.lookalike', { code: part.code })}>{part.text}</mark>
    case 'link':
      // No href: a browser's own "open in new tab" would go round the dialog. Leaving asks first.
      return <button key={key} type="button" className="pg-outbound" data-host={part.host} title={t('kit.untrusted.link', { host: part.host })} onClick={() => askToLeave(part.href)}>{part.text}</button>
  }
}

/** Untrusted text as nodes, for a place that styles its own pieces (a highlighted token, a masked body). */
export function untrustedNodes(text: string, links = true): ReactNode {
  const parts = untrustedParts(text, links)
  return parts.length === 1 && parts[0]!.kind === 'text' ? text : parts.map(partNode)
}

/** Untrusted text, isolated from the trusted words around it. */
export function UntrustedText(props: { text: string; className?: string; /** false: an address stays text (the leave dialog). */ links?: boolean }): ReactElement {
  return <bdi className={props.className}>{untrustedNodes(props.text, props.links)}</bdi>
}
