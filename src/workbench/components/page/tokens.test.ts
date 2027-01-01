// The new look's tokens (ui-premium/RULES.md, 12-30), read from the stylesheets as text: every colour of the rules
// table is there for light and dark, data pages lose their shadow and dotted canvas, popups and the selected block move
// at the table's speeds.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const uncommented = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '')
const read = (path: string): string => uncommented(readFileSync(path, 'utf8'))
const INDEX = read('src/index.css')
const TOKENS = read('src/workbench/components/page/tokens.css')
const LAYERED = read('src/workbench/components/page/layered.css')
const MOTION = read('src/workbench/components/page/motion.css')
const JSON_CSS = read('src/workbench/components/json/json.css')
const LAYERED_TSX = readFileSync('src/workbench/components/page/layered.tsx', 'utf8')

/** The body of the first rule whose selector is exactly `selector` (the text before its `{`, trimmed). */
function body(css: string, selector: string): string {
  // What stands before a rule after the last `;` (an @layer or @import line) is not part of its selector.
  const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((match) => match[1]!.replace(/^[\s\S]*;/, '').trim() === selector)
  expect(found, selector).toBeDefined()
  return found![2]!
}
const value = (rule: string, key: string): string | undefined => new RegExp(`${key}\\s*:\\s*([^;]+);`).exec(rule)?.[1]?.trim()

