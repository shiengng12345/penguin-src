// The Add Pulsar stylesheet keeps the workbench's house rules, which the shared guards do not scan it for: every
// selector carries a .pg- class, every radius is a token, and every motion is inside the no-preference block.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(`${__dirname}/pulsarConnect.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

/** Where the block that starts at `at` ends, braces balanced. */
function close(text: string, at: number): number {
  let depth = 0
  for (let i = text.indexOf('{', at); i < text.length; i += 1) {
    if (text[i] === '{') depth += 1
    if (text[i] === '}' && --depth === 0) return i
  }
  return text.length - 1
}

/** The text with every block that `opener` starts taken out. */
function without(text: string, opener: string): string {
  let out = text
  for (let at = out.indexOf(opener); at >= 0; at = out.indexOf(opener)) out = out.slice(0, at) + out.slice(close(out, at) + 1)
  return out
}

/** What is inside the first block that `opener` starts; empty when there is none. */
function inside(text: string, opener: string): string {
  const at = text.indexOf(opener)
  return at < 0 ? '' : text.slice(text.indexOf('{', at) + 1, close(text, at))
}

/** Every innermost rule's selectors (split at top-level commas) and body; keyframes left out. */
function rules(text: string): Array<{ selectors: string[]; body: string }> {
  return [...without(text, '@keyframes').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map((match) => ({ selector: match[1]!.replace(/^[\s\S]*;/, '').trim(), body: match[2]! }))
    .filter(({ selector }) => selector !== '' && !selector.startsWith('@'))
    .map(({ selector, body }) => {
      const selectors: string[] = []
      let depth = 0
      let current = ''
      for (const char of selector) {
        if (char === '(') depth += 1
        if (char === ')') depth -= 1
        if (char === ',' && depth === 0) { selectors.push(current.trim()); current = '' } else current += char
      }
      return { selectors: [...selectors, current.trim()], body }
    })
}

describe('the Add Pulsar stylesheet', () => {
  it('scopes every selector under a .pg- class', () => {
    const all = rules(css)
    expect(all.length).toBeGreaterThan(100)
    for (const { selectors } of all) for (const selector of selectors) expect(selector, selector).toMatch(/\.pg-/)
  })

  it('takes every corner radius from the tokens', () => {
    for (const [, value] of css.matchAll(/border-radius\s*:\s*([^;}]+)/g)) {
      const parts = value!.replace(/!important/, '').trim().split(/\s+/)
      for (const part of parts) expect(part, value).toMatch(/^(0|var\(--radius-(tiny|tip|control|card|round)\))$/)
    }
  })

  it('what a test checks shows beside a wide stage only; under 1300 px what to do sits in the page, never over the picture; 621–767 px has compact rows', () => {
    // Every display the box of what a test checks gets: none, except where it fits beside the stage. (Under the steps it
    // sat above the form in one column and pushed every field down as an address was typed: review, 2026-11-28.)
    const plan = (text: string): string[] => rules(text)
      .filter(({ selectors, body }) => selectors.some((selector) => /\.pc-(plan|panel)(\.[\w-]+)*$/.test(selector)) && /display\s*:/.test(body))
      .map(({ body }) => /display\s*:\s*([^;]+)/.exec(body)![1]!.trim())
    expect(plan(without(css, '@media (min-width: 1300px)'))).toEqual(['none'])
    expect(plan(inside(css, '@media (min-width: 1300px)'))).toEqual(['block'])
    expect(rules(inside(css, '@media (max-width: 1299px)')).filter(({ body }) => /position:\s*absolute/.test(body))).toEqual([])
    // The owner's choice (2026-11-27): the address and token rows keep 12.5 px text there, not the 16 px touch rows.
    expect(inside(css, '@media (min-width: 621px) and (max-width: 767px)')).toMatch(/\.pc-grow[^{]*\{[^}]*font-size:\s*12\.5px/)
  })

  it('moves only when motion is welcome: every transition, animation and keyframe is in the no-preference block', () => {
    expect(css).toContain('@media (prefers-reduced-motion: no-preference)')
    const still = without(css, '@media (prefers-reduced-motion: no-preference)')
    expect(still).not.toMatch(/(^|[\s;{])(animation|transition)(-[a-z-]+)?\s*:/)
    expect(still).not.toContain('@keyframes')
  })
})
