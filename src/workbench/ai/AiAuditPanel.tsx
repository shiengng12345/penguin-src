// Settings › AI 操作记录: what the AI did through Penguin. The day in one sentence, the calls of each hour as bars,
// then every call newest first, by day; a row opens to its details. A call that was refused or failed stands out; the
// rest stay quiet. No secret value is ever in the log: arguments are kept as the shape of their names only.
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { ChevronDown, Search } from 'lucide-react'

import { FOCUS, ROW_BUTTON, Segmented, Sheet, StatusPill, usePinned } from '../components/page'
import { cn } from '../features/workbench/cn'
import { formatDate, t } from '../lib/i18n'
import { SettingsHead } from '../settings/parts'
import { envDotColour } from '../sites/envColour'
import { a, capabilityLabel, useAiLanguage, type AiKey } from './ai.strings'
import { clientName } from './AiConfirmHost'
import { auditSummary, listAudit, type AuditEntry, type AuditPage, type AuditSummary } from './aiApi'

const PAGE = 50
/** The list follows the log while its first page is shown. */
const REFRESH_MS = 10_000
const QUIET = new Set(['allowed', 'allowed_remembered', 'approved', 'owner'])

export const isProblem = (entry: AuditEntry): boolean => !QUIET.has(entry.decision) || entry.outcome === 'error'
const REFUSED = new Set(['rejected', 'denied', 'timed_out', 'unavailable', 'blocked_gate', 'importing'])
/** It ran, or was called wrongly, and failed: not one stopped before it ran (the same split as Rust's `kind` filter). */
const isFailure = (entry: AuditEntry): boolean => !REFUSED.has(entry.decision) && (entry.outcome === 'error' || entry.decision === 'error' || entry.decision === 'invalid')

function word(prefix: 'decision' | 'outcome', value: string): string {
  return (a(`${prefix}.${value}` as AiKey) as string | undefined) ?? value
}

/** What became of a call that was not simply done, in a few words; null when it was. */
function outcomeOf(entry: AuditEntry): { bad: boolean; text: string } | null {
  if (isFailure(entry)) return { bad: true, text: entry.decision === 'invalid' || entry.decision === 'error' ? a('audit.failed_why', { why: word('decision', entry.decision) }) : word('outcome', 'error') }
  if (isProblem(entry)) return { bad: false, text: word('decision', entry.decision) }
  return entry.outcome && entry.outcome !== 'ok' ? { bad: false, text: word('outcome', entry.outcome) } : null
}

function Row(props: { entry: AuditEntry; open: boolean; onToggle(): void }): ReactElement {
  const e = props.entry
  const problem = isProblem(e)
  const failure = isFailure(e)
  const place = e.site ? (e.env ? `${e.site} / ${e.env}` : e.site) : ''
  const title = e.title || capabilityLabel(e.capability).label
  const outcome = outcomeOf(e)
  const time = formatDate(new Date(e.at), { timeStyle: 'medium' })
  const took = e.durationMs != null && e.durationMs > 0 ? a('audit.duration', { ms: e.durationMs }) : ''
  return (
    <li className="relative border-t border-[var(--pg-ly-line-soft)]" data-testid="ai-audit-row" data-problem={problem}>
      {failure && <span aria-hidden="true" className="absolute inset-y-0 -left-2.5 w-[2px] bg-destructive" />}
      {/* One line; narrow, the place and the target go under the name. */}
      <button type="button" aria-expanded={props.open} onClick={props.onToggle} className={cn('flex min-h-[38px] w-full items-center gap-x-3 gap-y-0.5 text-left text-[12.5px] text-muted-foreground hover:bg-[var(--pg-hover)] max-md:flex-wrap max-md:py-1.5', FOCUS)}>
        <span className="w-[74px] shrink-0 font-mono" title={time}>{formatDate(new Date(e.at), { timeStyle: 'short' })}</span>
        <span className="w-[250px] shrink-0 truncate text-sm font-medium text-foreground max-lg:w-[180px] max-md:w-auto max-md:flex-1" title={title}>{title}</span>
        <span aria-hidden="true" className="hidden basis-full max-md:order-1 max-md:block" />
        <span className="w-[94px] shrink-0 truncate max-lg:w-[76px] max-md:order-1 max-md:ml-[86px]">{clientName(e.client)}</span>
        <span className="flex w-[104px] shrink-0 items-center gap-1.5 truncate max-md:order-1">
          {place && <><span aria-hidden="true" className="h-[7px] w-[7px] shrink-0 rounded-round" style={e.env ? { backgroundColor: envDotColour(e.env) } : undefined} /><span className="truncate">{place}</span></>}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono max-md:order-1" title={e.target ?? undefined}>{e.target}</span>
        {outcome && <span className={cn('shrink-0 font-semibold', outcome.bad ? 'text-destructive' : 'text-[var(--pg-ly-warn-ink)]')}>{outcome.text}</span>}
        <span className="w-[72px] shrink-0 whitespace-nowrap text-right font-mono max-md:order-1">{took}</span>
        <ChevronDown aria-hidden="true" className={cn('h-3.5 w-3.5 shrink-0 transition-transform motion-reduce:transition-none', props.open && 'rotate-180')} />
      </button>
      {props.open && (
        <dl className="pg-ly-open grid grid-cols-[92px_minmax(0,1fr)] gap-x-3 gap-y-1.5 mb-2 rounded-control bg-[var(--pg-ly-well)] px-4 py-3 text-xs" data-testid="ai-audit-detail">
          <dt className="text-muted-foreground">{a('audit.tool')}</dt><dd className="break-all font-mono">{e.tool}</dd>
          {e.target && <><dt className="text-muted-foreground">{a('audit.target')}</dt><dd className="break-all font-mono">{e.target}</dd></>}
          {e.operation && <><dt className="text-muted-foreground">{a('audit.operation')}</dt><dd className="break-words">{e.operation}</dd></>}
          {e.aiReason && <><dt className="text-muted-foreground">{a('audit.reason_label')}</dt><dd className="break-words">{e.aiReason}</dd></>}
          {e.payloadShape && <><dt className="text-muted-foreground">{a('audit.shape_label')}</dt><dd className="break-all font-mono text-[11.5px]">{e.payloadShape}</dd></>}
          {e.errorCode && <><dt className="text-muted-foreground">{a('audit.error_code')}</dt><dd className="font-mono text-destructive">{e.errorCode}</dd></>}
        </dl>
      )}
    </li>
  )
}

