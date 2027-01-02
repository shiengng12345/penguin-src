// ⌘F over the logs on screen, as Chrome's: a dark box at the top right, "2/14", ⌃ ⌄ (Enter / Shift+Enter), Esc
// closes. Matches are yellow, the current one orange and outlined, scrolled to; its log gets the accent bar. It reads
// the text that is shown and never queries again. Each match is a box drawn over its text in the scroller (the text is
// never re-rendered while typing), only for the matches on and near the screen (findBoxes, shared with FindBar).
// "Quoted" text is one phrase and AND separates terms (slsState.findTerms), each one found; 搜全部日志 makes them the
// query and searches the whole time range.
// Typing and every find key scroll to the current match (the same one again too, and again as the folds holding it
// open); any other change of the page (a fold opened by hand, a refresh) leaves the view where the owner has it.
import { useEffect, useRef, useState, type ReactElement, type RefObject } from 'react'
import { ChevronDown, ChevronUp, X } from 'lucide-react'

import { FindBoxes, useFindDrop, liveRange, type FindHit, marksOf, reveal, selectsCurrent, textIndex, useFindBoxes } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { MAX_FIND_MATCHES, findAnyMatches } from '../../lib/textFind'
import { o } from '../ops.strings'
import { findTerms } from './slsState'

const ROW = '[data-log-row]'
/** A folded part's one-line preview (SlsObject): a click opens it. */
const FOLD = '[data-find-fold]'
/** How long after typing or a find key the current match is scrolled to again as the matches are found again: the
 *  folds holding the text open once typing pauses (SlsView's FIND_PAUSE_MS, 200 ms) and move it, and the text is read
 *  again 150 ms after the page changes.
 *  shortcut: folds that take longer than this to draw are not followed; tie it to SlsView's fold opening if that is seen. */
const FOLLOW_MS = 1000

/** Text inside something not displayed (a folded part, a closed menu) has no box; the view's own words (a count, a
 *  button: data-find-skip) are not the logs'. */
const shown = (node: Text): boolean => {
  const parent = node.parentElement as (HTMLElement & { checkVisibility?(): boolean }) | null
  if (parent?.closest('[data-find-skip]')) return false
  return parent?.checkVisibility ? parent.checkVisibility() : true
}

/** A log's grids of names and values, two cells a line. */
const PAIRS = '[data-testid="sls-log-fields"], [data-testid="sls-log-preview"], [data-testid="sls-log-tags"]'
const textOf = (el: Element | null | undefined): string => el?.textContent ?? ''

/** A match in the find's list: its log's number and time, and the field and the text it stands in, read from the page
 *  (nothing else holds what is drawn). No Range is made for it: WebKit keeps every one up to date at every change. */
function hitOf(mark: StaticRangeInit): FindHit {
  const own = mark.startContainer.parentElement
  const row = own?.closest<HTMLElement>(ROW) ?? null
  const pairs = own?.closest(PAIRS) ?? null
  let cell = own
  while (cell && pairs && cell.parentElement !== pairs) cell = cell.parentElement
  const at = cell && pairs ? [...pairs.children].indexOf(cell) : -1
  const name = at >= 0 ? textOf(pairs!.children[at - (at % 2)]) : ''
  const inName = at >= 0 && at % 2 === 0
  // A coloured word alone says little: what holds it, while that is still a part of its value.
  const whole = at >= 0 ? cell : row
  let holder = own
  while (holder && holder !== whole && holder.parentElement && holder.parentElement !== row && textOf(holder).length < 60) holder = holder.parentElement
  let before = mark.startOffset
  if (holder) {
    const texts = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT)
    for (let node = texts.nextNode(); node && node !== mark.startContainer; node = texts.nextNode()) before += (node as Text).data.length
  }
  const from = before > 40 ? before - 28 : 0
  const value = inName ? textOf(pairs!.children[at + 1]) : `${from > 0 ? '…' : ''}${textOf(holder).slice(from, from + 240)}`
  return { at: textOf(row?.querySelector('[data-testid="sls-log-n"]')) || undefined, lead: textOf(row?.querySelector('[data-testid="sls-log-time"]')) || undefined, text: name ? `${name}: ${value}` : value }
}

