// Small pieces every Vault / Argo CD / Jenkins pane uses: the one-sentence problem note (with the way to fix it),
// the list column frame, quiet empty states, a name cut in its middle, and "open in browser" (through the workbench's
// leave check).
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { ExternalLink, RefreshCw, RotateCw, Search } from 'lucide-react'

import { askToLeave, PRIMARY_BUTTON, TEXT_BUTTON, usePinned } from '../components/page'
import { cn } from '../features/workbench/cn'
import { wrapIndex } from '../features/workbench/useComboList'
import { settingsRouteHash } from '../settings/settingsRoute'
import { useAutoRetry } from './autoRetry'
import { fixableHere } from './ConnectHere'
import { FixHere } from './fixHere'
import { AdminCopy, IdaasFix, RoleSwitch } from '../settings/IdaasLogin'
import { isIdaasRefusal } from '../settings/idaasApi'
import { useEntrance, useSettle, useTicked, type RowMotion } from './motion'
import { errorCode, errorText, tokenRefused, type Place } from './opsApi'
import { tn } from '../lib/i18n'
import { o } from './ops.strings'

export const LINK = 'text-primary underline-offset-2 hover:underline disabled:opacity-50'

/** What went wrong in one sentence, and the one thing to do about it. A problem a changed address or credential can
 *  fix is fixed right here: the module opens the connection in place (no trip to Settings). A platform token that
 *  expired or was refused has one way out, 换令牌 (Settings › 连接与凭据 › 平台, its form open). A network problem is read
 *  again by itself once the network may be back (`useAutoRetry`); meanwhile the note says so after the problem,
 *  calmly. What reads by itself is `onAutoRetry`, else `onRetry`: only the read that failed, again, so nothing the
 *  owner set up moves (their page, what they typed, a sheet open over it). */
/** `lead`: what failed, said before the reason (SLS: `AP · PROD · <logstore> 查询失败：`). A flat line (no card); `centred`:
 *  inside an ErrorBlock, the sentence over its actions, 重试 the page's one dark button. */
