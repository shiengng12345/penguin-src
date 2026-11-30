// Small pieces every Vault / Argo CD / Jenkins pane uses: the one-sentence problem note (with the way to fix it),
// the list column frame, quiet empty states, and "open in browser" (through the workbench's leave check).
import { useContext, useEffect, useState, type ReactElement, type ReactNode } from 'react'
import { ExternalLink, RefreshCw, Search } from 'lucide-react'

import { askToLeave, TEXT_BUTTON, Tile } from '../components/page'
import { cn } from '../features/workbench/cn'
import { gateOpenSase } from '../ai/aiApi'
import { settingsRouteHash } from '../settings/settingsRoute'
import { useAutoRetry } from './autoRetry'
import { fixableHere } from './ConnectHere'
import { SYSTEM_TONE, systemIcon } from './ConnectionPanel'
import { FixHere } from './fixHere'
import { IdaasFix } from '../settings/IdaasLogin'
import { useEntrance, useSettle, useTicked, type RowMotion } from './motion'
import { errorCode, errorText, type OpsSystem, type Place } from './opsApi'
import { o } from './ops.strings'

export const LINK = 'text-primary underline-offset-2 hover:underline disabled:opacity-50'

/** What went wrong in one sentence, and the one thing to do about it. A problem a changed address or credential can
 *  fix is fixed right here: the module opens the connection in place (no trip to Settings). A network problem is read
 *  again by itself once the network may be back (`useAutoRetry`); meanwhile the note says so after the problem,
 *  calmly. What reads by itself is `onAutoRetry`, else `onRetry`: only the read that failed, again, so nothing the
 *  owner set up moves (their page, what they typed, a sheet open over it). */
/** `lead`: what failed, said before the reason (SLS: `AP · PROD · <logstore> 查询失败：`). */
export function ProblemNote(props: { error: unknown; place?: Place | null; onRetry?(): void; onAutoRetry?(): void; testId?: string; lead?: string }): ReactElement {
  const code = errorCode(props.error)
  const fix = useContext(FixHere)
  const fixable = fixableHere(props.error)
  const reconnecting = useAutoRetry(props.error, props.onAutoRetry ?? props.onRetry)
  return (
    <div role="alert" data-testid={props.testId ?? 'ops-problem'} data-code={code ?? undefined}
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-card border border-destructive/30 bg-[var(--pg-ly-bad-soft,var(--color-card))] px-3 py-2 text-sm">
      <span className="min-w-0 flex-1 text-foreground">
        {props.lead}{errorText(props.error)}
        {reconnecting && <span className="ml-2 text-muted-foreground" data-testid="ops-reconnecting">{o('common.reconnecting')}</span>}
      </span>
      {(code === 'IDAAS_LOGIN_REQUIRED' || code === 'IDAAS_ROLE_REQUIRED') && <IdaasFix code={code} className={LINK} onDone={props.onRetry} />}
      {code === 'SASE_REQUIRED' && <button type="button" className={LINK} onClick={() => void gateOpenSase().catch(() => undefined)}>{o('common.open_sase')}</button>}
      {fixable && code !== 'IDAAS_LOGIN_REQUIRED' && code !== 'IDAAS_ROLE_REQUIRED' && (fix
        ? <button type="button" className={LINK} onClick={() => fix(props.error)} data-testid="ops-fix-here">{o('connect.fix_here')}</button>
        // Outside the module (a pane shown by itself) there is no place to open: Settings is the way.
        : <a className={LINK} href={settingsRouteHash({ section: 'connections' })}>{o('common.go_settings')}</a>)}
      {props.onRetry && <button type="button" className={LINK} onClick={props.onRetry}>{o('common.retry')}</button>}
    </div>
  )
}

/** The problem note for a place that gives it no entrance of its own: it swaps in, and answers its 重试 (and a read by
 *  itself, ProblemNote's `onAutoRetry`) with a moving light while the read runs and a shake when it failed again (each
 *  gives whether it read; one that works replaces the note). */
export function ArrivingProblem(props: { error: unknown; place?: Place | null; onRetry?(): Promise<boolean>; onAutoRetry?(): Promise<boolean>; testId?: string }): ReactElement {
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
      <ProblemNote error={props.error} place={props.place} onRetry={answered(props.onRetry)} onAutoRetry={answered(props.onAutoRetry)} testId={props.testId} />
    </div>
  )
}

/** The list column, a surface of its own between the bar and the page: a title, a quiet line under it, a find box
 *  (named for a screen reader, with no hint text inside it), then the rows. */
