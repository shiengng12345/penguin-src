// A find bar over a block of text on the page (a response body): Match case and Match whole word, "3 of 12",
// Enter and Shift+Enter (and the arrows) step through the matches and scroll each into view, Escape closes.
// Every match is a box drawn over its text (findBoxes, as SLS's ⌘F: WebKit did not repaint CSS highlights when their
// ranges changed), so the text is never re-rendered while typing; the current one is orange and outlined.
import { useEffect, useMemo, useState, type ReactElement, type RefObject } from 'react'
import { CaseSensitive, ChevronDown, ChevronUp, Search, WholeWord, X } from 'lucide-react'

import { cn } from '../../features/workbench/cn'
import { t } from '../../lib/i18n'
import { MAX_FIND_MATCHES, findMatches } from '../../lib/textFind'
import { useFindDrop } from './FindDrop'
import { jsonHit, lineAt, lineStarts } from './findHits'
import { FindBoxes, liveRange, marksOf, selectsCurrent, useFindBoxes } from './findBoxes'

/** The text nodes under `root` with where each starts in its text content, to turn offsets into DOM ranges.
 *  `keep` leaves out text nodes (and so their text) for which it says false. */
export function textIndex(root: HTMLElement, keep?: (node: Text) => boolean): Array<{ node: Text; start: number }> {
  const nodes: Array<{ node: Text; start: number }> = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let offset = 0
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (keep && !keep(node)) continue
    nodes.push({ node, start: offset })
    offset += node.data.length
  }
  return nodes
}

function point(nodes: Array<{ node: Text; start: number }>, offset: number): [Text, number] | null {
  let low = 0
  let high = nodes.length - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    const entry = nodes[middle]!
    if (offset < entry.start) high = middle - 1
    else if (offset > entry.start + entry.node.data.length) low = middle + 1
    else return [entry.node, offset - entry.start]
  }
  return null
}

export function rangeOf(nodes: Array<{ node: Text; start: number }>, [start, end]: [number, number]): Range | null {
  const from = point(nodes, start)
  const to = point(nodes, end)
  if (!from || !to) return null
  const range = document.createRange()
  range.setStart(from[0], from[1])
  range.setEnd(to[0], to[1])
  return range
}

/** Scroll `scroller` so `range` is in view, centred when it was not. */
export function reveal(scroller: HTMLElement, range: Range): void {
  const box = range.getBoundingClientRect()
  const view = scroller.getBoundingClientRect()
  if (box.top < view.top || box.bottom > view.bottom) scroller.scrollTop += box.top - view.top - view.height / 2 + box.height / 2
  if (box.left < view.left || box.right > view.right) scroller.scrollLeft += box.left - view.left - view.width / 3
}

export function FindBar(props: {
  /** The element whose text is searched (its text content must equal `text`). */
  target: RefObject<HTMLElement | null>
  /** The element that scrolls it. */
  scroller: RefObject<HTMLElement | null>
  text: string
  onClose(): void
  testId?: string
}): ReactElement {
  const [query, setQuery] = useState('')
  const [matchCase, setMatchCase] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [current, setCurrent] = useState(0)
  // One picked from the list, the current one too: gone to again, wherever the text was scrolled meanwhile.
  const [pressed, setPressed] = useState(0)
  const matches = useMemo(() => findMatches(props.text, query, { matchCase, wholeWord }), [props.text, query, matchCase, wholeWord])
  // Typing or a toggle starts again at the first match from the top.
  useEffect(() => setCurrent(0), [matches])
  // The matches as static ranges, found once per new set of matches; the DOM is not touched.
  const [marks, setMarks] = useState<StaticRangeInit[]>([])
  useEffect(() => {
    const root = props.target.current
    setMarks(root && matches.length > 0 ? marksOf(textIndex(root), matches) : [])
  }, [matches, props.target])
  const boxes = useFindBoxes(props.scroller, props.target, marks, current)

  // The current match scrolled into view.
  useEffect(() => {
    const found = marks[current]
    const range = found ? liveRange(found) : null
    if (!range) return
    const selected = selectsCurrent()
    if (selected) { const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range) }
    if (props.scroller.current) reveal(props.scroller.current, range)
    return () => {
      const selection = window.getSelection()
      if (selected && selection && selection.rangeCount > 0 && selection.getRangeAt(0) === range) selection.removeAllRanges()
    }
  }, [current, marks, pressed, props.scroller])

  const step = (by: number): void => {
    if (matches.length === 0) return
    setCurrent((at) => (at + by + matches.length) % matches.length)
  }
  const capped = matches.length >= MAX_FIND_MATCHES
  const starts = useMemo(() => lineStarts(props.text), [props.text])
  const lines = useMemo(() => props.text.split('\n'), [props.text])
  const drop = useFindDrop({ query, total: matches.length, current: matches.length === 0 ? -1 : Math.min(current, matches.length - 1), onMove: (i) => { setCurrent(i); setPressed((n) => n + 1) }, hit: (i) => jsonHit(lines, lineAt(starts, matches[i]![0])), capped })
  const count = query === '' ? '' : matches.length === 0 ? t('find.none') : t('find.position', { at: current + 1, of: capped ? `${MAX_FIND_MATCHES}+` : matches.length })
  const toggle = (on: boolean): string => cn('grid h-6 w-6 place-items-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground', on && 'bg-accent text-foreground ring-1 ring-primary/40')
  const arrow = 'grid h-6 w-6 place-items-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40'

  return (
    // Escape closes from anywhere in the bar, a toggle or an arrow included.
    <div ref={drop.anchor} className="flex shrink-0 items-center gap-1.5 border-b border-border px-3 py-1" role="search" data-testid={props.testId}
      onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); props.onClose() } }}>
      <FindBoxes scroller={props.scroller.current} boxes={boxes} />
      <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <input {...drop.input} aria-label={t('resp.findText')} autoFocus value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (drop.key(event)) return
          if (event.key === 'Enter') { event.preventDefault(); step(event.shiftKey ? -1 : 1) }
        }}
        className="rounded-control h-6 min-w-0 flex-1 border border-border bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-primary/40" />
      <button type="button" className={toggle(matchCase)} aria-pressed={matchCase} aria-label={t('find.matchCase')} title={t('find.matchCase')} onClick={() => setMatchCase((on) => !on)}><CaseSensitive className="h-4 w-4" aria-hidden="true" /></button>
      <button type="button" className={toggle(wholeWord)} aria-pressed={wholeWord} aria-label={t('find.wholeWord')} title={t('find.wholeWord')} onClick={() => setWholeWord((on) => !on)}><WholeWord className="h-4 w-4" aria-hidden="true" /></button>
      <span className="min-w-[4.5rem] shrink-0 text-right font-mono text-xs tabular-nums text-muted-foreground" role="status" aria-live="polite" data-testid="client-find-count">{count}</span>
      <button type="button" className={arrow} disabled={matches.length === 0} aria-label={t('find.previous')} title={t('find.previous')} onClick={() => step(-1)}><ChevronUp className="h-4 w-4" aria-hidden="true" /></button>
      <button type="button" className={arrow} disabled={matches.length === 0} aria-label={t('find.next')} title={t('find.next')} onClick={() => step(1)}><ChevronDown className="h-4 w-4" aria-hidden="true" /></button>
      <button type="button" className={arrow} aria-label={t('find.close')} title={t('find.close')} onClick={props.onClose}><X className="h-4 w-4" aria-hidden="true" /></button>
      {drop.drop}
    </div>
  )
}