export function ProblemNote(props: { error: unknown; place?: Place | null; onRetry?(): void; onAutoRetry?(): void; testId?: string; lead?: string; centred?: boolean }): ReactElement {
  const code = errorCode(props.error)
  const fix = useContext(FixHere)
  const fixable = fixableHere(props.error)
  const reconnecting = useAutoRetry(props.error, props.onAutoRetry ?? props.onRetry)
  const retry = props.onRetry && (props.centred
    ? <button type="button" className={PRIMARY_BUTTON} onClick={props.onRetry}><RotateCw aria-hidden="true" />{o('common.retry')}</button>
    : <button type="button" className={LINK} onClick={props.onRetry}>{o('common.retry')}</button>)
  return (
    <div role="alert" data-testid={props.testId ?? 'ops-problem'} data-code={code ?? undefined}
      className={props.centred ? 'flex flex-col items-center gap-4 text-[13px]' : 'flex flex-wrap items-center gap-x-3 gap-y-1 py-1 text-[13px]'}>
      <span className={props.centred ? 'max-w-[30em] text-balance leading-[1.5] text-muted-foreground' : 'flex min-w-0 flex-1 items-baseline gap-2 text-foreground'}>
        {!props.centred && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 -translate-y-px self-center rounded-round bg-[var(--pg-err)]" />}
        <span className="min-w-0">
          {props.lead}{props.centred ? hostsInMono(errorText(props.error)) : errorText(props.error)}
          {reconnecting && <span className="ml-2 text-muted-foreground" data-testid="ops-reconnecting">{o('common.reconnecting')}</span>}
        </span>
      </span>
      <span className={props.centred ? 'flex flex-wrap items-center justify-center gap-x-3 gap-y-2' : 'contents'}>
        {props.centred && retry}
        {(code === 'IDAAS_LOGIN_REQUIRED' || code === 'IDAAS_ROLE_REQUIRED' || code === 'ROLE_REFUSED' || isIdaasRefusal(code)) && <IdaasFix code={code!} className={LINK} onDone={props.onRetry} />}
        {isIdaasRefusal(code) && <AdminCopy error={props.error} className={cn(LINK, 'inline-flex items-center gap-1')} testId="ops-idaas-copy-admin" />}
        {code === 'ROLE_DENIED' && <RoleSwitch error={props.error} className={LINK} />}
        {fixable && code !== 'IDAAS_LOGIN_REQUIRED' && code !== 'IDAAS_ROLE_REQUIRED' && (fix
          ? <button type="button" className={LINK} onClick={() => fix(props.error)} data-testid="ops-fix-here">{o('connect.fix_here')}</button>
          // Outside the module (a pane shown by itself) there is no place to open: Settings is the way.
          : <a className={LINK} href={settingsRouteHash({ section: 'connections' })}>{o('common.go_settings')}</a>)}
        {tokenRefused(props.error) && <a className={LINK} href={settingsRouteHash({ section: 'connections', platform: true })} data-testid="ops-renew-token">{o('creds.plat_renew')}</a>}
        {!props.centred && retry}
      </span>
    </div>
  )
}

const HOST = /([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d+)?)/i

/** A reason with every host name in it (`vault.sa-qat.example.invalid`) drawn in mono, as the error page shows it (PLAN S5). */
export function hostsInMono(text: string): ReactNode {
  const parts = text.split(HOST)
  return parts.length === 1 ? text : parts.map((part, index) => (index % 2 === 1 ? <span key={index} className="font-mono text-[12.5px]" data-testid="problem-host">{part}</span> : part))
}

/** A page that could not be shown, centred (RULES.md): a red ring with "!", what failed (16/650), why (13, ink-2), and
 *  what to do. No mascot: an error is not an empty page. */
export function ErrorBlock(props: { title: string; titleId?: string; children?: ReactNode; testId?: string; className?: string }): ReactElement {
  return (
    <section aria-labelledby={props.titleId} className={cn('m-auto flex w-full max-w-[440px] flex-col items-center text-center', props.className)} data-testid={props.testId}>
      <span aria-hidden="true" className="mb-3 grid h-9 w-9 place-items-center rounded-round border-[1.5px] border-solid border-[var(--pg-err)] text-[17px] font-bold leading-none text-[var(--pg-err)]">!</span>
      <h2 id={props.titleId} className="text-[16px] font-[650] leading-tight text-foreground">{props.title}</h2>
      {props.children !== undefined && <div className="mt-1.5 flex w-full flex-col items-center">{props.children}</div>}
    </section>
  )
}

/** A read that failed where the whole page would be: the ErrorBlock around the problem note (its reason, its fixes, 重试). */
export function CentredProblem(props: { title: string; error: unknown; place?: Place | null; onRetry?(): void; testId?: string }): ReactElement {
  return <ErrorBlock title={props.title}><ProblemNote centred error={props.error} place={props.place} onRetry={props.onRetry} testId={props.testId} /></ErrorBlock>
}

/** The problem note for a place that gives it no entrance of its own: it swaps in, and answers its 重试 (and a read by
 *  itself, ProblemNote's `onAutoRetry`) with a moving light while the read runs and a shake when it failed again (each
 *  gives whether it read; one that works replaces the note). */
export function ArrivingProblem(props: { error: unknown; place?: Place | null; onRetry?(): Promise<boolean>; onAutoRetry?(): Promise<boolean>; testId?: string
  /** Inside an ErrorBlock: the sentence over its actions (ProblemNote's `centred`). */ centred?: boolean }): ReactElement {
  const [running, setRunning] = useState(false)
  const [failed, setFailed] = useState(false)
  const look = useSettle(running, failed)
  const arrived = useEntrance(null, true)
  const answered = (read: (() => Promise<boolean>) | undefined) => read && ((): void => {
    if (running) return // a second 重试 while one is reading does not start a second read
    setRunning(true); setFailed(false)
    void read().then((ok) => { if (!ok) setFailed(true) }, () => setFailed(true)).finally(() => setRunning(false))
  })
  return (
    // Under reduced motion the moving light does not run, so a retry that is reading shows a ring instead.
    <div className={cn('rounded-card', arrived && 'pg-swap-in', look, running && 'motion-reduce:ring-2 motion-reduce:ring-primary/50')} aria-busy={running || undefined} data-state={running ? 'working' : look === 'pg-fail' ? 'failed' : undefined}>
      <ProblemNote error={props.error} place={props.place} onRetry={answered(props.onRetry)} onAutoRetry={answered(props.onAutoRetry)} testId={props.testId} centred={props.centred} />
    </div>
  )
}

/** The list column (RULES.md: the page's own surface, a line to its right): an optional title with a quiet line under
 *  it (a page whose header already names the list passes none), a find box 30 high (named for a screen reader, with
 *  no hint text inside it; the list's actions beside it when there is no title), then the rows. */
export function ListColumn(props: { title?: string; detail?: ReactNode; find?: { value: string; label: string; onChange(value: string): void }; action?: ReactNode; children: ReactNode; testId: string
  /** Beside the search box (a filter button), and under it (the filter itself). */
  findExtra?: ReactNode; under?: ReactNode
  /** Narrow, where the list scrolls with the page: the find box stays at the top while the list is in view (owner
   *  2026-12-06). The filter it opens scrolls away with the rows: pinned too, it would cover most of them. */
  pinFind?: boolean
  /** The quiet line stands beside the title, not under it. */
  oneLine?: boolean }): ReactElement {
  const pin = usePinned<HTMLDivElement>(props.find?.value)
  const titled = props.title !== undefined
  // The rows found stand right under the box: ↑↓ light one and ↩ opens it, the keyboard staying in the box.
  const rows = useRef<HTMLDivElement>(null)
  const [typing, setTyping] = useState(false)
  const [at, setAt] = useState(0)
  const [lit, setLit] = useState<string | undefined>(undefined)
  const id = useId()
  const finding = typing && (props.find?.value.trim() ?? '') !== ''
  const found = (): HTMLElement[] => [...(rows.current?.querySelectorAll<HTMLElement>('[data-list-row]') ?? [])]
  useLayoutEffect(() => setAt(0), [props.find?.value])
  // The rows are the page's own, drawn by it: the lit one is marked on them after each drawing.
  useLayoutEffect(() => {
    let now: string | undefined
    found().forEach((row, i, all) => {
      const on = finding && i === Math.min(at, all.length - 1)
      row.toggleAttribute('data-list-at', on)
      if (on) { row.id ||= `${id}-${i}`; now = row.id }
    })
    setLit(now)
  })
  const keys = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (!finding || event.nativeEvent.isComposing || event.keyCode === 229) return
    const all = found()
    const current = Math.min(at, all.length - 1)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const next = wrapIndex(current, all.length, event.key === 'ArrowDown' ? 1 : -1)
      if (next < 0) return
      setAt(next)
      all[next]!.scrollIntoView?.({ block: 'nearest' })
    } else if (event.key === 'Enter' && all[current]) { event.preventDefault(); all[current].click() }
  }
  const find = props.find && (
    <div className={cn('flex items-center gap-1.5 px-3', titled ? 'mb-2' : 'pb-1.5 pt-2.5')}>
      <label className="relative block min-w-0 flex-1">
        <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--pg-ink-3)]" />
        <input type="search" aria-label={props.find.label} value={props.find.value} onChange={(event) => { setTyping(true); props.find?.onChange(event.target.value) }}
          onFocus={() => setTyping(true)} onBlur={() => setTyping(false)} onKeyDown={keys} aria-activedescendant={lit}
          className="h-[30px] w-full rounded-control border border-solid border-border bg-background pl-8 pr-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/30" />
      </label>
      {props.findExtra}
      {!titled && props.action}
    </div>
  )
  return (
    <aside data-testid={props.testId} className="flex w-[var(--pg-list-w,300px)] shrink-0 flex-col border-r border-solid border-border bg-background max-md:w-full max-md:border-r-0">
      {titled && (
        <div className={cn('flex gap-2 px-4 pb-2 pt-4', props.oneLine ? 'items-center' : 'items-start')}>
          <div className={cn('min-w-0 flex-1', props.oneLine && 'flex items-baseline gap-2')}>
            <h2 className={cn('truncate text-[14.5px] font-[650]', props.oneLine && 'max-w-full shrink-0')}>{props.title}</h2>
            {props.detail && <p className={cn('truncate text-xs text-muted-foreground', !props.oneLine && 'mt-0.5')}>{props.detail}</p>}
          </div>
          {props.action}
        </div>
      )}
      {props.pinFind ? <div ref={pin} className={cn('max-md:bg-background max-md:sticky max-md:top-0 max-md:z-10', titled && 'max-md:-mt-2 max-md:pt-2')} data-testid="list-find">{find}</div> : find}
      {props.under}
      <div ref={rows} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 [&_[data-list-at]]:bg-[var(--pg-sel)] [&_[data-list-at]]:after:shrink-0 [&_[data-list-at]]:after:text-xs [&_[data-list-at]]:after:text-muted-foreground [&_[data-list-at]]:after:content-['↩']">{props.children}</div>
    </aside>
  )
}