export function ListColumn(props: { title: string; detail?: ReactNode; find?: { value: string; label: string; onChange(value: string): void }; action?: ReactNode; children: ReactNode; testId: string
  /** Beside the search box (a filter button), and under it (the filter itself). */
  findExtra?: ReactNode; under?: ReactNode }): ReactElement {
  return (
    <aside data-testid={props.testId} className="pg-ly-tree flex w-[300px] shrink-0 flex-col border-r border-border max-md:w-full max-md:border-r-0">
      <div className="flex items-start gap-2 px-4 pb-2 pt-4">
        <div className="min-w-0 flex-1">
          <h2 className="pg-ly-display truncate text-[15px] font-bold">{props.title}</h2>
          {props.detail && <p className="mt-0.5 truncate text-xs text-muted-foreground">{props.detail}</p>}
        </div>
        {props.action}
      </div>
      {props.find && (
        <div className="mx-3 mb-2 flex gap-1.5">
          <label className="relative block min-w-0 flex-1">
            <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <input type="search" aria-label={props.find.label} value={props.find.value} onChange={(event) => props.find?.onChange(event.target.value)}
              className="h-8 w-full rounded-control border border-[var(--pg-ly-line,var(--color-border))] bg-card pl-8 pr-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/30" />
          </label>
          {props.findExtra}
        </div>
      )}
      {props.under}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">{props.children}</div>
    </aside>
  )
}

export function GroupLabel(props: { children: ReactNode }): ReactElement {
  return <div className="px-2.5 pb-1 pt-3 text-xs font-medium text-muted-foreground">{props.children}</div>
}

export function ListRow(props: { selected: boolean; onClick(): void; children: ReactNode; trailing?: ReactNode; indent?: number; testId?: string; title?: string; /** Its list's marks (motion.ts). */ motion?: RowMotion }): ReactElement {
  return (
    <button type="button" onClick={props.onClick} data-testid={props.testId} title={props.title} aria-current={props.selected ? 'true' : undefined}
      style={props.indent || props.motion?.style ? { ...props.motion?.style, ...(props.indent ? { paddingLeft: 10 + props.indent * 14 } : {}) } : undefined}
      className={cn(props.motion?.className, 'mt-0.5 flex min-h-8 w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-sm transition-colors',
        props.selected ? 'bg-card font-semibold shadow-[0_1px_2px_rgb(0_0_0_/_14%),0_6px_14px_-8px_rgb(0_0_0_/_30%)]' : 'hover:bg-card/50')}>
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
          <div aria-hidden="true" className="grid grid-cols-3 gap-3">{[0, 1, 2].map((i) => <span key={i} className={cn(bar, 'h-16 rounded-card')} style={delay(i + 2)} />)}</div>
          <div aria-hidden="true" className="flex flex-col gap-2.5">{[0, 1, 2, 3, 4].map((i) => <span key={i} className={cn(bar, 'h-3')} style={{ ...delay(i + 5), width: `${92 - i * 11}%` }} />)}</div>
        </>}
    </div>
  )
}

/** A detail's head: the system's mark (the colour it keeps everywhere), the name, where it is, and its actions. */
export function DetailHeader(props: { title: ReactNode; where?: ReactNode; actions?: ReactNode; system?: OpsSystem }): ReactElement {
  return (
    <header className="flex flex-wrap items-start gap-3.5">
      {props.system && <Tile icon={systemIcon(props.system)} tone={SYSTEM_TONE[props.system]} className="mt-0.5 h-11 w-11 rounded-card shadow-[var(--pg-ly-shadow)] [&>svg]:h-[22px] [&>svg]:w-[22px]" />}
      <div className="min-w-0 flex-1">
        <h1 className="pg-ly-display break-all text-[22px] font-bold leading-7">{props.title}</h1>
        {props.where && <p className="mt-1 text-[13px] text-muted-foreground">{props.where}</p>}
      </div>
      {props.actions && <div className="flex flex-wrap items-center gap-2">{props.actions}</div>}
    </header>
  )
}

export function OpenInBrowser(props: { href: string | null }): ReactElement | null {
  if (!props.href) return null
  // Quiet beside a page's main action: an icon and words, no box.
  return (
    <button type="button" onClick={() => askToLeave(props.href!)}
      className="inline-flex h-[34px] items-center gap-1.5 whitespace-nowrap rounded-control px-2.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-[var(--pg-ly-well)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />{o('common.open_browser')}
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
  return o('time.days', { n: Math.floor(seconds / 86_400) })
}

export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  return minutes > 0 ? o('time.min_sec', { m: minutes, s: String(seconds % 60).padStart(2, '0') }) : o('time.sec', { s: seconds })
}
