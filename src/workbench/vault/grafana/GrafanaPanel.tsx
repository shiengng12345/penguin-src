// One Grafana panel as a card, every card the same size (the owner's rule): its title, what it measures, a status
// tag, one plain sentence, then the chart (or a compact table) and its legend. A panel Penguin cannot draw, or whose
// data source it cannot read, keeps the same card with the reason and a way to open it in the browser. The query
// runs once the card scrolls into view, through the page's limiter, and again whenever the range or a variable
// changes (an answer that arrives for an old range or old values is dropped).
// Motion (../motion.ts): a card whose query for what the owner asked is running carries a moving light (not while it
// waits its turn); what it then shows (a chart, a table, why not) comes in once, and the answer to a new question (a
// range, a value of a variable it uses) fades in over the old one. An answer read again on the 30-second beat moves
// nothing, and each entrance comes off once it has played.
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { ExternalLink } from 'lucide-react'

import { askToLeave, StatusPill, type LayerTone } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { useEntrance, type RowMotion } from '../motion'
import { errorText, grafanaQuery, type GrafanaJudged } from '../opsApi'
import { o, type OpsKey } from '../ops.strings'
import { Tick } from '../parts'
import { GrafanaChart } from './GrafanaChart'
import { panelSources, useCoverage, worstOf } from './GrafanaCoverage'
import { formatValue, isStatePanel, limitOf, readFrames, readPanel, stateOf, type PanelData, type Series, type Verdict } from './grafanaRead'
import type { PanelPlan } from './grafanaPlan'
import { whatKey } from './grafanaWords'

export type ReadKind = Verdict | 'error' | 'table' | 'unsupported' | 'state_ok' | 'state_bad' | 'state_recovered'

const TONE: Record<ReadKind | 'loading', LayerTone> = { steady: 'ok', spike: 'warn', rising: 'warn', near: 'warn', over: 'bad', state_ok: 'ok', state_bad: 'bad', state_recovered: 'warn', nodata: 'neutral', error: 'bad', table: 'neutral', unsupported: 'neutral', loading: 'neutral' }
const TABLE_TYPES = new Set(['stat', 'gauge', 'bargauge', 'table'])
const SHOWN_ROWS = 6

const whatWord = (key: string): string => o(`grafana.what.${key}` as OpsKey) // i18n-ignore: a catalog key
const tagWord = (kind: ReadKind | 'loading'): string => o(`grafana.tag.${kind}`) // i18n-ignore: a catalog key
const readWord = (verdict: Verdict, words: Record<string, string>): string => o(`grafana.read.${verdict}`, words) // i18n-ignore: a catalog key
const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
const lastOf = (s: Series): number | null => { for (let i = s.values.length - 1; i >= 0; i -= 1) if (s.values[i] !== null) return s.values[i]; return null }

type Answer = { state: 'loading' } | { state: 'ok'; data: PanelData } | { state: 'error'; error: unknown }