export function GroupLabel(props: { children: ReactNode }): ReactElement {
  return <div className="px-2.5 pb-1 pt-3 text-[12px] font-medium text-[var(--pg-ink-3)]">{props.children}</div>
}

export function ListRow(props: { selected: boolean; onClick(): void; children: ReactNode; trailing?: ReactNode; indent?: number; testId?: string; title?: string; /** Its list's marks (motion.ts). */ motion?: RowMotion }): ReactElement {
  return (
    <button type="button" data-list-row="" onClick={props.onClick} data-testid={props.testId} title={props.title} aria-current={props.selected ? 'true' : undefined}
      style={props.indent || props.motion?.style ? { ...props.motion?.style, ...(props.indent ? { paddingLeft: 10 + props.indent * 14 } : {}) } : undefined}
      className={cn(props.motion?.className, 'mt-px flex min-h-8 w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-[13px] transition-colors',
        props.selected ? 'bg-[var(--pg-sel)] font-semibold' : 'hover:bg-[var(--pg-hover)]')}>
      <span className="min-w-0 flex-1 truncate">{props.children}</span>
      {props.trailing && <span className="shrink-0 text-xs">{props.trailing}</span>}
    </button>
  )
}

export function Quiet(props: { children: ReactNode; testId?: string }): ReactElement {
  return <p data-testid={props.testId} className="px-4 py-6 text-center text-sm text-muted-foreground">{props.children}</p>
}

