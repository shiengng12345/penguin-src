// Ops' motion, one vocabulary for every pane (the classes are in components/page/motion.css, timings as tokens there):
//   rows        rise one after another when a list first shows or is replaced; a row new on a refresh (or back) pops in,
//               in turn with the others new with it; a status mark whose state changed pulses once; one that left can
//               fade out where it stood (useLeaving), and what the layout moved slides there from where it was (useMoves).
//   swaps       content that replaced other content (a tab, a selection, a system, a place) crossfades with a small rise.
//   actions     pressed → a moving light on the thing worked on → a settle (green ring) or a shake (red ring).
//   numbers     roll in when they change.   popups   fade out when they close.
// With reduced motion none of it moves; the rings and every state stay. A page out of sight marks nothing.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { flushSync } from 'react-dom'

import { usePaneShown } from './paneState'

/** Rows after the 12th share its delay, so a long list is all there at once. */
export const STAGGER_CAP = 12
/** How long a mark stays on before it is taken off (longer than any of the animations). */
const MARK_MS = 1000
/** How long an action's end is shown. */
export const OUTCOME_MS = 900

export interface ListMarks {
  id: string
  sig: string
  /** The rows the list has (emptied, the ones it had last): while it has known none, its first rows rise. */
  known: ReadonlySet<string>
  /** What the next rows are compared with: every row the list had last time (`all`: a filter's hidden rows too). */
  had: ReadonlySet<string>
  states: ReadonlyMap<string, string>
  rise: ReadonlyMap<string, number>
  fresh: ReadonlySet<string>
  flash: ReadonlySet<string>
  gen: number
}

const NONE = new Set<string>()
const NO_RISE = new Map<string, number>()

/**
 * What a list marks next. `keys` are the rows shown, in order (they rise in that order); `all` every row the list has
 * (a filter hides some: those coming back are not new, and a row new on a refresh is found though hidden). The same
 * list (id, rows and states) gives back the same marks.
 */
export function nextListMarks(prev: ListMarks | null, id: string, keys: readonly string[], states: ReadonlyMap<string, string> | undefined, animate: boolean, all: readonly string[] = keys): ListMarks {
  const sig = [keys.join('\u0001'), all === keys ? '' : all.join('\u0001'), states ? all.map((key) => states.get(key) ?? '').join('\u0001') : ''].join('\u0000')
  if (prev && prev.id === id && prev.sig === sig) return prev
  const gen = (prev?.gen ?? 0) + 1
  const stateMap = new Map(states ? all.map((key) => [key, states.get(key) ?? '']) : [])
  if (!prev || prev.id !== id || prev.known.size === 0) {
    const rise = animate ? new Map(keys.map((key, i) => [key, Math.min(i, STAGGER_CAP - 1)])) : NO_RISE
    return { id, sig, known: new Set(all), had: new Set(all), states: stateMap, rise, fresh: NONE, flash: NONE, gen }
  }
  // A row the list did not have last time is new, one that left and came back too; one a filter hid and gave back is
  // not (`all` had it). The list keeps only the rows (and states) it has, so a stream of them never piles up. Emptied,
  // it keeps what it had, so rows back do not rise as on first sight. Unfiltered, they pop in: the list stood empty on
  // screen (one a problem note stood in for must take another id, so it rises again). Filtered, an empty `all` is the
  // list being read again: what it gives back is as it was.
  const emptied = all.length === 0
  const fresh = new Set(animate ? prev.fresh : NONE)
  const flash = new Set(animate ? prev.flash : NONE)
  for (const key of all) {
    if (!prev.had.has(key)) { if (animate) fresh.add(key); continue }
    // A state first learned (an empty one filled in) is not a change.
    const was = prev.states.get(key)
    const is = states?.get(key)
    if (animate && was && is && was !== is) flash.add(key)
  }
  const reread = emptied && all !== keys
  return { id, sig, known: emptied ? prev.known : new Set(all), had: reread ? prev.had : new Set(all), states: reread ? prev.states : stateMap, rise: animate ? prev.rise : NO_RISE, fresh, flash, gen }
}

export interface RowMotion { className: string; style?: CSSProperties }

/**
 * A list's row marks. `id` names the list: when it changes, the list was replaced and its rows rise again.
 * `stateOf` gives each row's state (health, a build's result): a change pulses that row's status mark (`dot`); an empty
 * or undefined state is "not known yet", and its first value is no change.
 * `all`: every row, when `keys` (the rows shown) is filtered.
 */