export function SlsFind(props: {
  /** The logs whose text is searched. */
  target: RefObject<HTMLElement | null>
  scroller: RefObject<HTMLElement | null>
  /** Changes whenever what is shown changes (a new page, a log opened): the matches are found again. */
  version: unknown
  /** The text this tab was last finding (kept with the tab). */
  initial?: string
  onQuery?(query: string): void
  onClose(): void
  /** 搜全部日志: the text, to search the whole time range with. */
  onSearchAll(query: string): void
  /** Opened by hand just now: it slides in. Drawn again with its tab, it is simply there. */
  arrive?: boolean
  /** Closed, fading out: not clicked, focused or typed into. */
  leaving?: boolean
}): ReactElement {
  // Taken off once it has played, so nothing plays again when the page is shown again.
  const [arriving, setArriving] = useState(Boolean(props.arrive))
  const [query, setQueryHere] = useState(props.initial ?? '')
  const setQuery = (next: string): void => { setQueryHere(next); props.onQuery?.(next) }
  const [current, setCurrent] = useState(0)
  // A find key pressed (Enter, Shift+Enter, ⌃, ⌄): the current match is scrolled to, the same one again too.
  const [pressed, setPressed] = useState(0)
  // Until when (performance.now) the current match is scrolled to: typing or a find key just now (FOLLOW_MS).
  const follow = useRef(0)
  const want = (): void => { follow.current = performance.now() + FOLLOW_MS }
  const [marks, setMarks] = useState<StaticRangeInit[]>([])
  const input = useRef<HTMLInputElement>(null)
  // Opened (or opened again while it was still fading out): the box takes the keyboard.
  const { leaving } = props
  useEffect(() => { if (!leaving) { input.current?.focus(); input.current?.select() } }, [leaving])

  // The logs' text changed under us (a refresh, a field folded): found again, so no match points at text that is gone.
  const [changed, setChanged] = useState(0)
  useEffect(() => {
    const root = props.target.current
    if (!root) return
    let timer = 0
    const observer = new MutationObserver(() => { window.clearTimeout(timer); timer = window.setTimeout(() => setChanged((n) => n + 1), 150) })
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    return () => { observer.disconnect(); window.clearTimeout(timer) }
  }, [props.target])
  // 搜全部日志 pressed: the logs it draws, however long they take, are a find key's (before the matches are found again).
  const searched = useRef(false)
  useEffect(() => { if (searched.current) { searched.current = false; want() } }, [props.version]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const root = props.target.current
    if (!root || query === '') { setMarks([]); return }
    // Only text that is on screen: a match in hidden text could never be shown or scrolled to.
    const nodes = textIndex(root, shown)
    const text = nodes.map((entry) => entry.node.data).join('')
    setMarks(marksOf(nodes, findAnyMatches(text, findTerms(query), { matchCase: false, wholeWord: false })))
  }, [query, props.version, props.target, changed])
  // A new query starts at the first match; the same query found again keeps its place.
  useEffect(() => setCurrent(0), [query])
  useEffect(() => { setCurrent((at) => (at < marks.length ? at : 0)) }, [marks])

  // The boxes: drawn again as the matches change, as the view scrolls and as the logs change size.
  const boxes = useFindBoxes(props.scroller, props.target, marks, current, pressed)

  useEffect(() => {
    const found = marks[current]
    const range = found ? liveRange(found) : null
    if (!range) return
    const selected = selectsCurrent()
    if (selected) { const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range) }
    const container = range.startContainer.parentElement
    const row = container?.closest<HTMLElement>(ROW)
    row?.setAttribute('data-find-current', '')
    if (props.scroller.current && performance.now() < follow.current) reveal(props.scroller.current, range)
    return () => {
      row?.removeAttribute('data-find-current')
      const selection = window.getSelection()
      if (selected && selection && selection.rangeCount > 0 && selection.getRangeAt(0) === range) selection.removeAllRanges()
    }
  }, [current, marks, pressed, props.scroller])

  const go = (at: number): void => {
    // In a folded part's preview: opened first, as typing opens what holds the text; scrolled to once it is found again.
    const fold = marks[at]!.startContainer.parentElement?.closest<HTMLElement>(FOLD)
    if (fold?.isConnected) fold.click()
    want(); setCurrent(at); setPressed((n) => n + 1)
  }
  const step = (by: number): void => { if (marks.length > 0) go((current + by + marks.length) % marks.length) }
  const drop = useFindDrop({ query, total: marks.length, current: Math.min(current, marks.length - 1), onMove: go, hit: (i) => hitOf(marks[i]!), terms: findTerms(query), capped: marks.length >= MAX_FIND_MATCHES })
  const count = query === '' ? '' : marks.length === 0 ? o('sls.find.none') : o('sls.find.count', { at: current + 1, of: marks.length })
  const arrow = 'grid h-7 w-7 place-items-center rounded-control text-white/85 hover:bg-white/15 disabled:opacity-40'
  return (
    <div ref={drop.anchor} role="search" aria-label={o('sls.find.title')} data-testid="sls-find" inert={props.leaving} aria-hidden={props.leaving || undefined} onAnimationEnd={() => setArriving(false)}
      className={cn('absolute right-4 top-2 z-30 flex w-[470px] max-w-[calc(100%-2rem)] origin-top-right items-center gap-2 rounded-card bg-[oklch(0.25_0.01_60)] py-1.5 pl-3 pr-1.5 text-white shadow-[0_10px_26px_-8px_rgb(0_0_0_/_45%)]', arriving && 'pg-ly-open', props.leaving && 'pg-leave')}
      onKeyDown={(event) => { if (event.nativeEvent.isComposing) return; if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); props.onClose() } }}>
      {!props.leaving && <FindBoxes scroller={props.scroller.current} boxes={boxes} />}
      <input ref={input} {...drop.input} aria-label={o('sls.find.title')} value={query} onChange={(event) => { want(); setQuery(event.target.value) }} data-testid="sls-find-input"
        onKeyDown={(event) => { if (!drop.key(event) && event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); step(event.shiftKey ? -1 : 1) } }}
        className="h-7 min-w-0 flex-1 rounded-tiny border-0 bg-white/10 px-2 text-[13px] text-white outline-none focus-visible:ring-1 focus-visible:ring-white/40" />
      <span className="shrink-0 font-mono text-xs tabular-nums text-white/80" role="status" aria-live="polite" data-testid="sls-find-count">{count}</span>
      <span aria-hidden="true" className="h-5 w-px bg-white/25" />
      <button type="button" className={arrow} disabled={marks.length === 0} aria-label={o('sls.find.prev')} onClick={() => step(-1)} data-testid="sls-find-prev"><ChevronUp className="h-4 w-4" aria-hidden="true" /></button>
      <button type="button" className={arrow} disabled={marks.length === 0} aria-label={o('sls.find.next')} onClick={() => step(1)} data-testid="sls-find-next"><ChevronDown className="h-4 w-4" aria-hidden="true" /></button>
      <button type="button" disabled={query.trim() === ''} title={o('sls.find.search_all_help')} onClick={() => { searched.current = true; props.onSearchAll(query) }} data-testid="sls-find-search-all"
        className="h-7 shrink-0 whitespace-nowrap rounded-control border border-white/25 px-2 text-[12px] font-medium text-white/90 hover:bg-white/15 disabled:opacity-40">
        {o('sls.find.search_all')}
      </button>
      <button type="button" className={arrow} aria-label={o('sls.find.close')} onClick={props.onClose} data-testid="sls-find-close"><X className="h-4 w-4" aria-hidden="true" /></button>
      {!props.leaving && drop.drop}
    </div>
  )
}
