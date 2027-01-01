// One Grafana panel as a card, every card the same size (the owner's rule): its title, what it measures, a status
// tag, one plain sentence, then the chart (or a compact table) and its legend. A panel Penguin cannot draw, or whose
// data source it cannot read, keeps the same card with the reason and a way to open it in the browser. The query
// runs once the card comes within a screen of the view (the next screen is read ahead), through the page's limiter,
// again whenever the range or a variable changes, and on every beat once it is in view (an answer that arrives for an
// old range or old values is dropped).
// Motion (../motion.ts): a card whose query for what the owner asked is running carries a moving light (not while it
// waits its turn); what it then shows (a chart, a table, why not) comes in once, and the answer to a new question (a
// range, a value of a variable it uses) fades in over the old one. An answer read again on the 30-second beat moves
// nothing, and each entrance comes off once it has played.
// Last time's answer (F6, plan 2026-12-07): a card put up again on a question it answered under an hour ago in this
// Penguin session shows that answer at once, as answered (no moving light), with 「x 分钟前」 in its corner once it is a
// minute old; its new answer fades in over it (pg-route-a/b). The answers are held in memory only (opsCache sharedRead).
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { ExternalLink, History } from 'lucide-react'

import { askToLeave, BELOW_PINS, StatusPill, Tag, type LayerTone } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { useEntrance, useLeave, type RowMotion } from '../motion'
import { errorText, grafanaQuery, type GrafanaJudged } from '../opsApi'
import { lastRead, sharedRead } from '../opsCache'
import { tn } from '../../lib/i18n'
import { o, type OpsKey } from '../ops.strings'
import { ago, Tick } from '../parts'
import { Rolling } from './grafanaMotion'
import { GrafanaChart } from './GrafanaChart'
import { panelSources, useCoverage, worstOf } from './GrafanaCoverage'
import { formatValue, isStatePanel, limitOf, readFrames, readPanel, stateOf, type PanelData, type Series, type Verdict } from './grafanaRead'
import type { PanelPlan } from './grafanaPlan'
import { whatKey } from './grafanaWords'

export type ReadKind = Verdict | 'error' | 'table' | 'unsupported' | 'state_ok' | 'state_bad' | 'state_recovered'

const TONE: Record<ReadKind | 'loading', LayerTone> = { steady: 'ok', spike: 'warn', rising: 'warn', near: 'warn', over: 'bad', state_ok: 'ok', state_bad: 'bad', state_recovered: 'warn', nodata: 'neutral', error: 'bad', table: 'neutral', unsupported: 'neutral', loading: 'neutral' }
const TABLE_TYPES = new Set(['stat', 'gauge', 'bargauge', 'table'])
const SHOWN_ROWS = 6
/** An answer younger than the page's beat (REFRESH_SECONDS) is not asked again as its card comes into view. */
const FRESH_MS = 30_000
/** F6: a good answer is held an hour and shared for 5 seconds; under a minute old it is not labelled. */
export const KEEP_MS = 3_600_000
export const SHARE_MS = 5_000
export const MINUTE = 60_000
/** What a table cell or a name takes in memory: a text by its length (2 bytes a letter), anything else 40 bytes. */
const cellSize = (c: unknown): number => (typeof c === 'string' ? 2 * c.length + 40 : 40)
/** What an answer takes in memory, for sharedRead's size cap: 40 bytes a point (a time and a value; a value array with
 *  nulls in it holds boxed numbers), each table cell and series name by its length. */
export const sizeOf = (data: PanelData): number =>
  data.series.reduce((n, s) => n + cellSize(s.name) + 40 * s.values.length, 0) + data.tables.reduce((n, t) => n + t.columns.reduce((m, c) => m + cellSize(c), 0) + t.rows.reduce((m, r) => m + r.reduce<number>((k, c) => k + cellSize(c), 0), 0), 0)
/** What a card asks, without the interval a growing range changes on every beat. */
export const askOf = (plan: PanelPlan): string => (plan.kind === 'query' ? JSON.stringify(plan.queries, (key, value: unknown) => (key === 'intervalMs' || key === 'maxDataPoints' ? undefined : value)) : plan.kind)

/** Calls `mark` once, the first time `el` comes within `margin` of the page that scrolls it (its <main>; the window
 *  when there is none): a margin around the window would be cut away by the page, which clips its cards. */
