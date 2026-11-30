// The marks of a find (FindBar, SLS's ⌘F): each match is a box drawn over its text in the scroller, only for the
// matches on and near the screen; the current one orange and outlined. Not the CSS Custom Highlight API: WebKit did not
// repaint text when its ranges changed, so the owner saw "1/2" and the scroll but nothing lit.
// The matches are kept as static ranges and one Range is moved from match to match to measure them: WebKit updates
// every live range at every change of the page, so with thousands of matches kept live, the page slowed to seconds.
import { useLayoutEffect, useState, type ReactElement, type RefObject } from 'react'
import { createPortal } from 'react-dom'

/** At most this many boxes drawn at once (a screen of matches is far fewer). */
const MAX_BOXES = 1000

export type FindBox = { top: number; left: number; width: number; height: number; current: boolean }

/** Each match as the text it covers, start and end in their text nodes (`nodes` from textIndex). The matches come in
 *  order, so one pass finds them all: a match starts in the node holding its first character and ends in the one
 *  holding its last. */
export function marksOf(nodes: ReadonlyArray<{ node: Text; start: number }>, matches: ReadonlyArray<readonly [number, number]>): StaticRangeInit[] {
  const marks: StaticRangeInit[] = []
  const end = (index: number): number => nodes[index]!.start + nodes[index]!.node.data.length
  let first = 0
  for (const [from, to] of matches) {
    while (first < nodes.length && from >= end(first)) first++
    let last = first
    while (last < nodes.length && to > end(last)) last++
    if (last >= nodes.length) break
    marks.push({ startContainer: nodes[first]!.node, startOffset: from - nodes[first]!.start, endContainer: nodes[last]!.node, endOffset: to - nodes[last]!.start })
  }
  return marks
}

/** A match as a live Range, to scroll to; null when its text has just gone (found again soon). */
export function liveRange(mark: StaticRangeInit): Range | null {
  if (!mark.startContainer.isConnected || !mark.endContainer.isConnected) return null
  try {
    const range = document.createRange()
    range.setStart(mark.startContainer, mark.startOffset)
    range.setEnd(mark.endContainer, mark.endOffset)
    return range
  } catch {
    return null
  }
}

/** An engine without the Highlight API (an old one, jsdom) has the current match selected too, as it always had: the
 *  tests read the current match from the selection. Where the API is (WebKit, Chrome), nothing is selected. */
// i18n-ignore: API names, not words
export const selectsCurrent = (): boolean => typeof CSS === 'undefined' || !('highlights' in CSS)

let measure: Range | null = null

/** The boxes of the matches on screen and a screen above and below it, in the scroller's content (they scroll with it).
 *  The matches are in the page's order, top to bottom, so the first one near the screen is found by halving. */