describe('the rules table\'s colours', () => {
  const light = body(INDEX, '[data-theme="light"]')
  const dark = /@theme \{([^}]*)\}/.exec(INDEX)![1]!
  const lightTokens = body(TOKENS, ':root, .pg-workbench')
  const darkTokens = body(TOKENS, '[data-theme="dark"]')

  it('text in three steps, the surfaces and the line, light and dark', () => {
    expect([value(light, '--color-foreground'), value(light, '--color-muted-foreground'), value(lightTokens, '--pg-ink-3')]).toEqual(['#18181B', '#63636B', '#9A9AA2'])
    expect([value(dark, '--color-foreground'), value(dark, '--color-muted-foreground'), value(darkTokens, '--pg-ink-3')]).toEqual(['#F2F2F2', '#A1A1A6', '#6E6E73'])
    expect([value(lightTokens, '--pg-side'), value(lightTokens, '--pg-main'), value(lightTokens, '--pg-sel'), value(light, '--color-border')]).toEqual(['#F7F7F8', '#FFFFFF', '#E9E9EB', '#E4E4E7'])
    expect([value(darkTokens, '--pg-side'), value(darkTokens, '--pg-main'), value(darkTokens, '--pg-sel'), value(dark, '--color-border')]).toEqual(['#161617', '#0E0E0F', '#2A2A2C', '#262628'])
    // The palette says the same: main is the page and its cards, the selected block is muted / accent.
    for (const [palette, main, sel] of [[light, '#FFFFFF', '#E9E9EB'], [dark, '#0E0E0F', '#2A2A2C']] as const) {
      for (const key of ['--color-background', '--color-card', '--color-popover']) expect(value(palette, key), key).toBe(main)
      for (const key of ['--color-muted', '--color-accent', '--color-secondary']) expect(value(palette, key), key).toBe(sel)
    }
  })

  it('environment dots: QAT, UAT, STRESS and five more for any other name', () => {
    expect(['qat', 'uat', 'stress'].map((env) => value(lightTokens, `--pg-env-${env}`))).toEqual(['#6D5BD0', '#B87405', '#1D9488'])
    expect(['qat', 'uat', 'stress'].map((env) => value(darkTokens, `--pg-env-${env}`))).toEqual(['#9A8CF0', '#E5A93C', '#2DC2B2'])
    for (const n of [0, 1, 2, 3, 4]) {
      expect(value(lightTokens, `--pg-env-p${n}`), `p${n}`).toMatch(/^#[0-9A-F]{6}$/)
      expect(value(darkTokens, `--pg-env-p${n}`), `p${n}`).toMatch(/^#[0-9A-F]{6}$/)
    }
  })

  it('states: good, not set, error, waiting', () => {
    expect([value(light, '--color-success'), value(lightTokens, '--pg-off'), value(light, '--color-destructive'), value(light, '--color-warning')]).toEqual(['#22A055', '#C4C4CA', '#D93A32', '#E07B12'])
    expect([value(dark, '--color-success'), value(darkTokens, '--pg-off'), value(dark, '--color-destructive'), value(dark, '--color-warning')]).toEqual(['#3FB950', '#4A4A4F', '#F2716B', '#F59E3B'])
    expect([value(lightTokens, '--pg-ok'), value(lightTokens, '--pg-err'), value(lightTokens, '--pg-wait')]).toEqual(['var(--color-success)', 'var(--color-destructive)', 'var(--color-warning)'])
  })

  it('the primary is ink, never orange or blue; the selection is grey', () => {
    expect([value(light, '--color-primary'), value(light, '--color-primary-foreground')]).toEqual(['#18181B', '#FFFFFF'])
    expect([value(dark, '--color-primary'), value(dark, '--color-primary-foreground')]).toEqual(['#F2F2F2', '#111111'])
    expect(value(body(INDEX, '[data-theme="penguin"]'), '--color-primary')).toBe('oklch(0.3 0.012 280)')
    expect(value(body(TOKENS, '.pg-workbench.pg-workbench'), '--sidebar-pinned')).toBe('var(--pg-sel)')
  })

  it('a hover on the side surface lies between the side and the selected block in every theme (REVIEW-1 #6)', () => {
    const grey = (hex: string): number => parseInt(hex.slice(1, 3), 16) + parseInt(hex.slice(3, 5), 16) + parseInt(hex.slice(5, 7), 16)
    for (const selector of [':root, .pg-workbench', '[data-theme="dark"]', '[data-theme="penguin"]']) {
      const rule = body(TOKENS, selector)
      const [side, hover, sel] = ['--pg-side', '--pg-hover-side', '--pg-sel'].map((key) => grey(value(rule, key)!))
      expect(Math.min(side!, sel!) <= hover! && hover! <= Math.max(side!, sel!), selector).toBe(true)
      expect(hover, selector).not.toBe(side)
    }
    expect(value(body(TOKENS, '.pg-workbench.pg-workbench'), '--sidebar-hover')).toBe('var(--pg-hover-side)')
  })

  it('dark: the side is one small step from the main, and a chosen tree row is seen on the tree (owner 2027-01-01)', () => {
    const grey = (hex: string): number => parseInt(hex.slice(1, 3), 16)
    expect(grey(value(darkTokens, '--pg-side')!) - grey(value(darkTokens, '--pg-main')!)).toBeLessThanOrEqual(8)
    const layered = body(LAYERED, '.pg-layered')
    expect([value(layered, '--pg-ly-nav'), value(layered, '--pg-ly-tree')]).toEqual([value(darkTokens, '--pg-side'), value(darkTokens, '--pg-main')])
    expect([value(layered, '--pg-ly-tree-on'), value(layered, '--pg-ly-tree-hover')]).toEqual(['var(--pg-sel)', 'var(--pg-hover)'])
  })

  it('JSON: keys, strings, numbers and true/false, light and dark, in the editor too', () => {
    expect(JSON_CSS).toMatch(/--vc-key: #7AA7FF; --vc-str: #5FCFB4; --vc-lit: #C3A6FF;/)
    expect(JSON_CSS).toMatch(/--vc-key: #2B59C3; --vc-str: #0A7D6C; --vc-lit: #8A3FFC;/)
    expect(JSON_CSS).toContain('--vc-sel: var(--pg-sel);')
  })
})

describe('data pages are flat; popups are the only shadow', () => {
  it('the canvas has no dots, cards and raised surfaces no shadow, a hover no lift', () => {
    expect(body(LAYERED, '.pg-ly-canvas')).not.toContain('radial-gradient')
    expect(body(LAYERED, '.pg-ly-sheet')).not.toContain('box-shadow')
    expect(body(LAYERED, '.pg-ly-raised')).not.toContain('box-shadow')
    expect(LAYERED).not.toMatch(/\.pg-ly-lift:hover/)
  })

  it('inside the layered look the card shadow is none, the card radius 8, and the data shadow none in every theme', () => {
    const layered = body(LAYERED, '.pg-layered')
    expect(value(layered, '--pg-shadow-card')).toBe('none')
    expect(value(layered, '--radius-card')).toBe('8px')
    expect(value(layered, '--pg-ly-shadow')).toBe('none')
    expect(value(layered, '--pg-shadow-pop')).toBe('var(--pg-shadow-popup)')
    // No theme block brings a data shadow back.
    expect([...LAYERED.matchAll(/--pg-ly-shadow\s*:\s*([^;]+);/g)].map((match) => match[1]!.trim())).toEqual(['none'])
  })

  it('a popup has its own radius and shadow; a list (the sites column) keeps the card radius', () => {
    expect(TOKENS).toMatch(/--radius-popup: 12px;/)
    expect(TOKENS).toMatch(/--radius-rail: 10px;/)
    expect(TOKENS).toMatch(/--radius-icon: 11px;/)
    expect(TOKENS).toContain('.pg-workbench :is([role="dialog"], [role="alertdialog"]):not(.penguin-legacy *) { border-radius: var(--radius-popup); }')
    expect(TOKENS).toContain(':is(.pg-card, .pg-workbench :is([role="listbox"], [role="menu"])):not(.penguin-legacy *) { border-radius: var(--radius-card); }')
    for (const rule of [body(TOKENS, ':root, .pg-workbench'), body(TOKENS, '[data-theme="dark"]'), body(TOKENS, '[data-theme="penguin"]')]) {
      expect(value(rule, '--pg-shadow-popup')).toBeDefined()
      expect(value(rule, '--pg-scrim')).toBeDefined()
    }
  })
})

describe('the frame\'s sizes', () => {
  it('Tako 76 / 208 / 300 and Avren 248 / 312, head 56 and 50, both narrower at their breakpoints', () => {
    const tako = body(TOKENS, '.pg-workbench[data-layout="tako"]')
    const avren = body(TOKENS, '.pg-workbench[data-layout="avren"]')
    expect([value(tako, '--pg-col1-w'), value(tako, '--pg-col2-w'), value(tako, '--pg-list-w'), value(tako, '--pg-head-h')]).toEqual(['76px', '208px', '300px', '56px'])
    expect([value(avren, '--pg-col1-w'), value(avren, '--pg-col2-w'), value(avren, '--pg-list-w'), value(avren, '--pg-head-h')]).toEqual(['248px', '208px', '312px', '50px'])
    expect(TOKENS).toMatch(/@media \(max-width: 1400px\) \{ \.pg-workbench\[data-layout="tako"\] \{ --pg-col1-w: 72px; --pg-col2-w: 196px; --pg-list-w: 268px; \} \}/)
    expect(TOKENS).toMatch(/@media \(max-width: 1280px\) \{ \.pg-workbench\[data-layout="avren"\] \{ --pg-col1-w: 232px; --pg-col2-w: 196px; --pg-list-w: 278px; \} \}/)
    expect(TOKENS).toMatch(/\.pg-workbench\[data-layout="tako"\] \{ --pg-col1-w: 64px; --pg-col2-w: 172px; --pg-list-w: 228px; \}/)
    expect(TOKENS).toMatch(/\.pg-workbench\[data-layout="avren"\] \{ --pg-col1-w: 196px; --pg-col2-w: 172px; --pg-list-w: 218px; \}/)
    const both = body(TOKENS, '.pg-workbench[data-layout]')
    expect([value(both, '--pg-foot-h'), value(both, '--pg-row-h'), value(both, '--pg-site-row-h')]).toEqual(['28px', '32px', '30px'])
  })
})

describe('motion at the table\'s speeds', () => {
  it('popups 0.97 → 1 in 180 ms, rows 30 ms apart, content 180 ms, on the plain curve', () => {
    expect(value(body(MOTION, ':root'), '--pg-motion-dialog')).toBe('180ms')
    expect(value(body(MOTION, ':root'), '--pg-motion-stagger')).toBe('30ms')
    expect(value(body(MOTION, ':root'), '--pg-motion-swap')).toBe('180ms')
    expect(value(body(MOTION, ':root'), '--pg-motion-ease')).toBe('cubic-bezier(0.2, 0, 0, 1)')
    expect(MOTION).toContain('@keyframes pg-rise { from { opacity: 0; transform: scale(0.97); } }')
    expect(MOTION).toContain('.pg-dialog-in { animation: pg-rise var(--pg-motion-dialog) var(--pg-motion-ease); }')
    expect(MOTION).toContain('.pg-sheet-in { animation: pg-rise var(--pg-motion-dialog) var(--pg-motion-ease); }')
  })

  it('the selected block slides 140 ms', () => {
    expect(LAYERED_TSX).toContain('export const SLIDE_MS = 140')
    expect(LAYERED_TSX).toContain("const SLIDE_EASE = 'cubic-bezier(0.2, 0, 0, 1)'")
    expect(LAYERED).toMatch(/\.pg-ly-slide \{ transition: transform 0\.14s cubic-bezier\(0\.2, 0, 0, 1\)/)
  })
})