/** Loading, shaped like what is coming (list rows or a detail's blocks), pulsing; the words stay for screen readers. */
export function Skeleton(props: { kind: 'rows' | 'detail'; count?: number; testId?: string; /** How it is shown (a wait that should not flash: `pg-ops-wait`). */ className?: string }): ReactElement {
  const bar = 'block rounded-tiny bg-muted animate-pulse motion-reduce:animate-none'
  const delay = (i: number) => ({ animationDelay: `${i * 70}ms` })
  return (
    <div role="status" data-testid={props.testId ?? 'ops-skeleton'} className={cn(props.kind === 'rows' ? 'flex flex-col gap-1 px-2 py-2' : 'flex flex-col gap-4 px-6 py-5', props.className)}>
      <span className="sr-only">{o('common.loading')}</span>
      {props.kind === 'rows'
        ? Array.from({ length: props.count ?? 9 }, (_, i) => (
          <div key={i} aria-hidden="true" className="flex h-8 items-center gap-2.5 px-2">
            <span className={cn(bar, 'h-2.5 w-2.5 rounded-round')} style={delay(i)} />
            <span className={cn(bar, 'h-3')} style={{ ...delay(i), width: `${46 + ((i * 37) % 40)}%` }} />
          </div>
        ))
        : <>
          <div aria-hidden="true" className="flex flex-col gap-2"><span className={cn(bar, 'h-5 w-2/5')} /><span className={cn(bar, 'h-3 w-1/4')} style={delay(1)} /></div>
          <div aria-hidden="true" className="flex flex-col gap-[11px]">{[0, 1, 2, 3, 4, 5, 6].map((i) => <span key={i} className={cn(bar, 'h-3')} style={{ ...delay(i + 2), width: `${88 - ((i * 23) % 45)}%` }} />)}</div>
        </>}
    </div>
  )
}

/** A detail's head (RULES.md: flat, no mark): the name on one line (18/650) with `badge` beside it (a version), where it
 *  is on the line under, and its actions. */
export function DetailHeader(props: { title: ReactNode; badge?: ReactNode; where?: ReactNode; actions?: ReactNode
  /** `where` stands beside the title, and goes under it only where there is no room. */
  oneLine?: boolean }): ReactElement {
  return (
    <header className="flex flex-wrap items-start gap-x-4 gap-y-2">
      {/* At least 320 px for the name (or the whole row): the actions go under it before a long name is cut to a stub. */}
      <div className={cn('min-w-[min(100%,320px)] flex-1', props.oneLine && 'flex flex-wrap items-baseline gap-x-3')}>
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h1 className="min-w-0 truncate text-[18px] font-[650] leading-[1.35] tracking-[-0.005em]">{props.title}</h1>
          {props.badge !== undefined && <span className="shrink-0 text-[12.5px] font-medium text-muted-foreground">{props.badge}</span>}
        </div>
        {props.where && <p className={cn(!props.oneLine && 'mt-1', 'flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-[12.5px] text-[var(--pg-ink-3)]')}>{props.where}</p>}
      </div>
      {props.actions && <div className="flex flex-wrap items-center gap-2">{props.actions}</div>}
    </header>
  )
}