export function PanelCard(props: {
  panel: Record<string, unknown>
  plan: PanelPlan
  span: { from: number; to: number }
  limiter: (task: () => Promise<unknown>) => () => void
  /** The panel alone in Grafana, for "open in the browser". */
  href: string
  onRead(kind: ReadKind): void
  testId: string
  /** The panel a link named: scrolled to and ringed. */
  focused?: boolean
  /** The page's range as the owner chose it (the 30-second beat chooses nothing new). */
  range: string
  /** Its place among the page's cards (motion.ts). */
  motion?: RowMotion
  /** This panel as Rust's grafana_dashboard_read judged it (what the AI reads): its verdict and words win. */
  judged?: GrafanaJudged
}): ReactElement {
  const { panel, plan } = props
  const card = useRef<HTMLElement>(null)
  useEffect(() => { if (props.focused) card.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' }) }, [props.focused])
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (seen || !card.current) return
    const watcher = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) { setSeen(true); watcher.disconnect() } }, { rootMargin: '200px' })
    watcher.observe(card.current)
    return () => watcher.disconnect()
  }, [seen])

  const [answer, setAnswer] = useState<Answer>({ state: 'loading' })
  // What the owner asks of this card: the range, and its queries as the variables make them. The interval a growing
  // range changes on every beat is no new question, and a variable these queries do not use leaves the card alone.
  const asked = `${props.range}\u0000${plan.kind === 'query' ? JSON.stringify(plan.queries, (key, value: unknown) => (key === 'intervalMs' || key === 'maxDataPoints' ? undefined : value)) : plan.kind}`
  // The question the answer on the card is for, and how many questions it has answered: until it is the one asked,
  // the card is being worked on, from when its query starts (it may wait its turn behind six others).
  const [answered, setAnswered] = useState<{ asked: string; n: number } | null>(null)
  const [started, setStarted] = useState<string | null>(null)
  const planKey = plan.kind === 'query' ? JSON.stringify(plan.queries) : plan.kind
  useEffect(() => {
    if (!seen || plan.kind !== 'query') return
    let live = true
    const asking = asked
    const landed = (next: Answer): void => {
      if (!live) return
      setAnswer(next)
      setAnswered((was) => (was?.asked === asking ? was : { asked: asking, n: was ? was.n + 1 : 0 }))
    }
    const cancel = props.limiter(() => {
      if (live) setStarted(asking)
      return grafanaQuery(String(props.span.from), String(props.span.to), plan.queries)
        .then((result) => landed({ state: 'ok', data: readFrames(result.results as never) }), (error: unknown) => landed({ state: 'error', error }))
    })
    return () => { live = false; cancel() }
  // planKey stands for the plan's queries.
  }, [seen, planKey, props.span.from, props.span.to, asked]) // eslint-disable-line react-hooks/exhaustive-deps
  const working = seen && plan.kind === 'query' && started === asked && answered?.asked !== asked

  const title = String(panel.title ?? '')
  const type = String(panel.type ?? '')
  const unit = ((panel.fieldConfig as { defaults?: { unit?: string } } | undefined)?.defaults?.unit) ?? null
  const limit = limitOf(panel)
  const fmt = (value: number): string => { const f = formatValue(value, unit); return `${f.number}${f.unit}` }
  const key = whatKey(title)
  const description = typeof panel.description === 'string' && panel.description.trim() ? panel.description.trim() : key ? whatWord(key) : ''

  // What the card says: a kind for the tag and the page's count, and one sentence.
  let kind: ReadKind | 'loading' = 'loading'
  let sentence = o('grafana.verdict.loading')
  let data: PanelData | null = null
  if (plan.kind === 'unsupported') { kind = 'unsupported'; sentence = o('grafana.read.unsupported') }
  else if (plan.kind === 'source') { kind = 'error'; sentence = o('grafana.read.source', { name: plan.name }) }
  else if (plan.kind === 'empty') { kind = 'nodata'; sentence = o('grafana.read.nodata') }
  else if (answer.state === 'error') { kind = 'error'; sentence = o('grafana.read.error', { error: errorText(answer.error) }) }
  else if (answer.state === 'ok') {
    data = answer.data
    if (data.error && data.series.length === 0 && data.tables.length === 0) { kind = 'error'; sentence = o('grafana.read.error', { error: data.error }) }
    else if (data.series.length === 0 && data.tables.length > 0) { kind = 'table'; sentence = o('grafana.read.table', { n: data.tables[0].rows.length }) }
    else if (isStatePanel(panel) && data.series.some((s) => s.values.some((v) => v !== null))) {
      // A state panel (1 = Ready, 0 = Not Ready): its mapping says the state, never a number over a limit.
      const ends = data.series.flatMap((s) => { let i = s.values.length - 1; while (i >= 0 && s.values[i] === null) i--; return i < 0 ? [] : [{ v: s.values[i] as number, t: s.times[i] }] })
      const worst = ends.map((e) => ({ ...e, state: stateOf(panel, e.v) })).sort((a, b) => Number(b.state.bad) - Number(a.state.bad))[0]
      kind = worst.state.bad ? 'state_bad' : 'state_ok'
      const word = worst.state.ready ? o(worst.state.bad ? 'grafana.state.not_ready' : 'grafana.state.ready') : worst.state.text
      sentence = o('grafana.read.state', { word, text: worst.state.text, value: fmt(worst.v), at: clock(worst.t) })
    }
    else {
      const reading = readPanel(data.series, limit)
      kind = reading.verdict
      const words = { typical: fmt(reading.typical), peak: fmt(reading.peak), latest: fmt(reading.latest), at: clock(reading.peakAt), limit: limit === null ? '' : fmt(limit) }
      sentence = readWord(reading.verdict, words)
      if ((kind === 'steady' || kind === 'spike') && limit !== null && reading.peak < limit * 0.5) sentence += o('grafana.read.far', words)
    }
  }
  // What the AI reads wins: Rust's verdict, and its sentence when Rust wrote it whole in Chinese (「标题：…」), else
  // the page's words for Rust's verdict and numbers followed by Rust's Chinese notes (stale, end only…).
  // A table Rust read (state ok, verdict nodata) stays the card's table; a verdict the page cannot word stays the card's.
  const j = props.judged
  if (j && plan.kind === 'query' && (j.state === 'ok' || j.state === 'nodata') && typeof j.verdict === 'string' && j.verdict in TONE && !(j.state === 'ok' && j.verdict === 'nodata')) {
    const verdict = j.verdict as ReadKind
    const whole = `${j.title}：`
    let said: string | null = null
    if (j.sentence?.startsWith(whole)) said = j.sentence.slice(whole.length)
    else if (verdict === 'nodata') said = o('grafana.read.nodata')
    else if (j.typical != null && j.peak != null && !verdict.startsWith('state_')) {
      const num = (n: number | null | undefined): string => (typeof n === 'number' ? fmt(n) : o('grafana.tag.nodata'))
      const words = { typical: num(j.typical), peak: num(j.peak), latest: num(j.latest), at: j.peakAt ? clock(Date.parse(j.peakAt)) : '', limit: j.limit == null ? '' : fmt(j.limit) }
      said = readWord(verdict as Verdict, words)
      if ((verdict === 'steady' || verdict === 'spike') && j.limit != null && j.peak < j.limit * 0.5) said += o('grafana.read.far', words)
      if (j.notes?.length) said = [said, ...j.notes].join(' ')
    }
    if (said !== null) { kind = verdict; sentence = said }
  }
  // P3: an empty card says which empty it is, when the page knows its place.
  const coverage = useCoverage()
  const covered = kind === 'nodata' && coverage ? worstOf(panelSources(coverage, plan)) : null
  if (covered?.state === 'not_covered') sentence = o('grafana.cov.panel_not', { place: coverage!.place })
  else if (covered?.state === 'covered') sentence = o('grafana.cov.panel_covered', { place: coverage!.place })
  else if (covered?.state === 'down') sentence = o('grafana.cov.panel_down', { name: covered.name })
  const { onRead } = props
  useEffect(() => { if (kind !== 'loading') onRead(kind) }, [kind, onRead])

  const series = data?.series ?? []
  const asTable = TABLE_TYPES.has(type) || (series.length === 0 && (data?.tables.length ?? 0) > 0)
  const blocked = kind === 'unsupported' || (kind === 'error' && series.length === 0)
  const limitWords = limit !== null && !asTable ? o('grafana.read.limit', { limit: fmt(limit) }) : ''
  // What the card holds under its head: nothing yet, the way to the browser, a table, or a chart.
  const holds = blocked ? 'blocked' : asTable ? 'table' : kind === 'loading' || series.length === 0 ? 'none' : 'chart'
  // The first answer comes in (with what it holds); each answer to a new question after it fades in over the last one
  // (two names for the same fade, so switching restarts it without putting the chart up anew). Off once played.
  const landed = useEntrance(answered === null ? '' : `${holds}/${answered.n}`)
  const arrived = !landed || answered === null ? undefined : answered.n === 0 ? 'pg-swap-in' : answered.n % 2 === 1 ? 'pg-route-a' : 'pg-route-b'
  return (
    // The sheet's look as classes (the kit's `pg-ly-sheet` rule outranks them): the moving light's border and the
    // ring of a panel a link named are then drawn.
    <article ref={card} style={props.motion?.style} data-testid={props.testId} data-kind={kind} data-focused={props.focused ? 'true' : undefined} data-working={working ? 'true' : undefined} aria-label={title} aria-busy={working || undefined}
      className={cn(props.motion?.className, 'flex h-[300px] min-w-0 flex-col rounded-card border bg-card px-3.5 pb-2 pt-2.5 shadow-[var(--pg-ly-shadow)]', props.focused && 'ring-2 ring-primary', working && 'pg-working relative overflow-hidden')}>
      <header className="flex min-w-0 items-center gap-2">
        <h3 className="shrink-0 truncate text-sm font-bold" title={title}>{title}</h3>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={[description, limitWords].filter(Boolean).join(' · ')} data-testid={`${props.testId}-what`}>
          {[description, limitWords].filter(Boolean).join(' · ')}
        </span>
        {/* The tag's word rolls when what the card reads changes (never when the same answer is read again). */}
        <StatusPill tone={TONE[kind]} testId={`${props.testId}-tag`}><Tick value={tagWord(kind)} /></StatusPill>
      </header>
      {/* Keyed by what it holds, so a different content is a new piece that comes in once; the same one read again
          stays as it is (a chart is never taken down and put back by this key). */}
      <div key={holds} className={cn('flex min-h-0 min-w-0 flex-1 flex-col', arrived)} data-testid={`${props.testId}-body`} data-holds={holds}>
        <p className="mt-1 line-clamp-2 text-[12.5px] leading-[1.45]" data-testid={`${props.testId}-sentence`}>{sentence}</p>
        {blocked ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-[12.5px] text-muted-foreground">
            <button type="button" onClick={() => askToLeave(props.href)} className="inline-flex items-center gap-1.5 rounded-control px-2 py-1 font-medium hover:bg-[var(--pg-ly-well)] hover:text-foreground" data-testid={`${props.testId}-open`}>
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />{o('common.open_browser')}
            </button>
          </div>
        ) : asTable ? (
          <CompactTable data={data} fmt={fmt} />
        ) : kind === 'loading' || series.length === 0 ? (
          <div className="flex-1" />
        ) : (
          <>
            <div className="mt-1 flex min-h-0 flex-1"><GrafanaChart series={series} unit={unit} limit={limit} summary={`${title}：${sentence}`} testId={`${props.testId}-chart`} /></div>
            <Legend series={series} limit={limit !== null} />
          </>
        )}
      </div>
    </article>
  )
}

