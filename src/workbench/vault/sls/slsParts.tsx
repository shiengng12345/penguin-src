// Small pieces the log viewer's parts share: a button that opens a panel under it, a choice row, a field type badge.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'

import { FOCUS } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { useLeave, useListMotion } from '../motion'
import { paint } from './slsColour'
import { LEVEL_WORDS } from './slsState'

/** 彩色 (`colour`): levels, statuses and value kinds (slsColour.paint). 黑白: ERROR red, WARN amber, the rest as it is. */
export function tinted(text: string, colour: boolean): ReactNode {
  if (colour) return paint(text)
  const parts = text.split(LEVEL_WORDS)
  if (parts.length === 1) return text
  return parts.map((part, i) => (i % 2 === 1
    ? <span key={i} className={cn('font-semibold', /^WARN/.test(part) ? 'text-[var(--pg-ly-warn-ink)]' : 'text-destructive')}>{part}</span>
    : part))
}

/** 查不到 (info, blue) or 范围不完整 (warn, amber): one line over the list saying what the list below is. */
export function SlsNote(props: { tone: 'info' | 'warn'; title: string; children: ReactNode; action?: ReactNode; testId: string }): ReactElement {
  return (
    <div role="status" data-testid={props.testId} className={cn('flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--pg-ly-line-soft)] px-3 py-2 text-[12.5px] leading-[18px]', props.tone === 'warn' ? 'bg-[var(--pg-ly-warn-soft)]' : 'bg-[var(--pg-ly-info-soft)]')}>
      <b className={props.tone === 'warn' ? 'text-[var(--pg-ly-warn-ink)]' : 'text-[var(--pg-ly-info)]'}>{props.title}</b>
      <span className="min-w-0 flex-1 text-foreground">{props.children}</span>
      {props.action}
    </div>
  )
}

/** A narrow window: no side list (it is `max-md:hidden`). */
export const narrow = (): boolean => typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 767px)').matches
export const CHOICE = 'flex min-h-8 w-full min-w-0 items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-[13px] outline-none hover:bg-[var(--pg-ly-well)] focus-visible:bg-[var(--pg-ly-well)] focus-visible:ring-2 focus-visible:ring-ring/40'
export const FIND = 'h-8 w-full rounded-control border border-[var(--pg-ly-line)] bg-card px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/30'
/** A 26px square icon button in a bar. */
export const SQUARE = `inline-flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-control border border-[var(--pg-ly-line)] bg-card text-muted-foreground transition-colors hover:text-foreground hover:bg-[var(--pg-ly-well)] disabled:opacity-50 [&>svg]:h-3.5 [&>svg]:w-3.5 ${FOCUS}`
/** A 30px bar button with words. */
export const BAR = `inline-flex h-[30px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-control border border-[var(--pg-ly-line)] bg-card px-2.5 text-[12.5px] font-medium text-foreground transition-colors hover:bg-[var(--pg-ly-well)] disabled:opacity-50 [&>svg]:h-3.5 [&>svg]:w-3.5 [&>svg]:shrink-0 ${FOCUS}`

const ARRIVED: readonly string[] = ['x']
const NOT_THERE: readonly string[] = []

/**
 * The class of one thing that just appeared or changed (`what`; null, undefined and false are "not there"): it rises
 * once (or moves as `look` says: a number rolls), then the class is taken off, so nothing plays again
 * when a kept tab or page is shown again. What is there on the first drawing does not move. A list of one in the shared
 * vocabulary (motion.ts), so a page out of sight marks nothing.
 */
export function useArrive(what: unknown, look = 'pg-rise-item'): string {
  const seen = useRef({ what, n: 0 })
  if (!Object.is(seen.current.what, what)) seen.current = { what, n: seen.current.n + 1 }
  const there = what !== null && what !== undefined && what !== false
  return useListMotion(`arrive:${seen.current.n}`, seen.current.n > 0 && there ? ARRIVED : NOT_THERE).row('x').className && look
}

/** A dialog is open on screen (the time, 前后文, ⌘K): the page's shortcuts wait, or they would act on the page under it.
 *  One left open where the app hid it (another module, a page kept out of sight, a hidden tab) or fading out is not. */
export const dialogOpen = (): boolean => [...document.querySelectorAll('[aria-modal="true"]')].some((one) => !one.closest('[hidden], .hidden, [data-shown="false"], [inert]'))

/** Arrow keys move between a panel's `[data-choice]` items. */
export function arrows(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const panel = (event.currentTarget as HTMLElement).closest('[data-pop-panel]')
  const items = [...(panel?.querySelectorAll<HTMLElement>('[data-choice]') ?? [])]
  if (items.length === 0) return
  event.preventDefault()
  const at = items.indexOf(document.activeElement as HTMLElement)
  const next = at < 0 ? (event.key === 'ArrowDown' ? 0 : items.length - 1) : Math.min(items.length - 1, Math.max(0, at + (event.key === 'ArrowDown' ? 1 : -1)))
  items[next]!.focus()
}

/** In a modal dialog that is not around `box`: one opened from inside a panel (a refusal's 切换角色) and drawn elsewhere
 *  on the page. A press or Escape there is the dialog's own, and must not close the panel under it (which would take
 *  the dialog away with it). */
