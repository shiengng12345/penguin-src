import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { currentWorkbenchTheme, workbenchTheme, workbenchThemeAttributes, workbenchThemeFor } from './theme'
import { THEMES } from '@/lib/theme'

const uncommented = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '')
const INDEX = uncommented(readFileSync('src/index.css', 'utf8'))
const WORKBENCH_CSS = ['src/workbench/features/workbench/workbench.css', 'src/workbench/components/page/tokens.css', 'src/workbench/components/page/page.css']
// The colours Penguin's palettes set: the workbench must take every one of them from index.css, never set its own.
const PALETTE_KEYS = [...new Set([...INDEX.matchAll(/(--color-[\w-]+)\s*:/g)].map((match) => match[1]!))]

describe('the workbench theme is Penguin\'s own', () => {
  it('the container carries Penguin\'s theme, so every palette in index.css applies to it', () => {
    for (const theme of THEMES) {
      const attributes = workbenchThemeAttributes(theme.id)
      expect(attributes['data-theme']).toBe(theme.id)
      expect(attributes.style).toEqual({ colorScheme: theme.id === 'dark' ? 'dark' : 'light' })
      if (theme.id !== 'dark') expect(INDEX, theme.id).toContain(`[data-theme="${theme.id}"] {`)
    }
  })

  it('an unknown or missing theme is light', () => {
    expect(workbenchTheme('nonsense')).toBe('light')
    expect(workbenchTheme(null)).toBe('light')
    expect(workbenchThemeAttributes(undefined)['data-theme']).toBe('light')
  })

  it('Penguin\'s dark is dark; light and every mascot theme are light', () => {
    for (const theme of THEMES) expect(workbenchThemeFor(theme.id), theme.id).toBe(theme.id === 'dark' ? 'dark' : 'light')
    expect(workbenchThemeFor(null)).toBe('light')
  })

  it('no workbench stylesheet sets a palette colour: picking a theme recolours every module', () => {
    expect(PALETTE_KEYS).toEqual(expect.arrayContaining(['--color-primary', '--color-background', '--color-foreground', '--color-border', '--color-success']))
    for (const file of WORKBENCH_CSS) {
      const css = uncommented(readFileSync(file, 'utf8'))
      for (const key of PALETTE_KEYS) expect(css, `${file} sets ${key}`).not.toMatch(new RegExp(`${key}\\s*:`))
    }
  })

  it('the light themes share one JSON palette, dark has its own rule with the rules table\'s dark values', () => {
    const rules = [...INDEX.matchAll(/((?:\[data-theme="[\w-]+"\],?\s*)+)\{(\s*--syntax-property[^}]*)\}/g)]
    expect(rules).toHaveLength(2)
    const [light, dark] = rules
    for (const theme of THEMES.filter((one) => one.id !== 'dark')) expect(light![1], theme.id).toContain(`[data-theme="${theme.id}"]`)
    expect(light![1]).not.toContain('[data-theme="dark"]')
    expect(light![2]).toMatch(/--syntax-property: #2B59C3;[\s\S]*--syntax-string: #0A7D6C;[\s\S]*--syntax-number: #8A3FFC;[\s\S]*--syntax-bool: #8A3FFC;/)
    expect(dark![1].trim()).toBe('[data-theme="dark"]')
    expect(dark![2]).toMatch(/--syntax-property: #7AA7FF;[\s\S]*--syntax-string: #5FCFB4;[\s\S]*--syntax-number: #C3A6FF;[\s\S]*--syntax-bool: #C3A6FF;/)
  })

  it('a crash page outside the shell reads the theme Penguin set on the document', () => {
    const before = document.documentElement.getAttribute('data-theme')
    document.documentElement.setAttribute('data-theme', 'penguin')
    expect(currentWorkbenchTheme()).toBe('penguin')
    // A removed theme is not one any more.
    document.documentElement.setAttribute('data-theme', 'hamster')
    expect(currentWorkbenchTheme()).toBe('light')
    document.documentElement.setAttribute('data-theme', 'gone')
    expect(currentWorkbenchTheme()).toBe('light')
    if (before === null) document.documentElement.removeAttribute('data-theme')
    else document.documentElement.setAttribute('data-theme', before)
  })
})