/** The longest cut of `text` that `fits`: about 55 % of what is kept from its start, the rest from its end, joined by
 *  「…」 (a secret's lane is its end: `payment-gatewa…-uat-lane-e`). The whole text when it fits. */
export function middleCut(text: string, fits: (shown: string) => boolean): string {
  if (fits(text)) return text
  let low = 1
  let high = text.length - 1
  let best = '…'
  while (low <= high) {
    const kept = (low + high) >> 1
    const head = Math.ceil(kept * 0.55)
    const cut = `${text.slice(0, head)}…${text.slice(text.length - (kept - head))}`
    if (fits(cut)) { best = cut; low = kept + 1 } else high = kept - 1
  }
  return best
}

let measurer: CanvasRenderingContext2D | null | undefined
/** How wide a text is in `el`'s font (null where nothing can measure: jsdom). */
function textWidth(el: HTMLElement): ((text: string) => number) | null {
  if (measurer === undefined) measurer = document.createElement('canvas').getContext('2d')
  if (!measurer) return null
  const style = getComputedStyle(el)
  const context = measurer
  context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
  return (text) => context.measureText(text).width
}

/** One line of a long name: cut in its middle only when it does not fit (and again on every resize), the whole name
 *  then in `title` and the accessible name. The text is set here, not by React, so the whole is measured first. */
export function MiddleCut(props: { text: string; className?: string }): ReactElement {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const fit = (): void => {
      el.textContent = props.text
      el.removeAttribute('title')
      el.removeAttribute('aria-label')
      // Nothing laid out (hidden, jsdom) or it fits: the whole name.
      if (el.clientWidth === 0 || el.scrollWidth <= el.clientWidth + 1) return
      const width = textWidth(el)
      if (!width) return
      const room = el.clientWidth - 2
      el.textContent = middleCut(props.text, (shown) => width(shown) <= room)
      el.title = props.text
      el.setAttribute('aria-label', props.text)
    }
    fit()
    // The parent's width (a row's), and the window's: a cut name inside something as wide as its text (a title beside
    // its version) does not grow by itself when there is room again.
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit)
    watch?.observe(el.parentElement ?? el)
    window.addEventListener('resize', fit)
    return () => { watch?.disconnect(); window.removeEventListener('resize', fit) }
  }, [props.text])
  return <span ref={ref} data-text={props.text} className={cn('block min-w-0 overflow-hidden whitespace-nowrap', props.className)} />
}