function watchOnce(el: HTMLElement | null, margin: string, mark: () => void): (() => void) | undefined {
  if (!el) return undefined
  const watcher = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) { watcher.disconnect(); mark() } }, { root: el.closest('main'), rootMargin: margin })
  watcher.observe(el)
  return () => watcher.disconnect()
}

const whatWord = (key: string): string => o(`grafana.what.${key}` as OpsKey) // i18n-ignore: a catalog key
const tagWord = (kind: ReadKind | 'loading'): string => o(`grafana.tag.${kind}`) // i18n-ignore: a catalog key
const readWord = (verdict: Verdict, words: Record<string, string>): string => o(`grafana.read.${verdict}`, words) // i18n-ignore: a catalog key
const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
const lastOf = (s: Series): number | null => { for (let i = s.values.length - 1; i >= 0; i -= 1) if (s.values[i] !== null) return s.values[i]; return null }

/** `at`: when it was read; `kept`: last time's, from memory. */
type Answer = { state: 'loading' } | { state: 'ok'; data: PanelData; at: number; kept?: true } | { state: 'error'; error: unknown; at: number }

/** 「3 分钟前」 (F6): what it sits by was read that long ago. It pops in, and fades out as the new answer replaces it. */
export function AgeTag(props: { text: string | null; /** The part a clock moves (never rolled). */ still?: string; testId: string }): ReactElement | null {
  const { shown, leaving } = useLeave(props.text !== null)
  // Its words stay while it fades out.
  const [said, setSaid] = useState(props.text)
  if (props.text !== null && props.text !== said) setSaid(props.text)
  const popped = useEntrance(shown, true)
  // Words of another shape (「1 分钟前」 to 「其余 7 张是 1 分钟前的」) swap in, as the mock's; the same shape rolls its number.
  const shape = said?.replace(/\d+/g, '#') ?? ''
  const reshaped = useEntrance(shape)
  if (!shown || said === null) return null
  return (
    <span className={cn('inline-flex shrink-0', leaving ? 'pg-leave' : popped && 'pg-item-new')} data-testid={props.testId} aria-hidden={leaving || undefined}>
      <Tag tone="info" className="gap-1 [&>svg]:h-3 [&>svg]:w-3"><History aria-hidden="true" /><span key={shape} className={reshaped && !popped ? 'pg-swap-in' : undefined}><Rolling text={said} still={props.still ?? said} /></span></Tag>
    </span>
  )
}

