// Settings › AI 操作记录: what the AI did through Penguin. The day in one sentence, the calls of each hour as bars,
// then every call newest first, by day; a row opens to its details. A call that was refused or failed stands out; the
// rest stay quiet. No secret value is ever in the log: arguments are kept as the shape of their names only.
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { Activity, ArrowUpRight, ChevronDown, Landmark, Layers, Link2, RadioTower, Rocket, Search, SlidersHorizontal, Wrench } from 'lucide-react'

import { PageHead, ROW_BUTTON, Segmented, Sheet, StatusPill, Tag, Tile, usePinned, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import { formatDate, t } from '../lib/i18n'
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

const MODULE_MARK: Record<string, [ReactElement, LayerTone]> = {
  client: [<ArrowUpRight />, 'accent'], rest: [<Link2 />, 'info'], broker: [<RadioTower />, 'ok'], vault: [<Landmark />, 'accent'],
  argocd: [<Rocket />, 'violet'], jenkins: [<Wrench />, 'info'], sites: [<Layers />, 'neutral'], settings: [<SlidersHorizontal />, 'neutral'],
}

/** What became of a call, in a few words. */
function outcomeOf(entry: AuditEntry): { tone: LayerTone; text: string } {
  if (isFailure(entry)) return { tone: 'bad', text: entry.decision === 'invalid' || entry.decision === 'error' ? a('audit.failed_why', { why: word('decision', entry.decision) }) : word('outcome', 'error') }
  if (isProblem(entry)) return { tone: 'warn', text: word('decision', entry.decision) }
  return entry.outcome ? { tone: entry.outcome === 'ok' ? 'ok' : 'neutral', text: word('outcome', entry.outcome) } : { tone: 'neutral', text: word('decision', entry.decision) }
}

function Row(props: { entry: AuditEntry; open: boolean; onToggle(): void }): ReactElement {
  const e = props.entry
  const problem = isProblem(e)
  const failure = isFailure(e)
  const place = e.site ? (e.env ? `${e.site} / ${e.env}` : e.site) : ''
  const title = e.title || capabilityLabel(e.capability).label
  const [mark, tone] = MODULE_MARK[e.capability.split('.')[0] ?? ''] ?? [<Activity />, 'neutral' as LayerTone]
  const outcome = outcomeOf(e)
  return (
    <li className={cn('relative border-t border-[var(--pg-ly-line-soft)]', failure && 'bg-[var(--pg-ly-bad-soft)]/40')} data-testid="ai-audit-row" data-problem={problem}>
      {failure && <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px] bg-destructive" />}
      <button type="button" aria-expanded={props.open} onClick={props.onToggle} className="flex w-full items-start gap-3 px-4 py-2.5 text-left hover:bg-[var(--pg-ly-well)]/60">
        <Tile icon={mark} tone={failure ? 'bad' : tone} />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold">{title}</span>
          <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <Tag>{clientName(e.client)}</Tag>
            {place && <Tag tone="accent">{place}</Tag>}
            {e.target && <span className="break-all font-mono">{e.target}</span>}
            {e.durationMs != null && e.durationMs > 0 && <span className="whitespace-nowrap">{a('audit.duration', { ms: e.durationMs })}</span>}
          </span>
        </span>
        <span className="flex shrink-0 flex-col items-end gap-1">
          <StatusPill tone={outcome.tone}>{outcome.text}</StatusPill>
          <span className="flex items-center gap-1 text-xs text-muted-foreground">{formatDate(new Date(e.at), { timeStyle: 'medium' })}<ChevronDown aria-hidden="true" className={cn('h-3.5 w-3.5 transition-transform motion-reduce:transition-none', props.open && 'rotate-180')} /></span>
        </span>
      </button>
      {props.open && (
        <dl className="pg-ly-open grid grid-cols-[92px_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-t border-dashed border-[var(--pg-ly-line)] bg-[var(--pg-ly-well)] px-4 py-3 pl-[58px] text-xs" data-testid="ai-audit-detail">
          <dt className="text-muted-foreground">{a('audit.tool')}</dt><dd className="break-all font-mono">{e.tool}</dd>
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
  return <>{before}<b className={cn('pg-ly-display text-[15px] font-bold text-foreground', props.className)}>{props.count}</b>{after.join(String(props.count))}</>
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
function HourChart(props: { day: AuditSummary | null; live: boolean }): ReactElement {
  const hours = props.day?.hours ?? []
  const most = Math.max(1, ...hours.map((hour) => hour.total))
  const now = new Date().getHours()
  return (
    <Sheet label={a('audit.per_hour')} testId="ai-audit-hours" className="px-4 pb-3 pt-3.5">
      <div className="mb-3 flex items-center gap-2">
        <h3 className="flex-1 text-sm font-semibold">{a('audit.per_hour')}</h3>
        <StatusPill tone={props.live ? 'ok' : 'neutral'} live={props.live} dot>{a(props.live ? 'audit.live' : 'audit.not_live')}</StatusPill>
      </div>
      <div className="flex h-[72px] items-end gap-[3px]" role="img" aria-label={props.day ? a('audit.day_used', { count: props.day.total }) : a('audit.per_hour')}>
        {Array.from({ length: 24 }, (_, hour) => {
          const count = hours[hour] ?? { total: 0, problems: 0 }
          return (
            <span key={hour} title={a('audit.hour_count', { hour, count: count.total })} data-testid={count.total > 0 ? 'ai-audit-bar' : undefined} data-problems={count.problems}
              className={cn('min-w-0 flex-1 rounded-tiny', count.total === 0 ? 'bg-[var(--pg-ly-line)]' : cn('pg-ly-grow', count.problems > 0 ? 'bg-destructive' : 'bg-primary'), hour === now && count.total === 0 && 'bg-muted-foreground/50')}
              style={{ height: count.total === 0 ? 3 : Math.max(6, Math.round((count.total / most) * 72)) }} />
          )
        })}
      </div>
      <div className="mt-1.5 flex justify-between text-[11px] text-muted-foreground" aria-hidden="true">
        {[0, 6, 12, 18, 24].map((hour) => <span key={hour}>{a('audit.hour', { hour })}</span>)}
      </div>
    </Sheet>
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
      <PageHead icon={<Activity />} title={a('audit.title')} lead={<DaySentence day={day} />} />
      <HourChart day={day} live={live} />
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
        <Sheet key={at} label={dayLabel(at)} testId="ai-audit-day-group">
          <header className="px-4 py-3">
            <h3 className="text-sm font-semibold">{dayLabel(at)}</h3>
            {index === 0 && <p className="mt-px text-xs text-muted-foreground">{a('audit.note')}</p>}
          </header>
          <ul>{entries.map((entry) => <Row key={entry.id} entry={entry} open={open === entry.id} onToggle={() => setOpen(open === entry.id ? null : entry.id)} />)}</ul>
        </Sheet>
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