/** A time as the page shows it: month-day hour:minute, local (`12-28 16:42`); '' when there is none. */
export function clock(at: number | string | null | undefined): string {
  if (at === null || at === undefined || at === '') return ''
  const time = new Date(typeof at === 'number' ? at : Date.parse(at))
  if (!Number.isFinite(time.getTime())) return ''
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${two(time.getMonth() + 1)}-${two(time.getDate())} ${two(time.getHours())}:${two(time.getMinutes())}`
}

export function OpenInBrowser(props: { href: string | null; /** Said in place of 在浏览器打开 (what it opens). */ label?: string }): ReactElement | null {
  if (!props.href) return null
  // Quiet beside a page's main action: an icon and words, no box.
  return (
    <button type="button" onClick={() => askToLeave(props.href!)}
      className="inline-flex h-[30px] items-center gap-1.5 whitespace-nowrap rounded-control px-2.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-[var(--pg-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />{props.label ?? o('common.open_browser')}
    </button>
  )
}

/** Read again. When `onClick` gives back a promise the icon turns until it settles, then the button settles (or shakes
 *  when the promise gives `false`, a read that failed). `busy` turns it too, for a read started elsewhere. */
export function RefreshButton(props: { onClick(): unknown; busy?: boolean; /** Shows the word beside the icon, in a box (a page's top bar). */ label?: boolean; testId?: string }): ReactElement {
  const [running, setRunning] = useState(false)
  const [failed, setFailed] = useState(false)
  const busy = Boolean(props.busy) || running
  // Only a press whose answer is known settles or shakes: a read started elsewhere (the first one) only turns the icon.
  const look = useSettle(running, failed)
  const click = (): void => {
    const result = props.onClick()
    if (!(result instanceof Promise)) return
    setRunning(true); setFailed(false)
    result.then((ok) => { if (ok === false) setFailed(true) }, () => setFailed(true)).finally(() => setRunning(false))
  }
  // The end stays on while a read started elsewhere turns the icon: a poll landing in that moment does not replay it.
  return (
    <button type="button" aria-label={o('common.refresh')} title={o('common.refresh')} onClick={click} disabled={busy} data-testid={props.testId} data-state={busy ? 'working' : look === 'pg-fail' ? 'failed' : look === 'pg-done' ? 'done' : undefined}
      className={cn(props.label ? TEXT_BUTTON : 'inline-flex h-7 w-7 items-center justify-center rounded-control text-muted-foreground hover:bg-card/60 hover:text-foreground disabled:opacity-50', !running && look)}>
      <RefreshCw className={cn('h-3.5 w-3.5', busy && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />{props.label && o('common.refresh')}
    </button>
  )
}

/** A popup kept on screen while it fades out (`useLeave`): it can be neither clicked nor focused meanwhile. */
export function Leaving(props: { leaving: boolean; children: ReactNode }): ReactElement {
  return <div inert={props.leaving} className={cn('fixed inset-0 z-50', props.leaving && 'pg-leave')} data-leaving={props.leaving || undefined}>{props.children}</div>
}

/** A number (or short figure) that rolls in when it changes. */
export function Tick(props: { value: string | number }): ReactElement {
  const look = useTicked(props.value)
  return <span key={String(props.value)} className={look || undefined}>{props.value}</span>
}

/** A read still going after this long says so (Argo CD is read at most 3 times a second, PLAN D16b); a quick one says
 *  nothing. */
const SLOW_AFTER_MS = 1_500

/** The whole seconds the reads given to `track` have been going, once they passed SLOW_AFTER_MS (null before and once
 *  none is going). */
export function useSlowRead(): [number | null, <T>(read: Promise<T>) => Promise<T>] {
  const [since, setSince] = useState<number | null>(null)
  const [now, setNow] = useState(0)
  const going = useRef(0)
  // Once a second, on the read's own second: the words change no more often than that.
  useEffect(() => {
    if (since === null) return
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [since])
  const track = useCallback(<T,>(read: Promise<T>): Promise<T> => {
    if (going.current++ === 0) setSince(Date.now())
    return read.finally(() => { if (--going.current === 0) setSince(null) })
  }, [])
  const waited = since === null ? 0 : now - since
  return [since !== null && waited >= SLOW_AFTER_MS ? Math.floor(waited / 1000) : null, track]
}

/** What a long Argo CD read says, where its page shows it is loading. A screen reader hears it once, as it shows: the
 *  seconds then change with no announcement (a polite live region is read again on every change). */
export function SlowRead(props: { seconds: number | null; className?: string }): ReactElement | null {
  const [first, setFirst] = useState<number | null>(null)
  if (props.seconds !== null && first === null) setFirst(props.seconds)
  if (props.seconds === null && first !== null) setFirst(null)
  if (props.seconds === null) return null
  return <p role="status" aria-live={first === null || props.seconds === first ? 'polite' : 'off'} data-testid="argo-slow-read" className={cn('rounded-control bg-[var(--pg-ly-well)] px-2.5 py-2 text-xs leading-[1.55] text-muted-foreground', props.className)}>{o('argo.slow_read', { s: props.seconds })}</p>
}

/** "3 分钟前" from a time; re-renders once a minute so it stays true. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 60_000); return () => window.clearInterval(timer) }, [])
  return now
}

export function ago(at: number | string | null | undefined, now: number): string {
  if (at === null || at === undefined || at === '') return ''
  const time = typeof at === 'number' ? at : Date.parse(at)
  if (!Number.isFinite(time)) return ''
  const seconds = Math.max(0, Math.round((now - time) / 1000))
  if (seconds < 60) return o('time.just_now')
  if (seconds < 3600) return o('time.minutes', { n: Math.floor(seconds / 60) })
  if (seconds < 86_400) return o('time.hours', { n: Math.floor(seconds / 3600) })
  return tn('ops.time.days', Math.floor(seconds / 86_400))
}

export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  return minutes > 0 ? o('time.min_sec', { m: minutes, s: String(seconds % 60).padStart(2, '0') }) : o('time.sec', { s: seconds })
}