/** A sentence part with its number set in the display face (and in a colour when it says something went wrong). */
function Counted(props: { text: string; count: number; className?: string }): ReactElement {
  const [before, ...after] = props.text.split(String(props.count))
  return <>{before}<b className={cn('font-semibold text-foreground', props.className)}>{props.count}</b>{after.join(String(props.count))}</>
}

/** The day in one sentence: how many calls, and what became of them. */
function DaySentence(props: { day: AuditSummary | null }): ReactElement {
  const { day } = props
  if (day === null) return <>{a('audit.note')}</>
  if (day.total === 0) return <>{a('audit.day_none')}</>
  const parts: Array<[AiKey, number, string?]> = [['audit.day_done', day.done], ['audit.day_rejected', day.rejected, 'text-[var(--pg-ly-warn-ink)]'], ['audit.day_blocked', day.blocked, 'text-[var(--pg-ly-warn-ink)]'], ['audit.day_failed', day.failed, 'text-destructive']]
  const shown = parts.filter(([key, count]) => count > 0 || key === 'audit.day_done')
  return (
    <span data-testid="ai-audit-day">
      <Counted text={a('audit.day_used', { count: day.total })} count={day.total} />{a('audit.sep_lead')}
      {shown.map(([key, count, tone], index) => <span key={key}>{index > 0 && a('audit.sep')}<Counted text={a(key, { count })} count={count} className={tone} /></span>)}
      {a('audit.stop')}
    </span>
  )
}

/** Today's calls of each hour as bars; an hour in which one was refused or failed is in the colour of a problem. */
function HourChart(props: { day: AuditSummary | null }): ReactElement {
  const hours = props.day?.hours ?? []
  const most = Math.max(1, ...hours.map((hour) => hour.total))
  const now = new Date().getHours()
  return (
    <section aria-label={a('audit.per_hour')} title={a('audit.per_hour')} data-testid="ai-audit-hours" className="mb-3">
      <div className="flex h-12 items-end gap-[3px]" role="img" aria-label={props.day ? a('audit.day_used', { count: props.day.total }) : a('audit.per_hour')}>
        {Array.from({ length: 24 }, (_, hour) => {
          const count = hours[hour] ?? { total: 0, problems: 0 }
          return (
            <span key={hour} title={a('audit.hour_count', { hour, count: count.total })} data-testid={count.total > 0 ? 'ai-audit-bar' : undefined} data-problems={count.problems}
              className={cn('min-w-0 flex-1 rounded-tiny', count.total === 0 ? 'bg-[var(--pg-ly-line)]' : cn('pg-ly-grow', count.problems > 0 ? 'bg-destructive' : 'bg-primary'), hour === now && count.total === 0 && 'bg-muted-foreground/50')}
              style={{ height: count.total === 0 ? 3 : Math.max(6, Math.round((count.total / most) * 48)) }} />
          )
        })}
      </div>
      <div className="mt-1.5 flex justify-between text-[11px] text-muted-foreground" aria-hidden="true">
        {[0, 6, 12, 18, 24].map((hour) => <span key={hour}>{a('audit.hour', { hour })}</span>)}
      </div>
    </section>
  )
}

type Kind = 'all' | 'refused' | 'failed'

const dayOf = (at: number): number => new Date(at).setHours(0, 0, 0, 0)

function dayLabel(day: number): string {
  const today = new Date().setHours(0, 0, 0, 0)
  if (day === today) return a('audit.today')
  if (day === new Date(today).setDate(new Date(today).getDate() - 1)) return a('audit.yesterday')
  return formatDate(new Date(day), { dateStyle: 'medium' })
}