function Legend(props: { series: readonly Series[]; limit: boolean }): ReactElement {
  const shown = props.series.slice(0, 6)
  return (
    <div className="flex h-5 min-w-0 items-center gap-x-3.5 overflow-hidden whitespace-nowrap text-[11.5px] text-muted-foreground">
      {shown.map((s, i) => (
        <span key={`${s.name}-${i}`} className="inline-flex min-w-0 items-center gap-1.5">
          <i aria-hidden="true" className="h-[3px] w-3 shrink-0 rounded-round" style={{ background: `var(--pg-ly-series-${(i % 6) + 1})` }} /><span className="truncate">{s.name}</span>
        </span>
      ))}
      {props.series.length > shown.length && <span>{o('grafana.legend.more', { n: props.series.length - shown.length })}</span>}
    </div>
  )
}

/** A stat or table panel: each series and its latest value, or the table's first rows. */
function CompactTable(props: { data: PanelData | null; fmt(value: number): string }): ReactElement {
  const { data } = props
  if (!data) return <div className="flex-1" />
  const table = data.tables[0]
  const columns = table ? table.columns.slice(0, 4) : [o('grafana.table.name'), o('grafana.table.value')]
  const rows = table
    ? table.rows.map((row) => row.slice(0, 4).map((cell) => (typeof cell === 'number' ? props.fmt(cell) : cell ?? '')))
    : data.series.map((s) => { const v = lastOf(s); return [s.name, v === null ? '' : props.fmt(v)] })
  return (
    <div className="mt-1.5 min-h-0 flex-1 overflow-hidden" data-testid="grafana-compact-table">
      <table className="w-full table-fixed text-[12px]">
        <thead><tr className="text-left text-muted-foreground">{columns.map((c, i) => <th key={i} className="truncate border-b border-[var(--pg-ly-line-soft)] px-1.5 py-1 font-medium">{c}</th>)}</tr></thead>
        <tbody>
          {rows.slice(0, SHOWN_ROWS).map((row, r) => (
            <tr key={r}>{row.map((cell, i) => <td key={i} className={cn('truncate border-b border-[var(--pg-ly-line-soft)] px-1.5 py-1', i > 0 && 'font-mono')}>{String(cell)}</td>)}</tr>
          ))}
        </tbody>
      </table>
      {rows.length > SHOWN_ROWS && <p className="px-1.5 pt-1 text-[11.5px] text-muted-foreground">{o('grafana.read.more_rows', { n: rows.length - SHOWN_ROWS })}</p>}
    </div>
  )
}
