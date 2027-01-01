// For a test that asks whether a bar is pinned. jsdom loads no stylesheet, so the test page is given the few rules
// that decide it, as the app's CSS has them: Tailwind's utilities for position, top and overflow, the CSS files that
// pin a bar by a class of their own, and a page that scrolls around whatever the test renders (as the app's does).
import { readFileSync } from 'node:fs'
import { expect, onTestFinished } from 'vitest'

import { pinnedIn } from '@/workbench/components/page/pinned'

const UTILITIES = `
  body > div { overflow-y: auto }
  .sticky { position: sticky }
  .top-0 { top: 0px }
  .-top-4 { top: -16px }
  .overflow-hidden { overflow-x: hidden; overflow-y: hidden }
  .overflow-clip { overflow-x: clip; overflow-y: clip }
  .overflow-auto { overflow-x: auto; overflow-y: auto }
  .overflow-y-auto { overflow-y: auto }
  .py-6 { padding-top: 24px; padding-bottom: 24px }
`
// jsdom skips @media: what `max-md:` gives a window under 768 wide.
const NARROW = `
  .max-md\\:sticky { position: sticky }
  .max-md\\:top-0 { top: 0px }
  .max-md\\:overflow-y-auto { overflow-y: auto }
  .max-md\\:overflow-visible { overflow-x: visible; overflow-y: visible }
`

/** Before rendering: the page's look for this test. `narrow`: a window under 768 wide. `css`: the app's own CSS files
 *  (from src/) whose classes pin a bar. */
export function pinLook(options: { narrow?: boolean; css?: readonly string[] } = {}): void {
  const style = document.createElement('style')
  // jsdom skips @layer too: a file written inside one has its rules taken out of it (the layer's own braces go).
  const files = (options.css ?? []).map((file) => readFileSync(`src/${file}`, 'utf8').replace(/^@layer [\w-]+ \{$([\s\S]*?)^\}$/m, '$1'))
  style.textContent = [UTILITIES, options.narrow ? NARROW : '', ...files].join('\n')
  document.head.append(style)
  onTestFinished(() => style.remove())
}

/** `bar` is pinned in `box`: sticky with a top, no box between them hides its overflow, and the box has been told what
 *  its pinned bars cover (usePinned is on the bar). And no scroll padding at the box's top, written on it or by a
 *  stylesheet (12-07): a browser takes the padded strip for out of sight, and scrolled the page to bring the bar's own
 *  box out from under the bar as it was clicked or typed in. */
export function expectPinnedIn(bar: HTMLElement, box: HTMLElement | null): void {
  expect(box).not.toBeNull()
  expect(pinnedIn(bar)).toBe(box)
  expect(box!.style.getPropertyValue('--pg-reach')).toMatch(/^-?[\d.]+px$/)
  const look = getComputedStyle(box!)
  for (const name of ['scroll-padding', 'scroll-padding-top', 'scroll-padding-block', 'scroll-padding-block-start']) expect(look.getPropertyValue(name), name).toMatch(/^(|auto|0px)$/)
}
