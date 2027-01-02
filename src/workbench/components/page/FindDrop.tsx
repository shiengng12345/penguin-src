// The list under a find box (owner 2027-01-02): every place found, as it is typed; one pressed is gone to. The row lit
// is the find's current match, so ↑↓ move the page too; ↩ goes there and closes the list, and steps on from then as it
// always did; Esc closes it. Only the rows in view are made: a log can hold thousands of matches.
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

import { cn } from '../../features/workbench/cn'
import { placeMenu, type MenuPlacement } from '../../features/workbench/Dropdown'
import { wrapIndex } from '../../features/workbench/useComboList'
import { t, tn } from '../../lib/i18n'
import { findAnyMatches } from '../../lib/textFind'

export interface FindHit {
  /** Its line (or a log's number). */ at?: ReactNode
  /** What or which side it is, before its name. */ lead?: ReactNode
  /** The keys it is under, the last its own. */ path?: readonly string[]
  text?: string
  /** `text` is not what was searched (a count, a value beside a name found): nothing in it is lit. */ unlit?: boolean
  /** At the row's end (a state, a stage). */ note?: ReactNode
}

const ROW = 34
const ROWS = 8
const FOOT = 34
const WIDTH = 640
/** A long text is cut to this much around what was found. */
const CUT = 240
const LEAD_IN = 28

/** `text` with the words found lit, starting a little before the first when that is far in. */
function lit(text: string, terms: readonly string[]): ReactNode {
  const anyCase = { matchCase: false, wholeWord: false }
  const first = findAnyMatches(text, terms, anyCase)[0]?.[0] ?? 0
  const from = first > LEAD_IN * 2 ? first - LEAD_IN : 0
  const shown = text.slice(from, from + CUT)
  const out: ReactNode[] = from > 0 ? ['…'] : []
  let at = 0
  for (const [start, end] of findAnyMatches(shown, terms, anyCase)) {
    out.push(shown.slice(at, start), <mark key={start} className="rounded-tiny bg-warning/30 text-foreground">{shown.slice(start, end)}</mark>)
    at = end
  }
  out.push(shown.slice(at))
  return out
}

