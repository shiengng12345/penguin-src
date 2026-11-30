// 使用须知 (docs/upgrade/terms-and-mcp-intro-plan-2026-11-30.md, mock v8): after the Lark sign-in, before SASE. While the
// signed-in person has not accepted the current version, the app is not rendered at all (as the sign-in gate): a static
// backdrop and this page. 8 items, each ticked; 同意并继续 only once all 8 are; no ×, Esc or click outside; 不同意 quits
// Penguin (asked again next start). Rust keeps the record per Lark account (src-tauri/src/terms); the AI cannot accept.
// Motion B as the sign-in and SASE gates; reduced motion: nothing moves.
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { ArrowRight, Check, X } from 'lucide-react'

import { ThemedMascotImg } from '@/components/common/ThemedMascotImg'
import { useAppStore } from '@/lib/store'
import { cn } from '../features/workbench/cn'
import { ICON_BUTTON, LanguagePill, PRIMARY_BUTTON, TEXT_BUTTON, useModalFocus } from '../components/page'
import { languageTag, t, tOr, useLanguage } from '../lib/i18n'
import { workbenchThemeAttributes } from '../lib/theme'
import { motionWanted } from '../vault/motion'
import { GateBackdrop } from '../login/LoginGate'
import { hasBackend } from '../login/loginApi'
import { acceptTerms, quitPenguin, termsStatus, TERMS_ITEMS, type TermsView } from './termsApi'

const GATE_BUTTON = 'pg-ly-press h-[42px] px-5 text-[14px] font-semibold'
const RING = 2 * Math.PI * 22

/** The 8 items, read-only or tickable: the gate and Settings' 查看全文 show the same text. */
export function TermsItems(props: { ticked?: ReadonlySet<number>; onToggle?(item: number): void }): ReactElement {
  const group = (title: 'terms.group_duty' | 'terms.group_data', items: readonly number[]): ReactElement => (
    <>
      <h3 className="mb-0.5 mt-2.5 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground/80">{t(title)}</h3>
      {items.map((item) => {
        const on = props.ticked?.has(item) ?? false
        const text = (
          <span className="min-w-0">
            <span className="block text-[14px] font-semibold leading-[1.4]">{tOr(`terms.item${item}_t`, '')}</span>
            <span className="mt-0.5 block text-[12.5px] leading-[1.5] text-muted-foreground">{tOr(`terms.item${item}_d`, '')}</span>
          </span>
        )
        if (!props.onToggle) return <div key={item} className="flex gap-[13px] py-2.5">{text}</div>
        return (
          <label key={item} className="-mx-3 flex cursor-pointer gap-[13px] rounded-card px-3 py-[11px] hover:bg-muted" data-testid={`terms-item-${item}`}>
            <input type="checkbox" className="peer sr-only" checked={on} onChange={() => props.onToggle?.(item)} />
            <span aria-hidden="true" className={cn('mt-px grid h-[22px] w-[22px] shrink-0 place-items-center rounded-tip border-[1.6px] text-white peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring',
              on ? 'border-success bg-success' : 'border-border bg-card')}>
              <Check className={cn('h-3.5 w-3.5 stroke-[3]', on ? 'opacity-100' : 'opacity-0', on && motionWanted() && 'pg-pop-in')} />
            </span>
            {text}
          </label>
        )
      })}
    </>
  )
  return <>{group('terms.group_duty', TERMS_ITEMS.slice(0, 4))}{group('terms.group_data', TERMS_ITEMS.slice(4))}</>
}

function Ring(props: { count: number }): ReactElement {
  return (
    <span role="img" aria-label={t('terms.progress', { count: props.count })} className="relative h-10 w-10 shrink-0" data-testid="terms-ring">
      <svg viewBox="0 0 52 52" className="h-10 w-10 -rotate-90" aria-hidden="true">
        <circle cx="26" cy="26" r="22" fill="none" strokeWidth="5" className="stroke-border" />
        <circle cx="26" cy="26" r="22" fill="none" strokeWidth="5" strokeLinecap="round" className="stroke-success transition-[stroke-dashoffset] duration-300"
          strokeDasharray={RING.toFixed(1)} strokeDashoffset={(RING * (1 - props.count / TERMS_ITEMS.length)).toFixed(1)} />
      </svg>
      <b className="absolute inset-0 grid place-items-center text-[11px] font-bold" data-testid="terms-count">{props.count}/{TERMS_ITEMS.length}</b>
    </span>
  )
}

/** Settings › AI 接入's 查看全文: the same 8 items, read-only, in a centered popup (Esc, × or outside closes it). */
export function TermsTextDialog(props: { version: string; onClose(): void }): ReactElement {
  useLanguage()
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, props.onClose)
  const title = t('terms.full_title', { version: props.version })
  return (
    <div className="fixed inset-0 z-50 grid place-items-center overflow-auto p-4">
      <div className="pg-scrim-in absolute inset-0 bg-[rgba(20,24,30,0.42)]" onClick={props.onClose} aria-hidden="true" />
      <section ref={panel} role="dialog" aria-modal="true" aria-labelledby="terms-full-title" data-testid="terms-full"
        className="pg-dialog-in relative max-h-[calc(100vh-32px)] w-full max-w-[640px] overflow-auto rounded-card bg-card px-7 pb-6 pt-6 text-foreground shadow-[0_24px_64px_rgba(0,0,0,0.22)]">
        <button type="button" data-pg-close="" aria-label={t('common.closeNamed', { name: title })} onClick={props.onClose}
          className={cn(ICON_BUTTON, 'absolute right-[18px] top-[18px] rounded-control')}><X className="h-4 w-4" /></button>
        <h2 id="terms-full-title" className="pr-10 text-[20px] font-semibold">{title}</h2>
        <TermsItems />
      </section>
    </div>
  )
}

