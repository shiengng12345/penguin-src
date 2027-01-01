// What a bar pinned (`sticky`) at the top of a scrolling page owes that page (owner 2026-12-06: a search or filter bar
// stays in sight while its page scrolls). One hook, on every such bar.
// Never as scroll padding on the page (12-07): a browser takes the padded strip for out of sight, so the cursor in the
// bar's own box (a click, ⌘F, every key typed) scrolled the page to bring it out from under the bar.
import { useCallback, useLayoutEffect, useRef, type RefCallback } from 'react'

/** The box `bar` is pinned in, or null when it is not pinned. A sticky box with a `top` sticks inside the nearest box
 *  above it that clips its overflow, and stays in sight only when that box is one the reader scrolls: a card that hides
 *  its overflow, between a bar and its page, unpins the bar (such a card clips: `overflow: clip`). */
export function pinnedIn(bar: HTMLElement): HTMLElement | null {
  const look = getComputedStyle(bar)
  if (look.position !== 'sticky' || look.top === 'auto') return null
  let box = bar.parentElement
  while (box && /^(visible|clip)$/.test(getComputedStyle(box).overflowY)) box = box.parentElement
  return box && /auto|scroll/.test(getComputedStyle(box).overflowY) ? box : null
}

/** On what the page scrolls into view (a jump's target, a find's match): it stops below the pinned bars, not under
 *  them (`--pg-reach`, which usePinned writes on the page). */
export const BELOW_PINS = 'scroll-mt-[var(--pg-reach,0px)]'

const px = (length: string): number => parseFloat(length) || 0

const bars = new Set<HTMLElement>()
let told = new Set<HTMLElement>()
let watch: ResizeObserver | null = null
let frame = 0

/** Tells each scroll box what its pinned bars cover: `--pg-reach` (how far down they reach, for BELOW_PINS),
 *  `--pg-pinned` (the `top` that sits right under them, for another sticky box) and `--pg-under` (the height in sight
 *  under them). */
function tell(): void {
  const pinned = new Map<HTMLElement, number>()
  for (const bar of bars) {
    // A bar pinned only in some layouts (narrow, a tall window) counts while it is.
    const box = pinnedIn(bar)
    // A sticky box's computed top is the height pinned above it.
    if (box) pinned.set(box, Math.max(pinned.get(box) ?? 0, px(getComputedStyle(bar).top) + bar.offsetHeight))
  }
  for (const box of told) {
    if (pinned.has(box)) continue
    watch?.unobserve(box)
    for (const name of ['--pg-reach', '--pg-pinned', '--pg-under']) box.style.removeProperty(name)
  }
  for (const [box, foot] of pinned) {
    // Its own height changes what is in sight under the bars.
    if (!told.has(box)) watch?.observe(box)
    // Sticky insets by the box's top padding: the bars sit that much lower.
    const reach = px(getComputedStyle(box).paddingTop) + foot
    // Written only when it changed: the page's whole content would otherwise be styled again.
    for (const [name, length] of [['--pg-pinned', foot], ['--pg-reach', reach], ['--pg-under', box.clientHeight - reach]] as const) {
      const value = `${length}px` // i18n-ignore: a length, not words
      if (box.style.getPropertyValue(name) !== value) box.style.setProperty(name, value)
    }
  }
  told = new Set(pinned.keys())
}

/** On the next frame, once for all that asked. After a resize: writing a size inside the observer's own round would
 *  have it report a loop. */
const tellSoon = (): void => {
  cancelAnimationFrame(frame)
  frame = requestAnimationFrame(tell)
}

/** Keyboard focus that lands under a page's pinned bars comes out below them (WebKit ignores a scroll margin when
 *  focus moves). Not the bars' own controls, and not a dialog over the page: neither scrolls with it. */
function keepBelow(event: FocusEvent): void {
  const el = event.target
  if (!(el instanceof HTMLElement) || !el.matches(':focus-visible')) return
  for (const bar of bars) if (bar.contains(el)) return
  const over = el.closest('[role="dialog"], dialog')
  for (const box of told) {
    if (!box.contains(el) || (over && over !== box && box.contains(over))) continue
    const top = box.getBoundingClientRect().top + box.clientTop
    const at = el.getBoundingClientRect()
    // Wholly above the page's top, the browser brings it into view itself, to the middle.
    const hidden = top + px(box.style.getPropertyValue('--pg-reach')) - at.top
    if (hidden > 0 && at.bottom > top) box.scrollTop -= hidden
  }
}

