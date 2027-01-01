// The CSS contract that lets the workbench frame and Penguin's legacy modules share one stylesheet: the layer order
// first, workbench values only inside the workbench, nothing of the workbench reaching into a legacy module, and
// everything a legacy module inherits put back to what Penguin's own root gave it.
import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string): string => readFileSync(path, 'utf8')
const uncommented = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '')
const flat = (value: string): string => value.replace(/\s+/g, ' ').trim()

/** `--name: value;` pairs of the first block that `opener` starts. */
function block(css: string, opener: string): Map<string, string> {
  const text = uncommented(css)
  const start = text.indexOf(opener)
  expect(start, opener).toBeGreaterThan(-1)
  const body = text.slice(text.indexOf('{', start) + 1, text.indexOf('}', start))
  return new Map([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1]!, flat(match[2]!)]))
}

/** Every innermost rule: its selectors (split at top-level commas) and its body. */
function rules(css: string): Array<{ selectors: string[]; body: string }> {
  const text = uncommented(css).replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '')
  return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map((match) => ({ selector: flat(match[1]!.replace(/^[\s\S]*;/, '')), body: match[2]! }))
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
      selectors.push(current.trim())
      return { selectors, body }
    })
}

const WORKBENCH_CSS = ['src/workbench/features/workbench/workbench.css', 'src/workbench/components/page/tokens.css', 'src/workbench/components/page/page.css', 'src/workbench/components/page/motion.css', 'src/workbench/components/page/layered.css']
const TAILWIND = read('node_modules/tailwindcss/theme.css')
const INDEX = read('src/index.css')
const LEGACY = read('src/workbench/shell/legacy.css')