export function PanelCard(props: {
  panel: Record<string, unknown>
  plan: PanelPlan
  span: { from: number; to: number }
  /** `first`: the card is in view, so its ask goes before the queued read-ahead ones. */
  limiter: (task: () => Promise<unknown>, first: () => boolean) => () => void
  /** The panel alone in Grafana, for "open in the browser". */
  href: string
  /** What it reads (loading again: not counted), and whether that is from before (F6: the top line counts those). */
  onRead(kind: ReadKind | 'loading', old: boolean): void
  testId: string
  /** The panel a link named: scrolled to and ringed. */
  focused?: boolean
  /** The page's range as the owner chose it (the 30-second beat chooses nothing new). */
  range: string
  /** Its place among the page's cards (motion.ts). */
  motion?: RowMotion
  /** This panel as Rust's grafana_dashboard_read judged it (what the AI reads): its verdict and words win. */
  judged?: GrafanaJudged
  /** F6: where its answers are held (Grafana's address and the dashboard); the question completes the key. */
  share: string
  /** F6: since when the page shows what it held (last time's, or from before a minute or more away); null once the new
   *  whole read landed. Until then a remembered verdict (`judgedAt` before it) yields to the card's own new answer. */
  held: number | null
  judgedAt: number | null
  /** The page's clock, for 「x 分钟前」; null for a fixed window, whose answer does not age. */
  now: number | null
}): ReactElement {
  const { panel, plan } = props
  const card = useRef<HTMLElement>(null)
  useEffect(() => { if (props.focused) card.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' }) }, [props.focused])
  // Near (within a screen above or below the view) a card asks once, so the next screen is read ahead of a scroll; in
  // view (`seen`: since when, and whether it had asked under 30 seconds before) it follows every beat.
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined')
  const [seen, setSeen] = useState<{ at: number; fresh: boolean } | null>(() => (typeof IntersectionObserver === 'undefined' ? { at: 0, fresh: false } : null))
  const askedAt = useRef<number | null>(null)
  // Read by the limiter when a turn comes free: a card that came into view while its ask waits moves up.
  const inView = useRef(false)
  useEffect(() => { inView.current = seen !== null }, [seen])
  useEffect(() => (near ? undefined : watchOnce(card.current, '100% 0px', () => setNear(true))), [near])
  useEffect(() => (seen ? undefined : watchOnce(card.current, '0px', () => { const at = Date.now(); setSeen({ at, fresh: askedAt.current !== null && at - askedAt.current < FRESH_MS }) })), [seen])

  const [answer, setAnswer] = useState<Answer>({ state: 'loading' })
  // What the owner asks of this card: the range, and its queries as the variables make them. The interval a growing
  // range changes on every beat is no new question, and a variable these queries do not use leaves the card alone.
  const asked = `${props.range}\u0000${askOf(plan)}`
  const shared = `${props.share}\u0000${asked}`
  // The question the answer on the card is for, and how many questions it has answered: until it is the one asked,
  // the card is being worked on, from when its query starts (it may wait its turn behind six others). One `kept`
  // (last time's) counts as answered, and the new answer still comes in over it.
  const [answered, setAnswered] = useState<{ asked: string; n: number; kept?: PanelData } | null>(null)
  // A question answered under an hour ago in this session: that answer at once (put up, or asked anew). Last time's
  // answer to another question is not kept up (a panel changed in Grafana reads anew, empty).
  const [peeked, setPeeked] = useState<string | null>(null)
  if (peeked !== shared) {
    setPeeked(shared)
    const last = plan.kind === 'query' ? lastRead<PanelData>(shared, KEEP_MS) : undefined
    if (last) { setAnswer({ state: 'ok', data: last.value, at: last.at, kept: true }); setAnswered((was) => ({ asked, n: was ? was.n + 1 : 0, kept: last.value })) }
    else if (answer.state === 'ok' && answer.kept) setAnswer({ state: 'loading' })
  }
  const [started, setStarted] = useState<string | null>(null)
  const planKey = plan.kind === 'query' ? JSON.stringify(plan.queries) : plan.kind
  // The window a card follows: the page's once in view; none while only near (it keeps the answer it read ahead). Come
  // into view under 30 seconds after it asked, it keeps that answer until the page's window next moves.
  const follows = seen && !(seen.fresh && props.span.to <= seen.at) ? `${props.span.from}:${props.span.to}` : ''
  const asks = near || seen !== null
  useEffect(() => {
    if (!asks || plan.kind !== 'query') return
    let live = true
    const asking = asked
    askedAt.current = Date.now()
    const landed = (next: Answer): void => {
      if (!live) return
      setAnswer(next)
      // The very answer it kept (shared within 5 seconds) is no new one: nothing fades.
      setAnswered((was) => (was?.asked === asking && !was.kept ? was : was?.asked === asking && next.state === 'ok' && next.data === was.kept ? { asked: asking, n: was.n } : { asked: asking, n: was ? was.n + 1 : 0 }))
    }
    const cancel = props.limiter(() => {
      if (live) setStarted(asking)
      // The same question within 5 seconds shares one answer; a good one is held an hour (a partial one is not).
      return sharedRead(shared, SHARE_MS, KEEP_MS, () => grafanaQuery(String(props.span.from), String(props.span.to), plan.queries).then((result) => readFrames(result.results as never)), (data) => !data.error, false, sizeOf).read
        .then((data) => landed({ state: 'ok', data, at: Date.now() }), (error: unknown) => landed({ state: 'error', error, at: Date.now() }))
    }, () => inView.current)
    return () => { live = false; cancel() }
  // planKey stands for the plan's queries, `follows` for the window, `asked` for `shared`.
  }, [asks, planKey, follows, asked]) // eslint-disable-line react-hooks/exhaustive-deps
  const working = asks && plan.kind === 'query' && started === asked && answered?.asked !== asked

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
    else if (data.series.length === 0 && data.tables.length > 0) { kind = 'table'; sentence = tn('ops.grafana.read.table', data.tables[0].rows.length) }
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
  // F6: a remembered verdict (read before the page showed what it held) yields to the card's own new answer.
  const judgedHeld = props.held !== null && props.judgedAt !== null && props.judgedAt < props.held
  const ownNew = props.held !== null && answer.state !== 'loading' && answer.at >= props.held
  let fromJudged = false
  if (j && plan.kind === 'query' && !(judgedHeld && ownNew) && (j.state === 'ok' || j.state === 'nodata') && typeof j.verdict === 'string' && j.verdict in TONE && !(j.state === 'ok' && j.verdict === 'nodata')) {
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
    if (said !== null) { kind = verdict; sentence = said; fromJudged = true }
  }
  // For the page's top line: what this card's word stands on is from before (last time's, or from before a minute away).
  const old = props.held !== null && (fromJudged ? judgedHeld : answer.state !== 'loading' && answer.at < props.held)
  // P3: an empty card says which empty it is, when the page knows its place.
  const coverage = useCoverage()
  const covered = kind === 'nodata' && coverage ? worstOf(panelSources(coverage, plan)) : null
  if (covered?.state === 'not_covered') sentence = o('grafana.cov.panel_not', { place: coverage!.place })
  else if (covered?.state === 'covered') sentence = o('grafana.cov.panel_covered', { place: coverage!.place })
  else if (covered?.state === 'down') sentence = o('grafana.cov.panel_down', { name: covered.name })
  const { onRead } = props
  useEffect(() => { onRead(kind, old) }, [kind, old, onRead])
  // Its chart read a minute or more ago (last time's, read ahead before it came into view, or from before the page was
  // away): its corner says how long ago, until the new answer replaces it.
  const age = answer.state === 'ok' && props.now !== null && props.now - answer.at >= MINUTE ? ago(answer.at, props.now) : null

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
    // A thin line under it, no box (owner 2027-01-02); the ring of a panel a link named stands a little outside it.
    <article ref={card} style={props.motion?.style} data-testid={props.testId} data-kind={kind} data-focused={props.focused ? 'true' : undefined} data-working={working ? 'true' : undefined} data-kept={answer.state === 'ok' && answer.kept ? 'true' : undefined} aria-label={title} aria-busy={working || undefined}
      className={cn(props.motion?.className, BELOW_PINS, 'flex h-[274px] min-w-0 flex-col border-b border-[var(--pg-ly-line-soft)] pb-2 pt-3', props.focused && 'rounded-control ring-2 ring-primary ring-offset-4 ring-offset-[var(--pg-ly-canvas)]', working && 'pg-working relative overflow-hidden')}>
      <header className="flex min-w-0 items-center gap-2">
        <h3 className="shrink-0 truncate text-sm font-bold" title={title}>{title}</h3>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={[description, limitWords].filter(Boolean).join(' · ')} data-testid={`${props.testId}-what`}>
          {[description, limitWords].filter(Boolean).join(' · ')}
        </span>
        <AgeTag text={age} testId={`${props.testId}-age`} />
        {/* The tag's word rolls when what the card reads changes (never when the same answer is read again). */}
        {/* Only a chart that needs a look keeps a colour block; the rest is a quiet word. */}
        <StatusPill tone={TONE[kind]} testId={`${props.testId}-tag`} className={TONE[kind] === 'ok' || TONE[kind] === 'neutral' ? 'bg-transparent px-0 font-medium' : undefined}><Tick value={tagWord(kind)} /></StatusPill>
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
  // Names left, numbers right, no line between (owner 2027-01-02; the one named exception in layoutGuards.test.ts).
  const side = columns.map((_, i) => (i > 0 && (!table || table.rows.some((row) => typeof row[i] === 'number')) ? 'text-right' : 'text-left'))
  return (
    <div className="mt-1.5 min-h-0 flex-1 overflow-hidden" data-testid="grafana-compact-table">
      <table className="w-full table-fixed border-collapse text-[12px]">
        <thead><tr className="text-muted-foreground">{columns.map((c, i) => <th key={i} className={cn('truncate border-b border-r-0 border-[var(--pg-ly-line-soft)] px-1.5 py-1 font-medium first:pl-0 last:pr-0', side[i])}>{c}</th>)}</tr></thead>
        <tbody>
          {rows.slice(0, SHOWN_ROWS).map((row, r) => (
            <tr key={r}>{row.map((cell, i) => <td key={i} className={cn('truncate border-b border-r-0 border-[var(--pg-ly-line-soft)] px-1.5 py-1 first:pl-0 last:pr-0', side[i], i > 0 && 'font-mono')}>{String(cell)}</td>)}</tr>
          ))}
        </tbody>
      </table>
      {rows.length > SHOWN_ROWS && <p className="px-1.5 pt-1 text-[11.5px] text-muted-foreground">{o('grafana.read.more_rows', { n: rows.length - SHOWN_ROWS })}</p>}
    </div>
  )
}