/** The page over the backdrop. */
export function TermsGatePage(props: { view: TermsView; onAccepted(next: TermsView): void }): ReactElement {
  useLanguage()
  const [moving] = useState(motionWanted)
  const [ticked, setTicked] = useState<ReadonlySet<number>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const left = TERMS_ITEMS.length - ticked.size
  const toggle = (item: number): void => setTicked((now) => {
    const next = new Set(now)
    if (!next.delete(item)) next.add(item)
    return next
  })
  const accept = async (): Promise<void> => {
    setBusy(true); setFailed(null)
    try { props.onAccepted(await acceptTerms()) } catch (error) { setFailed(t('terms.failed', { reason: error instanceof Error ? error.message : String(error) })) } finally { setBusy(false) }
  }
  const theme = workbenchThemeAttributes(useAppStore((state) => state.theme))
  return (
    <div className={cn('pg-workbench pg-layered pg-gate absolute inset-0 z-[75] flex overflow-auto bg-background/70 p-4 text-foreground backdrop-blur-[10px]', moving && 'pg-gate-in')}
      {...theme} lang={languageTag()} data-testid="terms-gate">
      <section role="alertdialog" aria-modal="true" aria-labelledby="terms-title" aria-describedby="terms-lead"
        className="pg-gate-sheet relative m-auto w-[640px] max-w-full overflow-hidden rounded-card bg-card shadow-[0_0_0_1px_rgba(0,0,0,0.04),0_30px_70px_rgba(0,0,0,0.22),0_2px_6px_rgba(0,0,0,0.06)]">
        <LanguagePill className="absolute right-4 top-3.5 z-[2]" />
        <header className="flex items-center gap-4 px-7 pb-[18px] pt-[26px] max-md:px-5">
          <div className={cn('h-[60px] w-[60px] shrink-0', moving && 'pg-gate-idle')}>
            <ThemedMascotImg pose="umbrella" alt="" draggable={false} className="h-full w-full object-contain" />
          </div>
          <div className="min-w-0 pr-24">
            <div className="text-[12px] tracking-[0.02em] text-muted-foreground">{t('terms.eyebrow')}</div>
            <h1 id="terms-title" className="mb-1 mt-0.5 text-[23px] font-semibold leading-[1.25] tracking-[-0.015em]">{t('terms.title')}</h1>
            <p id="terms-lead" className="m-0 text-[13.5px] text-muted-foreground">{t('terms.lead')}</p>
          </div>
        </header>
        <div className="px-7 pb-1.5 pt-1 max-md:px-5"><TermsItems ticked={ticked} onToggle={toggle} /></div>
        <p className="px-7 pb-3.5 text-[11.5px] text-muted-foreground/80 max-md:px-5">{t('terms.fine', { version: props.view.termsVersion })}</p>
        {failed && <p role="alert" className="pg-message-in px-7 pb-3 text-[13px] text-destructive max-md:px-5">{failed}</p>}
        <footer className="flex flex-wrap items-center gap-3 border-t border-border bg-muted/40 px-[26px] py-4 max-md:px-5">
          <button type="button" className={cn(TEXT_BUTTON, GATE_BUTTON)} disabled={busy} onClick={() => void quitPenguin()} data-testid="terms-quit">{t('terms.quit')}</button>
          <span className="flex-1" />
          <Ring count={ticked.size} />
          <button type="button" className={cn(PRIMARY_BUTTON, GATE_BUTTON)} disabled={left > 0 || busy} onClick={() => void accept()} data-testid="terms-agree">
            {left > 0 ? t('terms.left', { count: left }) : <>{t('terms.agree')}<ArrowRight /></>}
          </button>
        </footer>
      </section>
    </div>
  )
}

/** Wraps the app inside the sign-in gate (main.tsx): accepted (or a build without the terms), the app; else this gate. */
export function TermsGate(props: { children: ReactNode }): ReactElement {
  const [view, setView] = useState<TermsView | null>(null)
  useEffect(() => {
    if (!hasBackend()) return
    let alive = true
    // Not answered: the gate shows (同意 then says why it failed); 不同意 still quits.
    termsStatus().then((next) => { if (alive) setView(next) }, () => { if (alive) setView({ required: true, termsVersion: '', record: null }) })
    return () => { alive = false }
  }, [])
  if (!hasBackend() || view?.required === false) return <>{props.children}</>
  const theme = workbenchThemeAttributes(useAppStore.getState().theme)
  return (
    <div className="pg-workbench relative h-screen w-full overflow-hidden bg-background max-md:h-dvh" {...theme} data-testid="terms-gate-root">
      <GateBackdrop />
      {view && <TermsGatePage view={view} onAccepted={setView} />}
    </div>
  )
}