export function AiAuditPanel(): ReactElement {
  useAiLanguage()
  const [page, setPage] = useState<AuditPage | null>(null)
  const [day, setDay] = useState<AuditSummary | null>(null)
  const [failed, setFailed] = useState(false)
  const [offset, setOffset] = useState(0)
  const [kind, setKind] = useState<Kind>('all')
  const [text, setText] = useState('')
  const tools = usePinned<HTMLDivElement>(kind, text)
  const [open, setOpen] = useState<number | null>(null)
  const load = useCallback(async () => {
    // The day's counts are an extra: without them the list is still the list.
    void auditSummary(new Date().setHours(0, 0, 0, 0)).then(setDay).catch(() => setDay(null))
    try {
      setPage(await listAudit({ limit: PAGE, offset, kind: kind === 'all' ? undefined : kind, text: text.trim() || undefined }))
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }, [offset, kind, text])
  useEffect(() => {
    const timer = setTimeout(() => void load(), 150)
    return () => clearTimeout(timer)
  }, [load])
  // Live while the newest rows are on screen; on an older page the rows would move under the reader.
  const live = offset === 0 && !failed
  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => void load(), REFRESH_MS)
    return () => clearInterval(timer)
  }, [live, load])
  const filtered = kind !== 'all' || text.trim() !== ''
  const groups: Array<[number, AuditEntry[]]> = []
  for (const entry of page?.entries ?? []) {
    const at = dayOf(entry.at)
    const last = groups.at(-1)
    if (last && last[0] === at) last[1].push(entry)
    else groups.push([at, [entry]])
  }
  const pick = (next: Kind): void => { setKind(next); setOffset(0) }
  return (
    <div data-testid="ai-audit">
      <SettingsHead title={a('audit.title')} lead={<DaySentence day={day} />}>
        <StatusPill tone={live ? 'ok' : 'neutral'} live={live} dot>{a(live ? 'audit.live' : 'audit.not_live')}</StatusPill>
      </SettingsHead>
      <HourChart day={day} />
      {/* Pinned at the top of the page as the list scrolls under it (owner 2026-12-06). */}
      <div ref={tools} className="sticky top-0 z-10 -mx-7 -mt-2 mb-1.5 flex flex-wrap items-center gap-2.5 bg-[var(--pg-ly-canvas)] px-7 py-2 max-md:-mx-4 max-md:px-4" data-testid="ai-audit-tools">
        <label className="relative min-w-[220px] flex-1">
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          {/* No hint text inside the field: the magnifier says what it is, its name is for a screen reader. */}
          <input type="search" value={text} aria-label={a('audit.search')} onChange={(event) => { setText(event.target.value); setOffset(0) }}
            className="h-[34px] w-full rounded-control border border-[var(--pg-ly-line)] bg-card pl-9 pr-3 text-sm shadow-[var(--pg-ly-shadow)] outline-none focus-visible:ring-2 focus-visible:ring-ring/30" data-testid="ai-audit-search" />
        </label>
        <Segmented<Kind> label={a('audit.kind')} value={kind} onChange={pick} testId="ai-audit-kind"
          options={[{ value: 'all', label: a('audit.kind_all') }, { value: 'refused', label: a('audit.kind_refused') }, { value: 'failed', label: a('audit.kind_failed') }]} />
      </div>
      {failed && <p role="alert" className="mb-3 text-sm text-destructive">{a('audit.load_failed')} <button type="button" className={cn(ROW_BUTTON, 'ml-2')} onClick={() => void load()}>{t('common.retry')}</button></p>}
      {page && page.total === 0 && <Sheet className="px-4 py-6 text-center text-sm text-muted-foreground" testId="ai-audit-empty">{a(filtered ? 'audit.none_match' : 'audit.empty')}</Sheet>}
      {groups.map(([at, entries], index) => (
        <section key={at} aria-label={dayLabel(at)} data-testid="ai-audit-day-group" className="mb-4">
          <h3 className="flex min-h-[38px] flex-wrap items-center gap-x-3 text-sm font-semibold">{dayLabel(at)}
            {index === 0 && <span className="text-[12.5px] font-normal text-muted-foreground">{a('audit.note')}</span>}</h3>
          <ul>{entries.map((entry) => <Row key={entry.id} entry={entry} open={open === entry.id} onToggle={() => setOpen(open === entry.id ? null : entry.id)} />)}</ul>
        </section>
      ))}
      {page && page.entries.length > 0 && (
        <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
          <span className="flex-1">{a('audit.range', { from: page.offset + 1, to: page.offset + page.entries.length, total: page.total })}</span>
          <button type="button" className={ROW_BUTTON} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>{a('audit.newer')}</button>
          <button type="button" className={ROW_BUTTON} disabled={page.offset + page.entries.length >= page.total} onClick={() => setOffset(offset + PAGE)}>{a('audit.older')}</button>
        </div>
      )}
    </div>
  )
}