export function useListMotion(id: string, keys: readonly string[], stateOf?: (key: string) => string | undefined, all: readonly string[] = keys): { row(key: string): RowMotion; dot(key: string): string } {
  const shown = usePaneShown()
  const states = stateOf ? new Map(all.map((key) => [key, stateOf(key) ?? ''])) : undefined
  const [marks, setMarks] = useState<ListMarks | null>(null)
  const next = nextListMarks(marks, id, keys, states, shown, all)
  if (next !== marks) setMarks(next)
  const gen = next.gen
  const marked = next.rise.size + next.fresh.size + next.flash.size > 0
  useEffect(() => {
    if (!marked) return
    const timer = window.setTimeout(() => setMarks((now) => (now && now.gen === gen ? { ...now, rise: NO_RISE, fresh: NONE, flash: NONE } : now)), MARK_MS)
    return () => window.clearTimeout(timer)
  }, [gen, marked])
  // Rows new on a refresh come in turn, in the order shown, capped as the first rise is (`--pg-i`, for what reads it).
  const turn = new Map(keys.filter((key) => next.fresh.has(key)).map((key, i) => [key, Math.min(i, STAGGER_CAP - 1)]))
  return {
    row: (key) => {
      const at = next.rise.get(key)
      if (at !== undefined) return { className: 'pg-rise-item', style: { '--pg-i': at } as CSSProperties }
      if (!next.fresh.has(key)) return { className: '' }
      const mine = turn.get(key)
      return mine === undefined ? { className: 'pg-item-new' } : { className: 'pg-item-new', style: { '--pg-i': mine } as CSSProperties }
    },
    dot: (key) => (next.flash.has(key) ? 'pg-dot-flash' : ''),
  }
}

const WORKING = 'pg-working pg-ink relative overflow-hidden'

/**
 * How the thing an action works on looks: a moving light while `busy`, then a settle when it went through or a shake
 * when it failed (`failed` is true once it has; it may be set before `busy` goes false). Empty when nothing is on.
 */
export function useSettle(busy: boolean, failed = false): string {
  const [seen, setSeen] = useState<{ busy: boolean; end: '' | 'pg-done' | 'pg-fail'; n: number }>({ busy, end: '', n: 0 })
  let now = seen
  if (seen.busy !== busy) { now = { busy, end: busy ? '' : failed ? 'pg-fail' : 'pg-done', n: seen.n + 1 }; setSeen(now) }
  const { end, n } = now
  useEffect(() => {
    if (end === '') return
    const timer = window.setTimeout(() => setSeen((current) => (current.n === n ? { ...current, end: '' } : current)), OUTCOME_MS)
    return () => window.clearTimeout(timer)
  }, [end, n])
  return busy ? WORKING : end
}

/** Whether the person wants motion (no matchMedia, as in a test, counts as no). */
export const motionWanted = (): boolean => typeof window.matchMedia === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches

/** A popup shown by `open`: kept a moment after it closes, `leaving`, so it fades out instead of vanishing. */
export function useLeave(open: boolean, ms = 110): { shown: boolean; leaving: boolean } {
  const [last, setLast] = useState(open)
  const [leaving, setLeaving] = useState(false)
  // The render where `open` turns false already answers with the new state, so nothing derived from it dips for a render.
  let now = leaving
  if (last !== open) { now = !open && motionWanted(); setLast(open); setLeaving(now) }
  useEffect(() => {
    if (!leaving) return
    const timer = window.setTimeout(() => setLeaving(false), ms)
    return () => window.clearTimeout(timer)
  }, [leaving, ms])
  return { shown: open || now, leaving: now }
}

/** A popup that closes itself (a sheet): `close` fades it out, then calls `onClose`. */
export function useClosing(onClose: () => void, ms = 110): { leaving: boolean; close(): void } {
  const [leaving, setLeaving] = useState(false)
  const latest = useRef(onClose)
  latest.current = onClose
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  return {
    leaving,
    close: () => {
      if (timer.current !== undefined) return
      if (!motionWanted()) { latest.current(); return }
      setLeaving(true)
      timer.current = window.setTimeout(() => latest.current(), ms)
    },
  }
}

/**
 * A list's items as shown: one that left stays a moment where it stood, `leaving`, so it can fade out (`ms`, the fade's
 * length), then goes; one back meanwhile is shown again. With reduced motion, or on a page out of sight, it goes at once.
 * The items keep who they are (the same objects) from one render to the next until they change.
 */