const inDialogOver = (box: HTMLElement | null, target: EventTarget | null): boolean => {
  const dialog = target instanceof Element ? target.closest('[aria-modal="true"]') : null
  return dialog !== null && !dialog.contains(box)
}

/** A button that opens a panel under it; outside click or Escape closes it (focus back on the button). */
export function Pop(props: { trigger: ReactNode; label: string; title?: string; className: string; open: boolean; onOpenChange(open: boolean): void; children: ReactNode; testId: string; align?: 'left' | 'right'; panelClassName?: string }): ReactElement {
  const box = useRef<HTMLDivElement>(null)
  const { open, onOpenChange } = props
  // Closing fades the panel out instead of taking it away at once.
  const { shown, leaving } = useLeave(open)
  // The side it opens to: the one asked for, unless the panel would be cut there by what scrolls or clips around it
  // (the log list's edge), then the other one.
  const [side, setSide] = useState<'left' | 'right'>(props.align ?? 'left')
  // And no taller than the room under its button there: a long one scrolls inside instead of being cut.
  const [room, setRoom] = useState<number | null>(null)
  // Where neither side fits, it slides along its button until it is whole again.
  const [slide, setSlide] = useState(0)
  useLayoutEffect(() => {
    if (!open) { setSide(props.align ?? 'left'); return }
    const panel = box.current?.querySelector<HTMLElement>(':scope > [data-pop-panel]')
    if (!panel || !box.current) return
    let clip: DOMRect = new DOMRect(0, 0, window.innerWidth, window.innerHeight)
    for (let at = box.current.parentElement; at; at = at.parentElement) {
      const style = getComputedStyle(at)
      if ([style.overflowX, style.overflow].some((one) => one && one !== 'visible')) { clip = at.getBoundingClientRect(); break }
    }
    const button = box.current.getBoundingClientRect()
    const width = Math.max(panel.offsetWidth, panel.getBoundingClientRect().width)
    setRoom(Math.max(160, clip.bottom - button.bottom - 14))
    const fitsLeftward = button.right - width >= clip.left
    const fitsRightward = button.left + width <= clip.right
    const asked = props.align ?? 'left'
    setSide(asked === 'right' ? (fitsLeftward || !fitsRightward ? 'right' : 'left') : (fitsRightward || !fitsLeftward ? 'left' : 'right'))
    setSlide(fitsLeftward || fitsRightward ? 0 : 8 + (asked === 'right' ? clip.left - (button.right - width) : button.left + width - clip.right))
  }, [open, shown, props.align])
  useEffect(() => {
    if (!open) return
    const away = (event: MouseEvent): void => { if (!box.current?.contains(event.target as Node) && !inDialogOver(box.current, event.target)) onOpenChange(false) }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [open, onOpenChange])
  const escape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || !open || inDialogOver(box.current, event.target)) return
    event.stopPropagation()
    onOpenChange(false)
    box.current?.querySelector<HTMLElement>('[aria-expanded]')?.focus()
  }
  return (
    <div ref={box} className="relative" onKeyDown={escape}>
      <button type="button" aria-expanded={open} aria-label={props.label} title={props.title} onClick={() => onOpenChange(!open)} className={props.className} data-testid={props.testId}>{props.trigger}</button>
      {shown && (
        // Leaving: not clicked, focused or typed into (a second Enter must not pick again); it shrinks toward its button.
        // What scrolls is inside the panel that moves, not the panel itself.
        <div aria-hidden={leaving || undefined} inert={leaving} data-pop-panel data-side={side} className={cn('pg-ly-sheet pg-ly-open absolute top-full z-40 mt-1.5 flex max-h-[min(560px,75vh)] flex-col overflow-hidden', leaving && 'pg-leave', side === 'right' ? 'right-0 origin-top-right' : 'left-0 origin-top-left', props.panelClassName ?? 'min-w-[220px] max-w-[min(420px,90vw)]')} style={room === null ? undefined : { maxHeight: `min(560px, 75vh, ${room}px)`, [side === 'right' ? 'marginRight' : 'marginLeft']: slide ? -slide : undefined }} data-testid={`${props.testId}-panel`}>
          <div className="flex min-h-0 flex-col overflow-y-auto p-1.5">{props.children}</div>
        </div>
      )}
    </div>
  )
}

/** An index field's type as the SLS console marks it: t(ext), l(ong), d(ouble), j(son). */
export function TypeBadge(props: { type: string }): ReactElement {
  const letter = (props.type[0] ?? 't').toLowerCase()
  const tone = letter === 'l' || letter === 'd' ? 'bg-[var(--pg-ly-ok-soft)] text-[var(--pg-ly-ok-ink)]' : letter === 'j' ? 'bg-[var(--pg-ly-violet-soft)] text-[var(--pg-ly-violet)]' : 'bg-[var(--pg-ly-info-soft)] text-[var(--pg-ly-info)]'
  return <span aria-hidden="true" className={cn('grid h-4 w-4 shrink-0 place-items-center rounded-tiny font-mono text-[10px] font-bold', tone)}>{letter}</span>
}

export function GroupHead(props: { children: ReactNode; className?: string }): ReactElement {
  return <h4 className={cn('flex items-center gap-1.5 px-2 pb-1 pt-2 text-[11.5px] font-semibold text-muted-foreground', props.className)}>{props.children}</h4>
}