export function boxesOf(scroller: HTMLElement, marks: readonly StaticRangeInit[], current: number): FindBox[] {
  const view = scroller.getBoundingClientRect()
  const from = view.top - view.height
  const to = view.bottom + view.height
  measure ??= document.createRange()
  const range = measure
  // The boxes sit over the scroller, outside what clips the text (a truncated line, a cut-off name): each is cut to
  // what clips its text, so a match past an ellipsis has no box. Worked out once per element for this drawing.
  const clips = new Map<Element, { top: number; bottom: number; left: number; right: number } | null>()
  const clipOf = (el: Element | null): { top: number; bottom: number; left: number; right: number } | null => {
    if (!el || el === scroller || !scroller.contains(el)) return null
    if (clips.has(el)) return clips.get(el)!
    const outer = clipOf(el.parentElement)
    const style = getComputedStyle(el)
    let clip = outer
    if ([style.overflow, style.overflowX, style.overflowY].some((value) => value !== '' && value !== 'visible')) {
      const own = el.getBoundingClientRect()
      clip = outer ? { top: Math.max(own.top, outer.top), bottom: Math.min(own.bottom, outer.bottom), left: Math.max(own.left, outer.left), right: Math.min(own.right, outer.right) } : own
    }
    clips.set(el, clip)
    return clip
  }
  type Rect = { top: number; bottom: number; left: number; right: number; width: number; height: number }
  // Where the text is laid out, cut or not: the search for the first match near the screen goes by this.
  const laid = (mark: StaticRangeInit): Rect[] => {
    if (!mark.startContainer.isConnected || !mark.endContainer.isConnected) return []
    try { range.setStart(mark.startContainer, mark.startOffset); range.setEnd(mark.endContainer, mark.endOffset) } catch { return [] }
    return [...range.getClientRects()].filter((rect) => rect.width > 0)
  }
  const cut = (mark: StaticRangeInit, found: Rect[]): Rect[] => {
    const clip = clipOf(mark.startContainer.parentElement)
    return found.flatMap((rect) => {
      if (!clip) return [rect]
      const left = Math.max(rect.left, clip.left)
      const right = Math.min(rect.right, clip.right)
      const top = Math.max(rect.top, clip.top)
      const bottom = Math.min(rect.bottom, clip.bottom)
      return right > left && bottom > top ? [{ top, bottom, left, right, width: right - left, height: bottom - top }] : []
    })
  }
  // A match across several coloured spans (a token split at "penguin-") has a rect per piece: the pieces on one line
  // are one box, not a row of boxes each with its own rounded edge.
  const joined = (rects: Rect[]): Rect[] => rects.reduce<Rect[]>((out, rect) => {
    const last = out[out.length - 1]
    const sameLine = last !== undefined && Math.min(rect.bottom, last.bottom) - Math.max(rect.top, last.top) > Math.min(rect.height, last.height) / 2
    if (last && sameLine && rect.left <= last.right + 1 && rect.right >= last.left - 1) {
      const top = Math.min(rect.top, last.top), bottom = Math.max(rect.bottom, last.bottom), left = Math.min(rect.left, last.left), right = Math.max(rect.right, last.right)
      out[out.length - 1] = { top, bottom, left, right, width: right - left, height: bottom - top }
    } else out.push(rect)
    return out
  }, [])
  let low = 0
  let high = marks.length
  while (low < high) {
    const middle = (low + high) >> 1
    const found = laid(marks[middle]!)
    if (found.length === 0 || found[found.length - 1]!.bottom < from) low = middle + 1
    else high = middle
  }
  const boxes: FindBox[] = []
  for (let at = low; at < marks.length && boxes.length < MAX_BOXES; at++) {
    const found = laid(marks[at]!)
    if (found.length > 0 && found[0]!.top > to) break
    for (const rect of joined(cut(marks[at]!, found))) boxes.push({ top: rect.top - view.top + scroller.scrollTop, left: rect.left - view.left + scroller.scrollLeft, width: rect.width, height: rect.height, current: at === current })
  }
  // Parked on the document, so it holds no text once that text is gone.
  range.setStart(document, 0); range.collapse(true)
  return boxes
}

/** The boxes, drawn again as the matches or the current one change (and `again` does), as the view scrolls, and as
 *  the text changes size (a fold opening, wrap turned) without changing. */
export function useFindBoxes(scroller: RefObject<HTMLElement | null>, target: RefObject<HTMLElement | null>, marks: readonly StaticRangeInit[], current: number, again?: unknown): FindBox[] {
  const [boxes, setBoxes] = useState<FindBox[]>([])
  useLayoutEffect(() => {
    const box = scroller.current
    if (!box || marks.length === 0) { setBoxes([]); return }
    let frame = 0
    const draw = (): void => { frame = 0; setBoxes(boxesOf(box, marks, current)) }
    const soon = (): void => { if (!frame) frame = requestAnimationFrame(draw) }
    draw()
    box.addEventListener('scroll', soon, { passive: true })
    const resized = new ResizeObserver(soon)
    resized.observe(box)
    if (target.current) resized.observe(target.current)
    return () => { cancelAnimationFrame(frame); box.removeEventListener('scroll', soon); resized.disconnect() }
  }, [marks, current, again, scroller, target])
  return boxes
}

/** The boxes, laid over the text inside the scroller (which must be positioned: `relative`). Styled in page.css. */
export function FindBoxes(props: { scroller: HTMLElement | null; boxes: readonly FindBox[] }): ReactElement | null {
  if (!props.scroller || props.boxes.length === 0) return null
  return createPortal(
    <div aria-hidden="true" data-find-skip className="pg-find-marks pointer-events-none absolute left-0 top-0 z-[5]">
      {props.boxes.map((box, i) => <div key={i} className="pg-find-mark" data-find-mark="" data-current={box.current || undefined} style={{ top: box.top, left: box.left, width: box.width, height: box.height }} />)}
    </div>, props.scroller)
}