export function useLeaving<T>(items: readonly T[], keyOf: (item: T) => string, ms = 110): ReadonlyArray<{ item: T; leaving: boolean }> {
  const shown = usePaneShown()
  const [seen, setSeen] = useState(() => ({ items, out: items.map((item) => ({ item, leaving: false })), n: 0 }))
  let now = seen
  if (items.length !== seen.items.length || items.some((item, i) => item !== seen.items[i])) {
    const here = new Set(items.map(keyOf))
    // Each one gone stays after the one it followed that is still here, in the order it had.
    const after = new Map<string | null, T[]>()
    let anchor: string | null = null
    for (const { item } of seen.out) {
      const key = keyOf(item)
      if (here.has(key)) anchor = key
      else if (shown && motionWanted()) after.set(anchor, [...(after.get(anchor) ?? []), item])
    }
    const gone = (key: string | null): Array<{ item: T; leaving: boolean }> => (after.get(key) ?? []).map((item) => ({ item, leaving: true }))
    now = { items, out: [...gone(null), ...items.flatMap((item) => [{ item, leaving: false }, ...gone(keyOf(item))])], n: seen.n + (after.size > 0 ? 1 : 0) }
    setSeen(now)
  }
  const { n } = now
  const leaving = now.out.some((one) => one.leaving)
  useEffect(() => {
    if (!leaving) return
    const timer = window.setTimeout(() => setSeen((current) => (current.n === n ? { ...current, out: current.out.filter((one) => !one.leaving) } : current)), ms)
    return () => window.clearTimeout(timer)
  }, [n, leaving, ms])
  return now.out
}

interface Spot { x: number; y: number }

/** Where an element's box is laid out, transforms aside, from `from` (a positioned box around it): its offsets up to it. */
function placeOf(el: HTMLElement, from: Element): Spot {
  let x = 0
  let y = 0
  for (let at: Element | null = el; at instanceof HTMLElement && at !== from; at = at.offsetParent) { x += at.offsetLeft; y += at.offsetTop }
  return { x, y }
}

/** How far its transform has an element from its place now (a slide still on). */
function shiftOf(el: Element): Spot {
  const m = /matrix\(([^)]*)\)/.exec(window.getComputedStyle(el).transform)?.[1]?.split(',').map(Number)
  return { x: m?.[4] ?? 0, y: m?.[5] ?? 0 }
}

/**
 * What the layout moved (cards a new one pushed down, the ones under one that left closing up) slides there from where
 * it stood. Each element under `box` with `data-move={key}` is measured after every render, by its offsets (a transform
 * on it or around it changes nothing), from the nearest one around it that moves too, or from `box` (both positioned):
 * what moves with its card is not moved twice. One whose place changed carries `of(key)` for a moment: a class (a or b,
 * so a move on a move starts over) and how far from its place it starts. `box` keeps its height (`hold`) while what
 * moved up comes into it. A new one has its own entrance; a page out of sight lays nothing out, so where things stood
 * is forgotten; with reduced motion nothing moves.
 */
export function useMoves(box: RefObject<HTMLElement | null>): { of(key: string): RowMotion; hold?: number } {
  const shown = usePaneShown()
  const last = useRef<{ spots: Map<string, Spot>; width: number; height: number } | null>(null)
  const [slides, setSlides] = useState<{ on: ReadonlyMap<string, Spot & { name: string }>; hold?: number; n: number }>({ on: new Map(), n: 0 })
  // After every render, and when a part under `box` changed by itself (a pod's square gone once it faded), before
  // either is painted: a slide put on here starts from the first frame.
  const measure = useRef<() => void>(() => undefined)
  useLayoutEffect(() => {
    measure.current = place
    place()
  })
  useEffect(() => {
    const root = box.current
    if (!root) return
    const watch = new MutationObserver(() => flushSync(() => measure.current()))
    watch.observe(root, { childList: true, subtree: true })
    return () => watch.disconnect()
  }, [box])
  function place(): void {
    const root = box.current
    if (!root || !shown) { last.current = null; return }
    const was = last.current
    const width = root.offsetWidth
    const spots = new Map<string, Spot>()
    const on = new Map(slides.on)
    let moved = false
    for (const el of root.querySelectorAll<HTMLElement>('[data-move]')) {
      const key = el.dataset.move!
      const around = el.parentElement?.closest('[data-move]')
      const spot = placeOf(el, around && root.contains(around) ? around : root)
      spots.set(key, spot)
      const then = was?.spots.get(key)
      if (!then || !motionWanted()) continue
      // A new width (the window's, a scrollbar's) lays everything out anew across: that is not slid, a move down is.
      const dx = width === was!.width ? then.x - spot.x : 0
      const dy = then.y - spot.y
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue
      // From where it stands now: its place then, and how far a slide still on has it from there.
      const going = slides.on.has(key) ? shiftOf(el) : { x: 0, y: 0 }
      on.set(key, { name: slides.on.get(key)?.name === 'pg-move-a' ? 'pg-move-b' : 'pg-move-a', x: dx + going.x, y: dy + going.y })
      moved = true
    }
    const height = root.offsetHeight
    last.current = { spots, width, height }
    // What moved up starts below the box's new end: the box keeps its height until they are there (no scrollbar, no cut).
    if (moved) setSlides({ on, hold: was && height < was.height ? was.height : slides.hold, n: slides.n + 1 })
  }
  useEffect(() => {
    if (slides.on.size === 0) return
    const { n } = slides
    const timer = window.setTimeout(() => setSlides((now) => (now.n === n ? { on: new Map(), n } : now)), MARK_MS)
    return () => window.clearTimeout(timer)
  }, [slides])
  return {
    of: (key) => {
      const slide = slides.on.get(key)
      if (!slide) return { className: '' }
      return { className: slide.name, style: { '--pg-dx': `${slide.x}px`, '--pg-dy': `${slide.y}px` } as CSSProperties } // i18n-ignore: CSS lengths
    },
    hold: slides.hold,
  }
}