describe('the entry stylesheet', () => {
  it('names the layer order before anything else (fix A)', () => {
    expect(uncommented(INDEX).trim().startsWith('@layer properties, legacy, theme, base, components, utilities;')).toBe(true)
  })

  it('keeps Penguin\'s border colour in the base layer, so border utilities win (fix B)', () => {
    const text = uncommented(INDEX)
    expect(text).toMatch(/@layer base \{\s*\* \{\s*border-color: var\(--color-border\);\s*\}\s*\}/)
    expect(text.replace(/@layer base \{\s*\* \{[^}]*\}\s*\}/, '')).not.toMatch(/(^|\})\s*\* \{/)
  })

  it('loads the workbench and the legacy wrapper once, through Tailwind\'s one entry', () => {
    for (const file of ['./workbench/features/workbench/workbench.css', './workbench/components/page/page.css', './workbench/components/page/motion.css', './workbench/shell/legacy.css']) expect(INDEX).toContain(`@import "${file}";`)
    for (const file of WORKBENCH_CSS) expect(read(file), file).not.toMatch(/@import ["']tailwindcss/)
  })
})

describe('workbench values stay in the workbench (fix C)', () => {
  it('registers only new keys globally: no text, font or Penguin colour key in a workbench @theme', () => {
    for (const file of WORKBENCH_CSS) {
      for (const match of uncommented(read(file)).matchAll(/@theme[^{]*\{([^}]*)\}/g)) {
        const keys = [...match[1]!.matchAll(/(--[\w-]+)\s*:/g)].map((key) => key[1]!)
        for (const key of keys) expect(/^--(radius-(tiny|tip|control|card|round|popup|rail|icon)|spacing-client-[\w-]+|color-primary-on-dark)$/.test(key), `${file}: ${key}`).toBe(true)
      }
    }
  })

  it('sets the new look\'s type scale (body 13.5) and the system font on the workbench container', () => {
    const scoped = block(read('src/workbench/components/page/tokens.css'), '\n.pg-workbench {')
    expect(scoped.get('--text-sm')).toBe('0.84375rem')
    expect(scoped.get('--font-sans')).toBe("-apple-system, 'SF Pro Text', 'PingFang SC', 'Helvetica Neue', sans-serif")
    expect(scoped.get('--font-mono')?.startsWith("'SF Mono', Menlo")).toBe(true)
  })

  it('writes no element style on :root (fix E)', () => {
    for (const { selectors, body } of rules(read('src/workbench/components/page/tokens.css'))) {
      if (!selectors.includes(':root')) continue
      expect(body.replace(/--[\w-]+\s*:[^;]+;/g, '').trim(), selectors.join(', ')).toBe('')
    }
  })
})

describe('nothing of the workbench reaches into a legacy module (fixes D, E)', () => {
  /** A stylesheet's rules that reach past the workbench, or into a legacy module. */
  function scopeProblems(file: string, css: string): string[] {
    const wrong: string[] = []
    for (const { selectors, body } of rules(css)) {
      const onlyVariables = body.replace(/--[\w-]+\s*:[^;]+;/g, '').trim() === ''
      for (const selector of selectors) {
        if (/^(from|to|\d+%)$/.test(selector)) continue
        const ownClass = /\.pg-[\w-]+|::highlight\(pg-/.test(selector)
        if (!ownClass && !onlyVariables) wrong.push(`${file}: ${selector} (not scoped)`)
        // `.pg-workbench <something that is not a workbench class>`: a legacy module could match it.
        const descendant = /\.pg-workbench(?:\.pg-workbench)?(?:\[[^\]]*\])?\s+(?!\.pg-)/.test(selector) || /^:is\(\.pg-card, \.pg-workbench /.test(selector)
        if (descendant && !selector.includes('penguin-legacy')) wrong.push(`${file}: ${selector} (reaches into legacy)`)
      }
    }
    return wrong
  }

  it('every element rule is scoped to the workbench, and every descendant rule stops at .penguin-legacy', () => {
    const counted = WORKBENCH_CSS.reduce((total, file) => total + rules(read(file)).length, 0)
    expect(counted).toBeGreaterThan(60)
    expect(WORKBENCH_CSS.flatMap((file) => scopeProblems(file, read(file)))).toEqual([])
  })

  it('that check catches a global element rule and a descendant rule without the stop', () => {
    expect(scopeProblems('a.css', 'table th { text-align: center; }')).toEqual(['a.css: table th (not scoped)'])
    expect(scopeProblems('a.css', '@layer base { .pg-workbench button { cursor: pointer; } }')).toEqual(['a.css: .pg-workbench button (reaches into legacy)'])
    expect(scopeProblems('a.css', '.pg-workbench :is(a, b):not(.penguin-legacy *) { color: red; }')).toEqual([])
    expect(scopeProblems('a.css', ':root { --pg-x: 1px; }')).toEqual([])
    expect(scopeProblems('a.css', ':root { background: red; }')).toEqual(['a.css: :root (not scoped)'])
  })

  it('the frame resets what <html> gave every page: line-height and the rest (fix D)', () => {
    const frame = uncommented(read('src/workbench/features/workbench/workbench.css')).match(/\n\.pg-workbench \{([^}]*)\}/g)?.at(-1) ?? ''
    expect(frame).toContain('line-height: normal;')
    expect(frame).toContain('font-family: var(--font-sans);')
    // Body 13.5 (ui-premium RULES.md): no frame element falls back to the browser's 16 (REVIEW-1 #1).
    expect(frame).toContain('font-size: 13.5px;')
  })
})

describe('a legacy module looks as it did', () => {
  it('gets Tailwind\'s own font and type scale back', () => {
    const legacy = block(LEGACY, '.penguin-legacy {')
    for (const key of ['--font-sans', '--font-mono', '--text-sm', '--text-sm--line-height', '--text-base', '--text-base--line-height', '--text-lg', '--text-lg--line-height', '--text-xl', '--text-xl--line-height']) {
      const tailwind = TAILWIND.match(new RegExp(`\\n\\s*${key}:([^;]+);`))?.[1]
      expect(tailwind, key).toBeDefined()
      expect(legacy.get(key), key).toBe(flat(tailwind!))
    }
  })

  it('gets <html> and <body>\'s inherited values back', () => {
    const body = uncommented(LEGACY).match(/\.penguin-legacy \{([^}]*)\}/)![1]!
    expect(body).toContain('line-height: 1.5;')
    expect(body).toContain('font-size: 1rem;')
    expect(body).toContain('font-family: system-ui, -apple-system, sans-serif;')
    expect(uncommented(INDEX)).toMatch(/body \{[^}]*font-family: system-ui, -apple-system, sans-serif;/)
    expect(body).toContain('color: var(--color-foreground);')
    // The frame states its color-scheme on the container; Penguin's root never set one.
    expect(body).toContain('color-scheme: normal;')
    expect(uncommented(INDEX)).not.toMatch(/color-scheme/)
  })

  it('in dark, states Penguin\'s dark palette and dark JSON colours again, exactly as index.css has them', () => {
    const penguinDark = block(INDEX, '@theme {')
    const indexSyntax = block(INDEX, '\n[data-theme="dark"] {')
    const legacyDark = block(LEGACY, '.penguin-legacy[data-theme="dark"] {')
    for (const [key, value] of penguinDark) if (key.startsWith('--color-')) expect(legacyDark.get(key), key).toBe(value)
    // The block also matches the dark workbench container: `initial` here would wipe the new dark JSON colours.
    for (const key of ['--syntax-property', '--syntax-string', '--syntax-number', '--syntax-bool', '--syntax-null', '--syntax-punct']) {
      expect(indexSyntax.get(key), key).toMatch(/^#[0-9A-F]{6}$/)
      expect(legacyDark.get(key), key).toBe(indexSyntax.get(key))
    }
    expect(legacyDark.get('--syntax-property')).toBe('#7AA7FF')
  })

  it('every other Penguin theme has its own [data-theme] rule the wrapper matches', () => {
    for (const theme of ['light', 'penguin']) expect(INDEX, theme).toContain(`[data-theme="${theme}"] {`)
  })
})

describe('fonts', () => {
  it('Geist and Geist Mono are bundled where tokens.css loads them', () => {
    const tokens = read('src/workbench/components/page/tokens.css')
    for (const file of ['Geist-Variable.woff2', 'GeistMono-Variable.woff2']) {
      expect(tokens).toContain(`url('/fonts/${file}')`)
      expect(existsSync(`public/fonts/${file}`), file).toBe(true)
    }
  })
})

describe('the tooltip', () => {
  it('keeps its line breaks', () => {
    const rule = rules(read('src/workbench/components/page/page.css')).find(({ selectors }) => selectors.includes('.pg-tooltip'))
    expect(rule?.body).toContain('white-space: pre-line;')
  })
})
