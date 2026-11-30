// The workbench's theme is Penguin's own: the container carries Penguin's theme as its `data-theme`, so the palettes
// in src/index.css (light, dark, penguin) colour every module the same way.
// The mode (light or dark) only sets the native controls' color-scheme: dark is dark, every other theme light.
import type { CSSProperties } from 'react'

import { isAppTheme, type AppTheme } from '@/lib/theme'

export type EffectiveTheme = 'light' | 'dark'

/** Penguin's theme decides the mode: `dark` is dark; `light` and every mascot theme are light. */
export function workbenchThemeFor(appTheme: string | null | undefined): EffectiveTheme {
  return appTheme === 'dark' ? 'dark' : 'light'
}

/** A theme this build knows, or `light`. */
export function workbenchTheme(appTheme: string | null | undefined): AppTheme {
  return appTheme != null && isAppTheme(appTheme) ? appTheme : 'light'
}

/** What the workbench container carries: Penguin's theme, and its mode for native controls. */
export function workbenchThemeAttributes(appTheme: string | null | undefined): { 'data-theme': AppTheme; style: CSSProperties } {
  const theme = workbenchTheme(appTheme)
  return { 'data-theme': theme, style: { colorScheme: workbenchThemeFor(theme) } }
}

/** For what renders outside React's tree of the shell (a crash page): the theme Penguin set on the document. */
export const currentWorkbenchTheme = (): AppTheme =>
  workbenchTheme(typeof document === 'undefined' ? null : document.documentElement.getAttribute('data-theme'))