/**
 * The class a changed number rolls in with: none on the first value, `pg-tick` once it has changed. One changed on a
 * page out of sight is shown as it is (it would roll in when the page is shown again), and taken as a first value.
 */
export function useTicked(value: unknown): string {
  const shown = usePaneShown()
  const first = useRef(value)
  const moved = useRef(false)
  if (!Object.is(value, first.current)) {
    if (shown) moved.current = true
    else { first.current = value; moved.current = false }
  }
  return moved.current ? 'pg-tick' : ''
}

/**
 * Whether an entrance plays now: true from the render where `value` (a string, number or boolean) changed, and from the
 * first render when `first`, for as long as an entrance lasts; then false. An entrance class taken off again is not
 * replayed when the page is shown again (coming back to a module starts every animation still on over). A page out of
 * sight plays none.
 */
export function useEntrance(value: unknown, first = false): boolean {
  const shown = usePaneShown()
  const [seen, setSeen] = useState(() => ({ value, n: 0, on: first && shown }))
  let now = seen
  if (!Object.is(seen.value, value)) { now = { value, n: seen.n + 1, on: shown }; setSeen(now) }
  const { on, n } = now
  useEffect(() => {
    if (!on) return
    const timer = window.setTimeout(() => setSeen((current) => (current.n === n ? { ...current, on: false } : current)), MARK_MS)
    return () => window.clearTimeout(timer)
  }, [on, n])
  return on
}

/**
 * Coming back to a page the app hid with display:none starts every CSS animation still on in it over (a number that
 * rolled, an open sheet's rise, the search's beacons). When `shown` comes back on, the ones that had already played
 * under `root` are finished at once, so they show as they ended; what arrived meanwhile still plays, and a light that
 * runs while something works runs on.
 */
export function useNoReplay(root: RefObject<HTMLElement | null>, shown: boolean): void {
  // Each element's animations that have started, as `pseudo-element|name`.
  const played = useRef(new WeakMap<EventTarget, Set<string>>())
  useEffect(() => {
    const el = root.current
    if (!el) return
    const note = (event: AnimationEvent): void => {
      if (!event.target) return
      played.current.set(event.target, (played.current.get(event.target) ?? new Set<string>()).add(`${event.pseudoElement}|${event.animationName}`))
    }
    el.addEventListener('animationstart', note)
    return () => el.removeEventListener('animationstart', note)
  }, [root])
  const was = useRef(shown)
  useLayoutEffect(() => {
    const back = shown && !was.current
    was.current = shown
    const el = root.current
    if (!back || !el || typeof el.getAnimations !== 'function') return
    for (const animation of el.getAnimations({ subtree: true })) {
      if (!('animationName' in animation)) continue
      const effect = animation.effect as KeyframeEffect | null
      if (!effect?.target || effect.getComputedTiming().endTime === Infinity) continue
      if (!played.current.get(effect.target)?.has(`${effect.pseudoElement ?? ''}|${(animation as CSSAnimation).animationName}`)) continue
      try { animation.finish() } catch { /* one the browser will not finish plays on */ }
    }
  }, [shown, root])
}