export function useFindDrop(props: {
  query: string
  total: number
  /** The current match (-1: none yet). */ current: number
  /** ↑↓: this one is current now. */ onMove(index: number): void
  /** Pressed, or ↩ (left out: as onMove). */ onPick?(index: number): void
  hit(index: number): FindHit
  /** The words to light when they are not the query as typed. */ terms?: readonly string[]
  /** The list stopped counting here. */ capped?: boolean
  /** What the total counts, when it is not the places the box counts. */ totalText?: string
}) {
  const id = useId()
  const anchor = useRef<HTMLElement | null>(null)
  const list = useRef<HTMLUListElement>(null)
  // The query it was closed on: typing on opens it again. What was typed before the box was drawn stays closed.
  const [closedOn, setClosedOn] = useState<string | null>(props.query)
  const [top, setTop] = useState(0)
  const [place, setPlace] = useState<MenuPlacement | null>(null)
  const { query, total, current } = props
  const open = query.trim() !== '' && total > 0 && closedOn !== query
  const close = (): void => setClosedOn(query)

  useLayoutEffect(() => {
    const box = anchor.current
    if (!open || !box) { setPlace(null); return }
    const measure = (): void => {
      // Its page put out of sight: the list goes with it.
      if (box.checkVisibility?.({ visibilityProperty: true }) === false) { setPlace(null); return }
      const rect = box.getBoundingClientRect()
      // From the box's left edge; from its right one where that would leave the window.
      const align = rect.left + Math.max(rect.width, WIDTH) > window.innerWidth - 8 ? 'end' : 'start'
      setPlace(placeMenu(rect, { width: window.innerWidth, height: window.innerHeight }, WIDTH, align, ROWS * ROW + FOOT + 10))
    }
    measure()
    const resized = new ResizeObserver(measure)
    resized.observe(box)
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    return () => { resized.disconnect(); window.removeEventListener('resize', measure); window.removeEventListener('scroll', measure, true) }
  }, [open])

  const height = Math.min(total * ROW, ROWS * ROW, Math.max(ROW, (place?.maxHeight ?? Infinity) - FOOT - 10))
  // The current row is kept in sight, moved no more than it takes; another query starts from the top.
  useEffect(() => {
    const box = list.current
    if (!box || current < 0) return
    if (current * ROW < box.scrollTop) box.scrollTop = current * ROW
    else if ((current + 1) * ROW > box.scrollTop + height) box.scrollTop = (current + 1) * ROW - height
    setTop(box.scrollTop)
  }, [open, query, current, height])

  const pick = (index: number): void => { close(); (props.onPick ?? props.onMove)(index) }
  /** A key in the find box: true when the list took it. */
  const key = (event: KeyboardEvent): boolean => {
    // An IME's Enter and Escape are its own (WebKit's keydown for them says 229, not isComposing).
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return false
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && query.trim() !== '' && total > 0) {
      event.preventDefault()
      if (!open) setClosedOn(null)
      else props.onMove(wrapIndex(current, total, event.key === 'ArrowDown' ? 1 : -1))
      return true
    }
    if (!open) return false
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return true }
    if (event.key !== 'Enter') return false
    // Nothing is current yet, or ⇧↩: the box's own ↩ decides.
    if (event.shiftKey || current < 0) { close(); return false }
    event.preventDefault()
    pick(current)
    return true
  }

  const first = Math.max(0, Math.floor(top / ROW) - 2)
  const shown = open ? Array.from({ length: Math.max(0, Math.min(total, first + ROWS + 5) - first) }, (_, i) => first + i) : []
  const terms = props.terms ?? [query]
  const target = typeof document === 'undefined' ? null : anchor.current?.closest('.pg-workbench') ?? document.body
  const stop = (event: { stopPropagation(): void }): void => event.stopPropagation()
  const drop = open && target ? createPortal(
    // Drawn over everything, so nothing clips it; a press in it is not a press on what holds the find box.
    <div data-pg-overlay="" data-find-skip="" data-testid="find-drop" onClick={stop} onKeyDown={stop}
      // The keyboard stays in the box.
      onMouseDown={(event) => { event.preventDefault(); event.stopPropagation() }}
      style={place ? { position: 'fixed', left: place.left, width: place.width, ...(place.above ? { bottom: window.innerHeight - place.top } : { top: place.top }) } : { position: 'fixed', visibility: 'hidden' }}
      className="pg-pop-in z-[105] flex flex-col overflow-hidden rounded-card border border-solid border-border bg-popover font-sans text-popover-foreground shadow-[var(--pg-shadow-popup)]">
      <ul ref={list} id={id} role="listbox" aria-label={t('find.list')} onScroll={(event) => setTop(event.currentTarget.scrollTop)} style={{ height }} className="relative m-[5px] mb-0 overflow-y-auto overscroll-contain [scrollbar-width:thin]">
        <li role="presentation" aria-hidden="true" style={{ height: total * ROW }} />
        {shown.map((i) => {
          const one = props.hit(i)
          // The deepest keys say where it is; the whole path on hover.
          const path = one.path && one.path.length > 4 ? ['…', ...one.path.slice(-3)] : one.path
          return (
            <li key={i} id={`${id}-${i}`} role="option" aria-selected={i === current} aria-setsize={total} aria-posinset={i + 1} data-testid="find-drop-row" onClick={() => pick(i)} title={one.path && one.path.length > 1 ? one.path.join(' › ') : undefined}
              style={{ top: i * ROW, height: ROW }} className={cn('absolute inset-x-0 flex cursor-pointer items-center gap-2.5 whitespace-nowrap rounded-control px-2.5 text-[12.5px]', i === current ? 'bg-[var(--pg-sel)]' : 'hover:bg-[var(--pg-hover)]')}>
              {one.at !== undefined && <span className="w-9 shrink-0 text-right font-mono text-[11.5px] tabular-nums text-muted-foreground">{one.at}</span>}
              {one.lead !== undefined && <span className="min-w-[72px] shrink-0 text-xs text-muted-foreground">{one.lead}</span>}
              {path && path.length > 0 && <span className="min-w-0 truncate font-mono">{path.map((step, k) => <span key={k}>{k > 0 && <span className="px-1.5 text-muted-foreground">›</span>}{lit(step, terms)}</span>)}</span>}
              {one.text !== undefined && <span className={cn('min-w-0 truncate font-mono text-[12px]', path && path.length > 0 ? 'ml-auto max-w-[50%] shrink-0 pl-3 text-muted-foreground' : 'flex-1')}>{one.unlit ? one.text.slice(0, CUT) : lit(one.text, terms)}</span>}
              {one.note !== undefined && <span className="ml-auto shrink-0 text-xs text-muted-foreground">{one.note}</span>}
              {i === current && <kbd aria-hidden="true" className="shrink-0 rounded-tiny border border-solid border-border px-1.5 font-sans text-[11px] text-muted-foreground">↩</kbd>}
            </li>
          )
        })}
      </ul>
      <p className="mt-[5px] flex shrink-0 items-center justify-between gap-3 border-t border-solid border-border px-3.5 text-xs text-muted-foreground" style={{ height: FOOT }}>
        <span className="tabular-nums" data-testid="find-drop-total">{props.totalText ?? (props.capped ? t('find.total_more', { count: total }) : tn('find.total', total))}</span><span aria-hidden="true" className="whitespace-nowrap">{t('find.keys')}</span>
      </p>
    </div>, target) : null

  return {
    open, key, drop, close,
    /** On the find box: the list stands under it. */
    anchor: (el: HTMLElement | null): void => { anchor.current = el },
    input: {
      autoComplete: 'off', 'aria-haspopup': 'listbox' as const, 'aria-controls': open ? id : undefined, 'aria-activedescendant': open && current >= 0 ? `${id}-${current}` : undefined,
      onBlur: close, onClick: () => setClosedOn(null),
    },
  }
}
