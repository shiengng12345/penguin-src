// 结构对比's small shared pieces: the centred modal, the leave-then-mark helper the layouts use, the count-up number.
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { X } from 'lucide-react'

import { ICON_BUTTON } from '../../components/page'
import { useModalFocus } from '../../components/page/DataTable'
import { cn } from '../../features/workbench/cn'
import { t } from '../../lib/i18n'
import { motionWanted, useClosing } from '../motion'
import type { StructureMark } from '../opsLocal'
import type { SiteView } from './structureView'

/** What every 样子 draws from: the site's view, and the page's 不用补 and copy. */
export interface LayoutProps { view: SiteView; filter: string; filtering: boolean; onSkip(mark: StructureMark): void; onCopy(text: string, what: string): void }

/** How long a key, block or service takes to fold away before it is marked 不用补. */
export const OUT_MS = 180

/** A centred modal (never a side drawer), full screen below sm (640); centred at 728. Escape, × or the scrim close it, fading out. */
export function StructureModal(props: { title: string; onClose(): void; children: ReactNode; foot?: ReactNode; testId: string; width?: number }): ReactElement {
  const panel = useRef<HTMLElement>(null)
  const { leaving, close } = useClosing(props.onClose)
  useModalFocus(panel, close)
  return (
    // One row as tall as the window: the panel's `100%` is then the window's height, so a long body scrolls inside it.
    <div inert={leaving} className="pg-structure-modal fixed inset-0 z-50 grid grid-rows-[minmax(0,1fr)] place-items-center p-6 max-sm:p-0">
      <div className={cn('pg-scrim-in absolute inset-0 bg-[var(--pg-scrim)]', leaving && 'pg-leave')} onClick={close} aria-hidden="true" />
      <section ref={panel} role="dialog" data-pg-popup="" aria-modal="true" aria-label={props.title} data-testid={props.testId} style={{ width: `min(${props.width ?? 480}px, 100%)` }}
        className={cn('pg-dialog-in relative flex max-h-[min(760px,100%)] flex-col overflow-hidden rounded-popup border border-[var(--pg-ly-line)] bg-card shadow-[var(--pg-shadow-popup)] max-sm:h-full max-sm:max-h-none max-sm:!w-full max-sm:rounded-tiny max-sm:border-0', leaving && 'pg-leave')}>
        <header className="flex shrink-0 items-center gap-3 border-b border-[var(--pg-ly-line)] px-5 py-3.5 max-sm:px-4">
          <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold">{props.title}</h2>
          <button type="button" data-pg-close="" aria-label={t('common.closeNamed', { name: props.title })} onClick={close} className={ICON_BUTTON}><X className="h-4 w-4" aria-hidden="true" /></button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5 pt-4 text-[12.5px] max-sm:px-4">{props.children}</div>
        {props.foot && <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-[var(--pg-ly-line)] px-5 py-3 max-sm:px-4">{props.foot}</footer>}
      </section>
    </div>
  )
}

/** Where keyboard focus goes when the focused 不用补 button's key (or block, or service) is taken away: the next key of
 * the same service, else that service's toggle (for a whole service, the next service's). */
function focusAfter(from: Element): HTMLElement | null {
  const gone = from.closest('[data-testid="structure-key"], [data-testid="structure-group"], [data-testid="structure-service"]')
  const service = gone?.closest('[data-testid="structure-service"]')
  if (!gone || !service) return null
  if (gone === service) return service.nextElementSibling?.querySelector<HTMLElement>('[aria-expanded]') ?? null
  const after = [...service.querySelectorAll<HTMLElement>('[data-testid="structure-key"] button')]
    .find((button) => !gone.contains(button) && Boolean(gone.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING))
  return after ?? service.querySelector<HTMLElement>('[aria-expanded]')
}

/**
 * Marking 不用补 from a layout: what was marked folds away first (its `out` key gets the leaving class for OUT_MS),
 * then the mark is made. With reduced motion it is made at once. A mark still folding when the layout goes (a site
 * tab or 样子 change) is made then, never lost. Focus on the 不用补 pressed moves on to the next key, not the page's start.
 */
export function useSkip(onSkip: (mark: StructureMark) => void): { out: ReadonlySet<string>; skip(key: string, mark: StructureMark): void } {
  const [out, setOut] = useState<ReadonlySet<string>>(new Set())
  const pending = useRef(new Map<string, { timer: number; mark: StructureMark; onSkip(mark: StructureMark): void }>())
  useEffect(() => () => {
    for (const one of pending.current.values()) { window.clearTimeout(one.timer); one.onSkip(one.mark) }
    pending.current.clear()
  }, [])
  return {
    out,
    skip: (key, made) => {
      if (out.has(key) || pending.current.has(key)) return
      const from = document.activeElement?.closest('[data-testid^="structure-skip"]') ?? null
      const mark = (): void => {
        pending.current.delete(key)
        if (from && document.activeElement === from) focusAfter(from)?.focus({ preventScroll: true })
        onSkip(made)
      }
      if (!motionWanted()) { mark(); return }
      setOut((now) => new Set(now).add(key))
      const timer = window.setTimeout(() => {
        mark()
        setOut((now) => { const next = new Set(now); next.delete(key); return next })
      }, OUT_MS)
      pending.current.set(key, { timer, mark: made, onSkip })
    },
  }
}

/** A number that counts from its last value (at first `initial`) to the new one (at once with reduced motion). */
export function useCountUp(value: number, initial = value): number {
  const [shown, setShown] = useState(initial)
  const from = useRef(initial)
  useEffect(() => {
    const start = from.current
    from.current = value
    if (start === value || !motionWanted() || typeof requestAnimationFrame !== 'function') { setShown(value); return }
    const began = performance.now()
    const ms = Math.abs(value - start) > 20 ? 700 : 300
    let frame = 0
    const tick = (now: number): void => {
      const p = Math.min(1, (now - began) / ms)
      setShown(Math.round(start + (value - start) * (1 - (1 - p) ** 3)))
      if (p < 1) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [value])
  return shown
}

/** The chevron the layouts turn as they open. */
export function Chevron(props: { className?: string }): ReactElement {
  return <svg viewBox="0 0 24 24" className={props.className} aria-hidden="true"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /></svg>
}