const same = (one: unknown[], two: unknown[]): boolean => one.length === two.length && one.every((x, i) => Object.is(x, two[i]))

/** Where `bar` is, down from the top of the page it is pinned in (`at`), and where that page holds it once scrolled
 *  past it (`held`). */
function placeOf(bar: HTMLElement, box: HTMLElement): { at: number; held: number } {
  const top = box.getBoundingClientRect().top + box.clientTop
  return { at: bar.getBoundingClientRect().top - top, held: px(getComputedStyle(box).paddingTop) + px(getComputedStyle(bar).top) }
}

type Place = { at: number; pinned: boolean }

/** Where a pinned bar is before a change reaches the page. */
function snapshot(bar: HTMLElement | null): Place | null {
  const box = bar && pinnedIn(bar)
  if (!bar || !box) return null
  const { at, held } = placeOf(bar, box)
  return { at, pinned: at <= held + 1 }
}

/** After a change of what `bar` searches, filters or switches. The bar stays where it was on screen: laying the change
 *  out can move the page under it (WebKit took the page back to its top when a key typed in the structure report's
 *  filter changed the list). Pinned, the start of what follows it comes back right under it: a filtered list is read
 *  from its first row, another view from its top; nothing moves when that start is already in sight. `again`: once
 *  more if the page was too short to scroll back (see below). */
function settle(bar: HTMLElement | null, was: Place | null, again = true): void {
  // What follows it is what is drawn after it: a layout can hide the next box (Agent 任务's findings: the table wide,
  // cards narrow).
  let below = bar?.nextElementSibling
  while (below && !below.getClientRects().length) below = below.nextElementSibling
  const box = bar && pinnedIn(bar)
  // Not pinned in this layout, or nothing drawn after it (a pane out of sight): nothing to bring back.
  if (!bar || !box || !below) return
  const { at, held } = placeOf(bar, box)
  // Pinned before: back where the page holds it. Not pinned: back the same way down the page.
  const back = was ? (was.pinned ? Math.max(0, at - held) : at - was.at) : 0
  if (Math.abs(back) > 1) {
    const want = box.scrollTop + back
    box.scrollTop = want
    // Cut short: the page is laid out short for a moment (the Argo map keeps its height for its cards' slide only a
    // render later, and its status filter took the page to its top). Once more after that render, before any paint.
    if (again && box.scrollTop < want - 1) {
      queueMicrotask(() => settle(bar, was, false))
      return
    }
  }
  const now = placeOf(bar, box)
  // Lower than where it is held, it is still where it was laid out, and so is what follows it.
  if (now.at > now.held + 1) return
  // From where it is held, not where it is: a list grown short pushes its pinned bar up with the end of its column.
  const foot = bar.getBoundingClientRect().bottom + now.held - now.at
  const hidden = foot - below.getBoundingClientRect().top
  if (hidden > 0) box.scrollTop -= hidden
}

/** The ref of a bar pinned at the top of the page it scrolls in. The page is told what its pinned bars cover (see
 *  `tell`). `changes`: what the bar searches, filters or switches by; when one changes, see `settle`. */
export function usePinned<T extends HTMLElement>(...changes: unknown[]): RefCallback<T> {
  const at = useRef<T | null>(null)
  const seen = useRef(changes)
  // Read while rendering the change, before it reaches the page: by the effect, the page may have moved.
  const was = same(seen.current, changes) ? null : snapshot(at.current)
  useLayoutEffect(() => {
    // A render may have pinned or unpinned the bar without resizing it (a class, a filter that came or went).
    tellSoon()
    const before = seen.current
    seen.current = changes
    if (!same(before, changes)) settle(at.current, was)
  })
  return useCallback((bar: T | null) => {
    at.current = bar
    if (!bar) return
    if (watch === null && typeof ResizeObserver !== 'undefined') watch = new ResizeObserver(tellSoon)
    // Added once (the same listener again is ignored).
    document.addEventListener('focusin', keepBelow, true)
    // What is inside the bar is never kept below it.
    bar.style.setProperty('--pg-reach', '0px')
    bars.add(bar)
    watch?.observe(bar)
    tell()
    return () => {
      at.current = null
      bars.delete(bar)
      watch?.unobserve(bar)
      tell()
    }
  }, [])
}
