import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { UntrustedText, safeLink, untrustedParts } from './untrusted'

const joined = (text: string): string => untrustedParts(text).map((part) => part.text).join('')
const html = (text: string): string => renderToStaticMarkup(createElement(UntrustedText, { text }))

describe('untrusted text', () => {
  it('is never HTML: markup arrives as text', () => {
    const shown = html('<img src=x onerror=alert(1)><script>alert(2)</script>')
    expect(shown).not.toContain('<img')
    expect(shown).not.toContain('<script')
    expect(shown).toContain('&lt;img')
  })

  it('marks bidi and zero-width characters where they are and keeps every byte', () => {
    for (const text of ['ok\u202Edcba', 'a\u200Bb', 'x\u2066y\u2069z', '\uFEFFstart', 'tag\u{E0041}', 'user\u034FId', 'a\u3164b', 'user\uFE00', 'id\u{E0100}x', 'user\u180BId', 'a\u180Fb', 'x\u{1D173}y']) {
      const parts = untrustedParts(text)
      expect(parts.some((part) => part.kind === 'hidden'), text).toBe(true)
      expect(joined(text)).toBe(text)
    }
    const shown = html('if (admin\u202E) {')
    expect(shown).toContain('class="pg-hidden-char"')
    expect(shown).toContain('data-code="U+202E"')
    expect(shown.startsWith('<bdi')).toBe(true)
  })

  it('marks a look-alike letter mixed into a Latin word, and fullwidth forms, but not another script on its own', () => {
    const paypal = untrustedParts('p\u0430ypal.com')
    expect(paypal.filter((part) => part.kind === 'lookalike').map((part) => part.text)).toEqual(['\u0430'])
    expect(untrustedParts('\uFF41dmin').some((part) => part.kind === 'lookalike')).toBe(true)
    expect(untrustedParts('Привет мир').every((part) => part.kind === 'text')).toBe(true)
    expect(untrustedParts('café 中文').every((part) => part.kind === 'text')).toBe(true)
  })

  it('links only http and https, naming the real host', () => {
    expect(safeLink('javascript:alert(1)')).toBeNull()
    expect(safeLink('data:text/html,x')).toBeNull()
    expect(safeLink('https://good.example@evil.example/x')).toBeNull()
    expect(safeLink('https://evil.example:8443/x')).toEqual({ href: 'https://evil.example:8443/x', host: 'evil.example:8443' })
    expect(safeLink('https://xn--pypal-4ve.com/')?.host).toBe('xn--pypal-4ve.com')
    expect(safeLink('https://exa\u200Bmple.com')).toBeNull()
    const parts = untrustedParts('see javascript:alert(1) or https://docs.example/a?b=1 now')
    expect(parts.filter((part) => part.kind === 'link')).toEqual([{ kind: 'link', text: 'https://docs.example/a?b=1', href: 'https://docs.example/a?b=1', host: 'docs.example' }])
    expect(untrustedParts('go https://good.example@evil.example/x').some((part) => part.kind === 'link')).toBe(false)
    const shown = html('go https://evil.example:8443/x')
    expect(shown).toContain('data-host="evil.example:8443"')
    expect(shown).toContain('<button type="button" class="pg-outbound"')
    expect(shown).not.toContain('href=')
    expect(shown).not.toContain('href="javascript')
  })

  it('plain text stays one string', () => {
    expect(untrustedParts('{"a": 1}')).toEqual([{ kind: 'text', text: '{"a": 1}' }])
  })

  it('marks exactly Unicode\'s Default_Ignorable_Code_Point set, character by character', () => {
    const page = /^\p{Default_Ignorable_Code_Point}$/u
    const differ: string[] = []
    // Every plane-0 code point, plus the tag block and the supplementary variation selectors.
    const codes = [...Array.from({ length: 0x10000 }, (_, code) => code), ...Array.from({ length: 0x80 }, (_, at) => 0xe0000 + at), ...Array.from({ length: 0xf0 }, (_, at) => 0xe0100 + at)]
    for (const code of codes) {
      if (code >= 0xd800 && code <= 0xdfff) continue
      const char = String.fromCodePoint(code)
      const marked = untrustedParts(`a${char}b`).some((part) => part.kind === 'hidden')
      if (marked !== page.test(char)) differ.push(code.toString(16))
    }
    expect(differ).toEqual([])
  })
})
