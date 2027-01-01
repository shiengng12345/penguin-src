// Ops › Grafana, read only, for someone who has never used Grafana. Top to bottom: one plain sentence about alerts
// (calm / new problems with up to three cards / Grafana cannot be reached), the picker row (dashboard, its variables,
// the time range), the page's state in one word, then every panel as an equal card in two columns. Alerts and
// panels refresh every 30 seconds while the page is in front. The last dashboard, its variable choices, favourites
// and recent ones are remembered per Grafana address (opsLocal).
// Motion (../motion.ts): what arrives is seen arriving (the cards of a dashboard rise one after another, a panel's
// answer comes in once, a new alert pops in, a number that changed rolls), and the 30-second beat replays none of it.
// Every entrance class comes off once it has played (useEntrance), and the page shown again (another page or module
// was in front) finishes what had already played in it (useNoReplay), then reads again at once.
// Last time's charts (F6, owner 2026-12-07, mock A): back on a dashboard, range and values read under an hour ago in this
// Penguin session, its cards and the top line show that at once, marked 「x 分钟前」 once a minute old, with 更新中… in
// the top bar until the new whole read lands; so does a page shown again after a minute or more away (read again at once).
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { Bell, Bot, Check, ChevronDown, ChevronRight, Circle, CircleAlert, ExternalLink, Star } from 'lucide-react'

import { askToLeave, EmptyScene, notify, PRIMARY_BUTTON, StatusPill, Tile, usePinned, type LayerTone } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { FixHere, type GrafanaIntent } from '../fixHere'
import { useEntrance, useLeave, useListMotion, useNoReplay, useSettle, type RowMotion } from '../motion'
import { grafanaAlerts, grafanaDashboard, grafanaDashboardRead, grafanaDatasources, grafanaLabelValues, grafanaSearch, type GrafanaAlert, type GrafanaDashboard, type GrafanaHit, type GrafanaRead, type GrafanaSource } from '../opsApi'
import { grafanaLocal, readLocal, writeGrafanaLocal, type GrafanaLocal } from '../opsLocal'
import { tn } from '../../lib/i18n'
import { o } from '../ops.strings'
import { ago, ProblemNote, Tick, useNow } from '../parts'
import { risen, Rolling } from './grafanaMotion'
import { makeLimiter, planPanel, resolveVariables, severityOf, sortAlerts } from './grafanaPlan'
import { CoverageContext, CoverageLine, lineOf, usePageCoverage, type LineState } from './GrafanaCoverage'
import { AgeTag, askOf, KEEP_MS, MINUTE, PanelCard, SHARE_MS, type ReadKind } from './GrafanaPanel'
import { panelsOf } from './grafanaRead'
import { ALL, readVariables, type GrafanaVar, type Values } from './grafanaVars'
import { cached, keep as keepShown, sharedRead } from '../opsCache'
import { TriageButton, TriageCard, useTriage, type TriageTarget } from '../../agentTasks/Triage'
import { agentTasksShown } from '../../agentTasks/shown'
import type { TargetOf } from '../../openLink'
import { usePaneShown, useStaleSignal } from '../paneState'

export const REFRESH_SECONDS = 30
const RANGES = { '1h': 3_600_000, '3h': 10_800_000, '6h': 21_600_000, '24h': 86_400_000, '7d': 604_800_000 } as const
type RangeKey = keyof typeof RANGES
type Range = { key: RangeKey } | { since: number; until?: number }
const isRangeKey = (value: unknown): value is RangeKey => typeof value === 'string' && value in RANGES
const spanOf = (range: Range, now: number): { from: number; to: number } => ({ from: 'since' in range ? range.since : now - RANGES[range.key], to: 'since' in range ? range.until ?? now : now })
// The catalog's words for a range, a span and a severity. i18n-ignore: catalog keys
const rangeWord = (key: RangeKey): string => o(`grafana.range.${key}`) // i18n-ignore: a catalog key
const spanWord = (key: RangeKey): string => o(`grafana.span.${key}`) // i18n-ignore: a catalog key
const sevWord = (raw: string | null): string => o(`grafana.sev.${severityOf(raw)}`) // i18n-ignore: a catalog key
const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
/** The same answer read again, word for word: the one on hand is kept, so nothing that hangs on it reads again. */
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** How long something has lasted, without "ago": 72 天. */
function lasted(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000))
  if (minutes < 60) return o('grafana.age.minutes', { n: minutes })
  if (minutes < 1440) return o('grafana.age.hours', { n: Math.floor(minutes / 60) })
  return tn('ops.grafana.age.days', Math.floor(minutes / 1440))
}

type Loaded<T> = { state: 'loading' } | { state: 'ok'; value: T } | { state: 'error'; error: unknown }
type AlertsState = { state: 'loading' } | { state: 'ok'; list: GrafanaAlert[] } | { state: 'down'; error: unknown; lastOk: number | null }

/** The 30-second beat, paused while the window or this page is hidden. Shown again (another page or module was in
 *  front, or the window was hidden), it beats at once: what is on screen is read again then, not up to
 *  30 seconds later. `back`: when it was last shown again after a minute or more away (F6: what is on screen is then
 *  marked old, and the whole dashboard read again at once). */
function useBeat(): { beat: number; back: number } {
  const [beat, setBeat] = useState(0)
  const [back, setBack] = useState(0)
  const paneShown = usePaneShown()
  const away = useRef<number | null>(null)
  useEffect(() => {
    const again = (): void => {
      const now = Date.now()
      if (away.current !== null && now - away.current >= MINUTE) setBack(now)
      away.current = null
      setBeat((n) => n + 1)
    }
    if (!paneShown) { away.current ??= Date.now(); return }
    if (away.current !== null) again()
    const timer = window.setInterval(() => { if (document.visibilityState !== 'hidden') setBeat((n) => n + 1) }, REFRESH_SECONDS * 1000)
    const seen = (): void => { if (document.visibilityState === 'visible') again(); else away.current ??= Date.now() }
    document.addEventListener('visibilitychange', seen)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', seen) }
  }, [paneShown])
  return { beat, back }
}

/** Ops › Grafana: the charts. */
export function GrafanaPane(props: { grafanaUrl: string; intent?: GrafanaIntent | null; /** The link it was opened by (a `grafana?alert=` link, or an alert card an earlier build sent). */ link?: TargetOf<'grafana'> | null }): ReactElement {
  return (
    <main className="min-h-0 min-w-0 flex-1 overflow-y-auto px-6 py-4 max-md:px-4" data-testid="grafana-pane">
      <GrafanaCharts {...props} />
    </main>
  )
}

/** The page's state row leads the list its cards rise in. */
const VERDICT = 'verdict'
const NO_KEYS: readonly string[] = []

function GrafanaCharts(props: { grafanaUrl: string; intent?: GrafanaIntent | null; link?: TargetOf<'grafana'> | null }): ReactElement {
  const address = props.grafanaUrl
  const base = address.replace(/\/+$/, '')
  const { beat, back } = useBeat()
  const now = useNow()
  const fix = useContext(FixHere)

  // --- alerts: new ones are the ones that were not already old at this session's first look -----------
  // Alerts, dashboards and data sources as last read, at once; read again behind them.
  const [alerts, setAlerts] = useState<AlertsState>(() => {
    const last = cached<GrafanaAlert[]>(`grafana:alerts:${base}`)
    return last ? { state: 'ok', list: last.value } : { state: 'loading' }
  })
  const [fresh, setFresh] = useState(false)
  // 更新中… also while the cards and the top line show what they held (F6), until the new whole read ends: `updating`.
  const [updating, setUpdating] = useState(false)
  useStaleSignal((alerts.state === 'ok' && !fresh) || updating)
  const firstSeen = useRef<Set<string> | null>(null)
  const lastOk = useRef<number | null>(null)
  useEffect(() => {
    let live = true
    grafanaAlerts().then((list) => {
      if (!live) return
      firstSeen.current ??= new Set(list.map((a) => a.fingerprint))
      lastOk.current = Date.now()
      setAlerts({ state: 'ok', list })
      keepShown(`grafana:alerts:${base}`, list)
      setFresh(true)
    }, (error: unknown) => { if (live) { setAlerts({ state: 'down', error, lastOk: lastOk.current }); setFresh(true) } })
    return () => { live = false }
  }, [beat])

  // --- every dashboard and data source, read once (again on the next beat while it fails) -------------
  const [hits, setHits] = useState<GrafanaHit[] | null>(() => cached<GrafanaHit[]>(`grafana:hits:${base}`)?.value ?? null)
  const [sources, setSources] = useState<GrafanaSource[] | null>(() => cached<GrafanaSource[]>(`grafana:sources:${base}`)?.value ?? null)
  // Remembered lists are read again once; missing ones on every beat until they come.
  const readOnce = useRef(false)
  useEffect(() => {
    const again = !readOnce.current
    readOnce.current = true
    if (hits === null || again) grafanaSearch(undefined, 5000).then((found) => { setHits(found); keepShown(`grafana:hits:${base}`, found) }, () => undefined)
    if (sources === null || again) grafanaDatasources().then((found) => { setSources((was) => (same(was, found) ? was : found)); keepShown(`grafana:sources:${base}`, found) }, () => undefined)
  // Read again only while missing.
  }, [beat]) // eslint-disable-line react-hooks/exhaustive-deps

  // --- what is remembered here ------------------------------------------------------------------------
  const [local, setLocal] = useState<GrafanaLocal>(() => grafanaLocal(address))
  const remember = useCallback((change: (current: GrafanaLocal) => GrafanaLocal) => setLocal(writeGrafanaLocal(address, change)), [address])
  const [uid, setUid] = useState<string | null>(() => props.intent?.dashboardUid ?? local.dashboard ?? null)
  // A link with no time, or only now-1h…now-7d, opens by the range's name: the question a pick asks (F6 shares it).
  const [range, setRange] = useState<Range>(() => (props.intent ? (isRangeKey(props.intent.range) ? { key: props.intent.range } : { since: props.intent.since, ...(props.intent.until ? { until: props.intent.until } : {}) }) : { key: isRangeKey(local.range) ? local.range : '3h' }))
  const [chosen, setChosen] = useState<Record<string, string[]>>(() => ({ ...(uid ? local.vars?.[uid] : undefined), ...(props.intent?.vars ?? {}) }))
  // Variables an Argo CD app filled keep their value even when the dashboard does not list it.
  const [keep, setKeep] = useState<ReadonlySet<string>>(() => new Set(Object.keys(props.intent?.vars ?? {})))
  useEffect(() => { if (props.intent) remember((g) => ({ ...g, dashboard: props.intent!.dashboardUid, recent: [props.intent!.dashboardUid, ...(g.recent ?? []).filter((one) => one !== props.intent!.dashboardUid)].slice(0, 8) })) }, [props.intent, remember])

  const open = (next: string): void => {
    setUid(next)
    setChosen(local.vars?.[next] ?? {})
    setKeep(new Set())
    remember((g) => ({ ...g, dashboard: next, recent: [next, ...(g.recent ?? []).filter((one) => one !== next)].slice(0, 8) }))
  }
  const choose = (name: string, values: string[]): void => {
    const next = { ...chosen, [name]: values }
    setChosen(next)
    if (uid) remember((g) => ({ ...g, vars: { ...(g.vars ?? {}), [uid]: next } }))
  }
  const pickRange = (key: RangeKey): void => { setRange({ key }); remember((g) => ({ ...g, range: key })) }
  // The dashboard just made a favourite: its star pulses once, and its row under 收藏 pops in.
  const [starred, setStarred] = useState<string | null>(null)
  useEffect(() => {
    if (starred === null) return
    const timer = window.setTimeout(() => setStarred(null), 1000)
    return () => window.clearTimeout(timer)
  }, [starred])
  const star = (one: string): void => {
    setStarred((local.favourites ?? []).includes(one) ? null : one)
    remember((g) => ({ ...g, favourites: (g.favourites ?? []).includes(one) ? (g.favourites ?? []).filter((f) => f !== one) : [...(g.favourites ?? []), one] }))
  }

  // --- the dashboard -----------------------------------------------------------------------------------
  // The dashboard as last read, at once; read again behind it.
  const boardKey = (one: string | null): string => `grafana:board:${base}:${one ?? ''}`
  const [board, setBoard] = useState<Loaded<GrafanaDashboard>>(() => {
    const last = uid ? cached<GrafanaDashboard>(boardKey(uid)) : undefined
    return last ? { state: 'ok', value: last.value } : { state: 'loading' }
  })
  const [retry, setRetry] = useState(0)
  // The 重试 answered last: until it is the one asked, the note it is on carries a moving light.
  const [tried, setTried] = useState(0)
  const failedBoard = board.state === 'error'
  const boardAsked = useRef<string | null>(null)
  useEffect(() => {
    if (!uid) return
    let live = true
    const again = boardAsked.current === uid
    boardAsked.current = uid
    const asking = retry
    setBoard((now) => {
      if (now.state === 'ok' && now.value.dashboard.uid === uid) return now
      // Tried again (by the beat, or 重试), a dashboard that failed keeps its note until the answer: nothing blinks
      // every 30 seconds, and a retry works on the note itself.
      if (now.state === 'error' && again) return now
      const last = cached<GrafanaDashboard>(boardKey(uid))
      return last ? { state: 'ok', value: last.value } : { state: 'loading' }
    })
    grafanaDashboard(uid).then((value) => { if (live) { setTried(asking); setBoard((was) => (was.state === 'ok' && same(was.value, value) ? was : { state: 'ok', value })); keepShown(boardKey(uid), value) } },
      (error: unknown) => { if (live) { setTried(asking); setBoard({ state: 'error', error }) } })
    return () => { live = false }
  // A dashboard that failed is tried again on the next beat.
  }, [uid, retry, failedBoard ? beat : 0]) // eslint-disable-line react-hooks/exhaustive-deps
  const retrying = failedBoard && retry !== tried
  const retryLook = useSettle(retrying, failedBoard)
  const dashboard = board.state === 'ok' ? board.value.dashboard : null
  const vars = useMemo(() => (dashboard ? readVariables(dashboard) : []), [dashboard])
  const panels = useMemo(() => (dashboard ? panelsOf(dashboard) : []), [dashboard])

  // --- variables, resolved in order; an answer for older choices is dropped -----------------------------
  const varsKey = `grafana:vars:${base}:${uid ?? ''}:${JSON.stringify(chosen)}`
  // Kept with the choices it is for: right after a pick the cards may still stand on the last board's values, but the
  // whole read waits for the new board's (else one whole read goes out with the wrong values).
  const [resolved, setResolved] = useState<{ key: string; values: Values; readOnly: string[] } | null>(() => { const last = cached<{ values: Values; readOnly: string[] }>(varsKey); return last ? { key: varsKey, ...last.value } : null })
  const rangeKey = 'since' in range ? `since:${range.since}:${range.until ?? ''}` : range.key
  useEffect(() => {
    if (!dashboard || sources === null) return
    let live = true
    const last = cached<{ values: Values; readOnly: string[] }>(varsKey)
    if (last) setResolved({ key: varsKey, ...last.value })
    void resolveVariables(vars, chosen, sources, spanOf(range, Date.now()), grafanaLabelValues, keep).then((found) => { if (live) { setResolved({ key: varsKey, ...found }); keepShown(varsKey, found) } })
    return () => { live = false }
  }, [dashboard, vars, chosen, sources, rangeKey, keep]) // eslint-disable-line react-hooks/exhaustive-deps
  const values = resolved?.values ?? null

  // --- panels: planned from the values, queried by each card, six at a time ----------------------------
  const limiter = useMemo(() => makeLimiter(6), [])
  // What is asked: the dashboard, the range and each variable's chosen values, never the options Grafana lists (a
  // fresh list with one more leaves the question as it was). The cards' window moves with it and on the beat.
  const shownVars = useMemo(() => (values ? Object.fromEntries(Object.entries(values).filter(([, v]) => v.values.length > 0).map(([k, v]) => [k, v.values])) : null), [values])
  const readVars = resolved?.key === varsKey ? shownVars : null
  const readAsk = `${uid ?? ''}\u0000${rangeKey}\u0000${JSON.stringify(readVars)}`
  const shownAsk = `${uid ?? ''}\u0000${rangeKey}\u0000${JSON.stringify(shownVars)}`
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const span = useMemo(() => spanOf(range, Date.now()), [rangeKey, beat, shownAsk])
  const [reads, setReads] = useState<Record<string, ReadKind>>({})
  // The dashboard as the AI reads it (Rust's grafana_dashboard_read over the cards' window): each card's verdict and
  // sentence come from it; a card it did not read (or a failed read) reads its panel itself.
  // Read again every fourth beat (2 minutes: a read is the whole dashboard, up to 50 queries), the last read standing
  // until the next lands, also when one fails; another dashboard, range or value drops it.
  // F6: the read is shared for 5 seconds and its answer held an hour (in memory), with each panel's question as it
  // landed (`asks`): back on the same ask, the last one stands at once, `at` when it was read.
  const [judged, setJudged] = useState<{ ask: string; read: GrafanaRead; asks: Record<string, string>; at: number } | null>(null)
  // Since when the page shows what it held (that read, or after a minute or more away); null once the new read lands.
  const [held, setHeld] = useState<number | null>(null)
  const readBeat = Math.floor(beat / 4)
  // P3: which kind of empty this page has, for the place its variables show (checked again on 重试 or a new range, not on the beat).
  const plans = useMemo(() => (values && sources ? panels.map((panel) => planPanel(panel, values, sources, span)) : []), [panels, values, sources]) // eslint-disable-line react-hooks/exhaustive-deps
  const asks = useMemo(() => Object.fromEntries(panels.flatMap((panel, i) => (plans[i] && panel.id !== null && panel.id !== undefined ? [[String(panel.id), askOf(plans[i])]] : []))), [panels, plans])
  // Each panel's question as planned for the whole read's ask: a read that lands after a switch keeps only the asks
  // made for it (another board's would drop every remembered verdict on the way back).
  const asksFor = `${dashboard?.uid ?? ''}\u0000${rangeKey}\u0000${JSON.stringify(shownVars)}`
  const asksNow = useRef({ ask: asksFor, asks })
  useEffect(() => { asksNow.current = { ask: asksFor, asks } })
  const readSeen = useRef<{ ask: string | null; back: number }>({ ask: null, back })
  useEffect(() => {
    if (!uid || !readVars) return
    let live = true
    const asking = readAsk
    const atStart = asksNow.current
    const asksOf = (): Record<string, string> => (asksNow.current.ask === asking ? asksNow.current.asks : atStart.ask === asking ? atStart.asks : {})
    const { last, lastAt, read } = sharedRead(`grafana:read:${base}\u0000${readAsk}`, SHARE_MS, KEEP_MS, // i18n-ignore: a memory key
      () => grafanaDashboardRead(uid, String(span.from), String(span.to), readVars).then((one) => ({ read: one, asks: asksOf() })), () => true, false, (one) => JSON.stringify(one).length)
    const kept = last && lastAt !== undefined ? { ask: asking, ...last, at: lastAt } : null
    const asked = readSeen.current.ask !== asking
    const away = readSeen.current.back !== back
    readSeen.current = { ask: asking, back }
    setJudged((was) => (was?.ask === asking ? was : kept))
    const since = asked ? (kept ? Date.now() : null) : away ? back : undefined
    if (since !== undefined) setHeld(since)
    setUpdating(asked ? kept !== null : away || held !== null)
    // Read or not, 更新中… ends with the read; failed, what stands keeps its mark and is read again on the 2-minute beat.
    read.then((one) => { if (live) { setJudged({ ask: asking, ...one, at: Date.now() }); setHeld(null); setUpdating(false) } }, () => { if (live) { setJudged((was) => (was?.ask === asking ? was : null)); setUpdating(false) } })
    return () => { live = false }
  }, [readAsk, readBeat, back]) // eslint-disable-line react-hooks/exhaustive-deps
  const read = judged?.ask === readAsk ? judged : null
  // A remembered verdict only for a panel asked the same as when it was read (one changed in Grafana reads anew).
  const judgedById = useMemo(() => new Map((read?.read?.panels ?? []).filter((p) => p.id !== null && p.id !== undefined && (held === null || read!.at >= held || read!.asks[String(p.id)] === asks[String(p.id)])).map((p) => [String(p.id), p])), [read, held, asks])
  const [olds, setOlds] = useState<Record<string, boolean>>({})
  useEffect(() => { setReads({}); setOlds({}) }, [uid])
  // A card that has a word again has none (F6: last time's verdict gone, its question changed): it is not counted.
  const onRead = useMemo(() => panels.map((_, i) => (kind: ReadKind | 'loading', old: boolean) => {
    setReads((now) => { if (kind !== 'loading') return now[i] === kind ? now : { ...now, [i]: kind }; if (!(i in now)) return now; const { [i]: _gone, ...rest } = now; return rest })
    setOlds((now) => (now[i] === old ? now : { ...now, [i]: old }))
  }), [panels])
  // The top line counts as today, its mark from the whole read's time (F6): 「其余 N 张是 x 分钟前的」 once some are new.
  // The page's clock for 「x 分钟前」, read on every render (the minute clock re-renders it; it may lag a board switch).
  // None for a fixed window (a link's from and to): its answer does not age.
  const clockNow = 'since' in range && range.until !== undefined ? null : Date.now()
  const lineOld = read && held !== null && clockNow !== null && read.at < held && clockNow - read.at >= MINUTE ? { n: Object.entries(olds).filter(([i, old]) => old && reads[i] !== undefined).length, ago: ago(read.at, clockNow) } : null
  const [coverageAgain, setCoverageAgain] = useState(0)
  const coverageSpan = useMemo(() => spanOf(range, Date.now()), [rangeKey, coverageAgain]) // eslint-disable-line react-hooks/exhaustive-deps
  const coverage = usePageCoverage(values, plans, { from: String(coverageSpan.from), to: String(coverageSpan.to) }, coverageAgain)
  const coverageLine = coverage ? lineOf(coverage, plans, reads) : null
  // The state row and the cards rise one after another when a dashboard opens, again for another dashboard, and again
  // when they come back after a note stood in their place (its read failed, or Grafana could not be reached); read
  // again on the beat, the same cards mark nothing. Marked only while this dashboard's cards are on the page (for a
  // moment after another one is picked the board is still the last one's: those cards are not the new list), and a
  // gap with none on it makes the next ones a new list.
  const showing = uid !== null && board.state === 'ok' && board.value.dashboard.uid === uid && values !== null && sources !== null
  const cardKeys = useMemo(() => [VERDICT, ...panels.map((panel, i) => String(panel.id ?? i))], [panels])
  const rise = useListMotion(showing ? uid : '', showing ? cardKeys : NO_KEYS)

  const varQuery = values ? vars.map((v) => (values[v.name]?.values ?? []).map((one) => `&var-${encodeURIComponent(v.name)}=${encodeURIComponent(one)}`).join('')).join('') : ''
  const boardHref = uid ? `${base}/d/${encodeURIComponent(uid)}?from=${span.from}&to=${span.to}${varQuery}` : base
  const rangeWord = 'since' in range ? o('grafana.span.since') : spanWord(range.key)

  const down = alerts.state === 'down'
  const hit = hits?.find((one) => one.uid === uid)
  const title = typeof dashboard?.title === 'string' ? dashboard.title : hit?.title ?? ''
  const [picking, setPicking] = useState(false)
  // The search in the list shown while no dashboard is chosen.
  const [emptyFind, setEmptyFind] = useState('')
  // What was on the page when it opened came in with it; what arrives after that arrives by itself.
  const opened = useRef(false)
  useEffect(() => { opened.current = true }, [])
  const brought = useEntrance(uid !== null) ? 'pg-swap-in' : undefined
  // What stands under the picker; one kind of it put in another's place comes in (the cards rise by themselves). The
  // picker row goes while Grafana cannot be reached with nothing on the page, and comes back the same way.
  const bodyKind = down && board.state !== 'ok' ? 'down' : !uid ? 'empty' : board.state === 'error' ? 'error' : board.state === 'loading' || values === null || sources === null ? 'wait' : 'cards'
  const bodyIn = useEntrance(bodyKind) ? 'pg-swap-in' : undefined
  const pickerIn = useEntrance(bodyKind !== 'down') ? 'pg-swap-in' : undefined
  // Another dashboard is read from its first panel.
  const picker = usePinned<HTMLDivElement>(uid)

  let body: ReactNode
  if (bodyKind === 'down') {
    body = (
      <div className={cn(bodyIn, 'pg-ly-sheet grid min-h-[320px] place-items-center px-6 text-center')} data-testid="grafana-down-panels">
        <div><b className="block text-[13.5px]">{o('grafana.down.title')}</b><p className="mt-0.5 text-[12.5px] text-muted-foreground">{o('grafana.down.sub')}</p></div>
      </div>
    )
  } else if (!uid) {
    body = (
      <div data-testid="grafana-empty">
        <EmptyScene compact title={o('grafana.empty.title')} lead={<Rolling text={tn('ops.grafana.empty.sub', hits?.length ?? 0)} />}
          steps={[{ title: o('grafana.empty.step_find'), text: o('grafana.empty.step_find_text') }, { title: o('grafana.empty.step_open'), text: o('grafana.empty.step_open_text') }]}
          aside={<div className="flex max-h-[440px] flex-col overflow-hidden rounded-card border border-border bg-card">
            <DashboardList hits={hits ?? []} uid={null} local={local} onPick={open} onStar={star} starred={starred} find={emptyFind} onFind={setEmptyFind} limit={EMPTY_ROWS} testId="grafana-empty-panel" findTestId="grafana-empty-find" />
          </div>} />
      </div>
    )
  } else if (board.state === 'error') {
    // 重试 works on the note: a moving light while it reads, then a shake when it failed again.
    body = (
      <div className={cn('rounded-card', bodyIn, retryLook)} data-state={retrying ? 'working' : retryLook === 'pg-fail' ? 'failed' : undefined} data-testid="grafana-board-note">
        <ProblemNote error={board.error} onRetry={() => { if (!retrying) setRetry((n) => n + 1) }} testId="grafana-board-problem" />
      </div>
    )
  } else if (board.state === 'loading' || values === null || sources === null) body = <p className="pg-ops-wait px-1 py-6 text-sm text-muted-foreground">{o('grafana.verdict.loading')}</p>
  else {
    body = (
      <CoverageContext.Provider value={coverage}>
        {coverage && coverageLine && <CoverageLine view={coverage} line={coverageLine} rangeWord={rangeWord} onRetry={() => setCoverageAgain((n) => n + 1)} />}
        {/* Thin lines between the charts, no boxes; each brings its own space above, so the list starts at the row's line. */}
        <div className="-mt-3 grid grid-cols-2 gap-x-8 max-md:grid-cols-1" data-testid="grafana-panels">
          {panels.map((panel, i) => (
            <PanelCard key={`${uid}-${String(panel.id ?? i)}`} panel={panel} plan={planPanel(panel, values, sources, span)} span={span} limiter={limiter}
              href={`${boardHref}&viewPanel=${encodeURIComponent(String(panel.id ?? ''))}`} onRead={onRead[i]!} testId={`grafana-panel-${i}`} judged={panel.id === null || panel.id === undefined ? undefined : judgedById.get(String(panel.id))}
              focused={props.intent?.panel !== undefined && panel.id === props.intent.panel} range={rangeKey} motion={rise.row(cardKeys[i + 1]!)}
              share={/* i18n-ignore: a memory key */ `grafana:panel:${base}\u0000${uid}`} held={held} judgedAt={read?.at ?? null} now={clockNow} />
          ))}
        </div>
      </CoverageContext.Provider>
    )
  }

  // Shown again (hidden with display:none, which starts every animation still on in it over), what had already played
  // in it is finished at once.
  const box = useRef<HTMLDivElement>(null)
  useNoReplay(box, usePaneShown())
  return (
    <div data-testid="grafana-charts">
      <div ref={box} className="flex flex-col gap-3">
        <AlertLine alerts={alerts} firstSeen={firstSeen.current} now={now} link={props.link} read={fresh}
          onOpen={(a) => (a.dashboardUid ? open(a.dashboardUid) : askToLeave(a.ruleUid ? `${base}/alerting/grafana/${encodeURIComponent(a.ruleUid)}/view` : `${base}/alerting/list`))}
          onFix={() => fix?.(alerts.state === 'down' ? alerts.error : undefined)} />
        {bodyKind !== 'down' && (
          // Pinned at the top of the page as the panels scroll under it (owner 2026-12-06): -top-4 undoes the page's top
          // padding; opaque and across the side padding, so what scrolls under it is hidden. Above a chart's readout (z-10).
          <div ref={picker} className={cn('sticky -top-4 z-20 -mx-6 -mt-2 flex flex-col gap-2 border-b border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-canvas)] px-6 pb-2.5 pt-2 max-md:-mx-4 max-md:px-4', pickerIn)} data-testid="grafana-picker">
          {/* The dashboard is the page's title (like a Jenkins job's): click it to change dashboard. */}
          <div className="flex flex-wrap items-center gap-2.5">
            <DashboardPicker hits={hits ?? []} uid={uid} title={title} local={local} open={picking} onOpenChange={setPicking}
              onPick={(next) => { setPicking(false); open(next) }} onStar={star} starred={starred} />
            {/* What the first dashboard chosen brings (its star, the time range, the way to the browser) comes in with it. */}
            {uid && (
              <button type="button" aria-pressed={(local.favourites ?? []).includes(uid)} aria-label={o((local.favourites ?? []).includes(uid) ? 'grafana.pick.unstar' : 'grafana.pick.star')} data-testid="grafana-star-current"
                onClick={() => star(uid)}
                className={cn(brought, 'grid h-8 w-8 place-items-center rounded-control text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground')}>
                <Star className={cn('h-[18px] w-[18px]', (local.favourites ?? []).includes(uid) && 'fill-current text-[var(--pg-ly-gold)]', starred === uid && 'pg-dot-flash')} aria-hidden="true" />
              </button>
            )}
            {bodyKind === 'cards' && <Verdict reads={reads} total={panels.length} motion={rise.row(VERDICT)} line={coverageLine?.state ?? null} old={lineOld} />}
            <span className="flex-1" />
            {uid && <RangeChip range={range} onPick={pickRange} enter={brought} />}
            {uid && <span className={cn(brought, 'text-xs text-muted-foreground')} data-testid="grafana-auto">{o('grafana.pick.auto', { n: REFRESH_SECONDS })}</span>}
            {uid && (
              <button type="button" onClick={() => askToLeave(boardHref)} className={cn(brought, 'inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-control px-2 text-xs font-medium text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground')} data-testid="grafana-open-browser">
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />{o('grafana.pick.open')}
              </button>
            )}
          </div>
          {uid && values && vars.some((v) => !v.hidden) && (
            <div className="flex flex-wrap items-center gap-2" data-testid="grafana-vars">
              {vars.filter((v) => !v.hidden).map((v) => (
                <VarChip key={v.name} v={v} entry={values[v.name]} readOnly={resolved?.readOnly.includes(v.name) ?? false} onChoose={(next) => choose(v.name, next)} late={opened.current} />
              ))}
            </div>
          )}
          </div>
        )}
        {body}
      </div>
    </div>
  )
}

// --- ① the alert line ---------------------------------------------------------------------------------

/** The line is a list of one: how it stands (calm, new problems, Grafana cannot be reached) is its state. */
const LINE: readonly string[] = ['line']
/** One firing of an alert: the same alert ending and firing again is another. */
const firing = (a: GrafanaAlert): string => `${a.fingerprint}@${a.startsAt}`
const NO_ALERTS: { fresh: GrafanaAlert[]; old: GrafanaAlert[] } = { fresh: [], old: [] }

/** Links whose 初诊 already started: the page mounted again (a credential saved) does not start it twice. */
const TAKEN = new WeakSet<object>()

/** 告警初诊's target: the alert, at the site · environment last picked in Ops (Grafana itself is one for every site). */
function alertTarget(alert: GrafanaAlert): TriageTarget | null {
  const place = readLocal().place
  if (!place?.site || !place.env) return null
  return { site: place.site, env: place.env, name: alert.name, detail: [alert.summary, alert.severity, alert.startsAt].filter(Boolean).join(' · ') }
}

function AlertLine(props: { alerts: AlertsState; firstSeen: ReadonlySet<string> | null; now: number; link?: TargetOf<'grafana'> | null; /** The alerts were read this session (not only the remembered copy). */ read?: boolean; onOpen(alert: GrafanaAlert): void; onFix(): void }): ReactElement | null {
  const [listing, setListing] = useState(false)
  // AI 初诊: the alert whose button was pressed; its card shows under the cards.
  const [triaged, setTriaged] = useState<GrafanaAlert | null>(null)
  const triageTarget = triaged ? alertTarget(triaged) : null
  const triage = useTriage('alert', triageTarget)
  const { alerts, now } = props
  // Opened by a `grafana?alert=` link, or an alert card an earlier build sent to Lark (its 在 Penguin 里初诊, owner 11-29):
  // anyone in the group may click it, so it only asks —
  // a notice with 开始初诊; nothing runs (no quota spent) until the owner starts it. Once per link. Not in the remembered
  // copy, it waits for this session's read: the card may have come before Penguin read the alert.
  const [asked, setAsked] = useState<GrafanaAlert | null>(null)
  useEffect(() => {
    const link = props.link
    if (!link?.alert || alerts.state !== 'ok' || TAKEN.has(link)) return
    const found = alerts.list.find((a) => a.fingerprint === link.alert)
    if (!found && !props.read) return
    TAKEN.add(link)
    if (!found) { notify('info', o('grafana.alerts.triage_gone')); return }
    setAsked(found)
  }, [props.link, alerts, props.read]) // eslint-disable-line react-hooks/exhaustive-deps
  // Before the first read the alerts are the remembered ones, and those count as seen: an old problem is not shown as
  // new (a red line and its cards) for the moment until the read lands.
  const { fresh, old } = alerts.state === 'ok' ? sortAlerts(alerts.list, props.firstSeen ?? new Set(alerts.list.map((a) => a.fingerprint)), now) : NO_ALERTS
  // New ones first, as shown. On first sight the cards rise one after another; an alert new on a beat pops in; one
  // whose severity or silence changed pulses its severity; the same alerts read again mark nothing. A row is one
  // firing (an alert that ended and fires again is new), and back from "cannot be reached" the cards are put up anew.
  const order = [...fresh, ...old]
  const stateOf = new Map(order.map((a) => [firing(a), `${severityOf(a.severity)}/${a.silenced ? 'silenced' : 'firing'}`]))
  const back = useRef({ was: alerts.state, n: 0 })
  if (back.current.was !== alerts.state) { if (back.current.was === 'down') back.current.n += 1; back.current.was = alerts.state }
  const marks = useListMotion(`grafana-alerts-${back.current.n}`, order.map(firing), (key) => stateOf.get(key))
  // A severity or silence that changed: a word is too wide to pulse like a mark, so it pops in (as Jenkins' words do).
  const changed = (a: GrafanaAlert): string => (marks.dot(firing(a)) ? 'pg-item-new' : '')
  // When the line's own state changes, its mark (the icon on its tile) pulses once.
  const stands = alerts.state === 'loading' ? '' : alerts.state === 'down' ? 'down' : fresh.length > 0 ? 'new' : 'calm'
  const flash = useListMotion('grafana-alert-line', LINE, () => stands).dot(LINE[0]!)
  // The line arrives when the first read does; one that was remembered came in with the page.
  const enter = useEntrance(alerts.state === 'loading') ? 'pg-swap-in' : undefined
  const { shown: listed, leaving } = useLeave(listing)
  // Closed from inside, the list gives the focus back to the button that opened it.
  const seeButton = useRef<HTMLButtonElement>(null)
  if (alerts.state === 'loading') return <div className="-mt-1.5 h-[22px]" aria-hidden="true" />
  const age = lasted(old.reduce((max, a) => Math.max(max, now - (Date.parse(a.startsAt) || now)), 0))
  const see = (words: string): ReactElement => (
    <button ref={seeButton} type="button" className={MORE} aria-expanded={listing} onClick={() => setListing(!listing)} data-testid="grafana-alerts-see">
      <Rolling text={words} /><ChevronRight className={cn('h-3.5 w-3.5 transition-transform motion-reduce:transition-none', listing && 'rotate-90')} aria-hidden="true" />
    </button>
  )
  const cards = fresh.slice(0, 3)
  // The tile beside fewer than three cards comes with them: rising after them on first sight, popping in when it
  // appears later (an alert gone, or the first new one).
  const hint: RowMotion = cards.length > 0 && marks.row(firing(cards[0]!)).className === 'pg-rise-item' ? risen(cards.length, '') : { className: 'pg-item-new' }
  return (
    <>
      {/* One line through every state: a change of state pulses its mark instead of bringing another line. */}
      {alerts.state === 'down' ? (
        <Line tone="neutral" icon={<CircleAlert className={flash} />} title={o('grafana.alerts.down')} testId="grafana-alerts-down" enter={enter}
          sub={alerts.lastOk !== null ? o('grafana.alerts.down_sub', { time: clock(alerts.lastOk) }) : o('grafana.alerts.down_never')}
          more={<button type="button" className={MORE} onClick={props.onFix} data-testid="grafana-alerts-fix">{o('grafana.alerts.settings')}<ChevronRight className="h-3.5 w-3.5" aria-hidden="true" /></button>} />
      ) : fresh.length === 0 ? (
        <Line tone="ok" icon={<Circle className={cn('fill-current', flash)} />} title={o('grafana.alerts.calm')} testId="grafana-alerts-calm" enter={enter}
          sub={old.length > 0 ? o('grafana.alerts.calm_old', { n: old.length, age }) : o('grafana.alerts.calm_none')} still={old.length > 0 ? age : undefined}
          more={old.length > 0 ? see(o('grafana.alerts.see', { n: old.length })) : null} />
      ) : (
        <Line tone="bad" icon={<Bell className={flash} />} title={o('grafana.alerts.new', { n: fresh.length })} testId="grafana-alerts-new" enter={enter}
          sub={old.length > 0 ? o('grafana.alerts.new_old', { n: old.length }) : undefined}
          more={see(o('grafana.alerts.see_all', { n: fresh.length + old.length }))} />
      )}
      {cards.length > 0 && (
        <div className="grid grid-cols-3 gap-2.5 max-md:grid-cols-1" data-testid="grafana-alert-cards">
          {cards.map((a) => <AlertCard key={a.fingerprint} alert={a} now={now} onOpen={() => props.onOpen(a)} motion={marks.row(firing(a))} changed={changed(a)}
            triaging={triaged?.fingerprint === a.fingerprint} running={triaged?.fingerprint === a.fingerprint && (triage.busy || triage.run?.status === 'running')}
            onTriage={() => { setTriaged(a); triage.start(undefined, alertTarget(a) ?? undefined) }} />)}
          {cards.length < 3 && <AlertHint motion={hint} />}
        </div>
      )}
      {asked && agentTasksShown() && (
        <section className="pg-pop-in flex flex-wrap items-center gap-3 rounded-card border border-[var(--pg-ly-violet)]/50 bg-card px-3.5 py-3 shadow-[var(--pg-ly-shadow)]" data-testid="grafana-triage-asked">
          <Bot className="h-4 w-4 shrink-0 text-[var(--pg-ly-violet-ink)]" aria-hidden="true" />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-[13px]">
            <b className="break-words">{o('grafana.alerts.asked', { name: asked.name })}</b>
            <span className="text-xs text-muted-foreground">{o('grafana.alerts.asked_sub')}</span>
          </span>
          <button type="button" className="text-xs text-muted-foreground underline underline-offset-[3px] hover:text-foreground" onClick={() => setAsked(null)}>{o('grafana.alerts.asked_no')}</button>
          <button type="button" className={PRIMARY_BUTTON} data-testid="grafana-triage-asked-start" onClick={() => { const a = asked; setAsked(null); setTriaged(a); triage.start(undefined, alertTarget(a) ?? undefined) }}>{o('grafana.alerts.asked_start')}</button>
        </section>
      )}
      {triaged && <TriageCard kind="alert" target={triageTarget} triage={triage} drafts={[]} />}
      {/* The list opens as one piece: of a row's marks only "new on a beat" is used, never the first-sight rise. */}
      {alerts.state === 'ok' && listed && (
        <AlertList fresh={fresh} old={old} now={now} onOpen={props.onOpen} onClose={() => { setListing(false); seeButton.current?.focus() }} leaving={leaving}
          pop={(a) => (marks.row(firing(a)).className === 'pg-item-new' ? 'pg-item-new' : undefined)} changed={changed} />
      )}
    </>
  )
}

const MORE = 'inline-flex shrink-0 items-center gap-0.5 rounded-control px-1.5 py-1 text-[12.5px] text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground'

function Line(props: { tone: LayerTone; /** Its mark (pulsing when the line's state changed). */ icon: ReactElement; title: string; sub?: string; /** From here on `sub` says how long (a clock's words, not rolled). */ still?: string; more?: ReactNode; testId: string
  /** How it comes in. */ enter?: string }): ReactElement {
  const hot = props.tone === 'bad'
  // Nothing new: one quiet line, no box.
  const calm = props.tone === 'ok'
  return (
    <section role="status" className={cn(props.enter, 'flex items-center', calm ? '-mt-1.5 min-h-[22px] gap-2' : 'min-h-[58px] gap-3 rounded-card px-3.5 py-2.5', hot ? 'border border-destructive/35 bg-[var(--pg-ly-bad-soft)]' : !calm && 'pg-ly-sheet')} data-testid={props.testId}>
      <Tile icon={props.icon} tone={props.tone} className={calm ? 'h-2 w-2 bg-transparent text-success [&>svg]:h-2 [&>svg]:w-2' : cn(hot && 'bg-destructive text-white')} />
      <div className={cn('min-w-0 flex-1', calm && 'flex items-baseline gap-x-2.5 max-md:flex-wrap')}>
        <b className={cn('block', calm ? 'shrink-0 text-[13px]' : 'text-sm', hot && 'text-destructive')}><Rolling text={props.title} /></b>
        {props.sub && <p className="truncate text-[12.5px] text-muted-foreground" title={props.sub}><Rolling text={props.sub} still={props.still} /></p>}
      </div>
      {props.more}
    </section>
  )
}

/** What a click on a card does, in the place of a missing third card. How it comes in is settled when it appears, and
 *  taken off once it has played. */
function AlertHint(props: { motion: RowMotion }): ReactElement {
  const [motion] = useState(props.motion)
  const arriving = useEntrance(true, true)
  return <div style={arriving ? motion.style : undefined} className={cn(arriving && motion.className, 'grid h-[84px] place-items-center rounded-card border border-dashed border-[var(--pg-ly-line)] px-3 text-center text-[12.5px] text-muted-foreground max-md:hidden')} data-testid="grafana-alert-hint">{o('grafana.alerts.hint')}</div>
}

function AlertCard(props: { alert: GrafanaAlert; now: number; onOpen(): void; /** Its place among the cards (motion.ts). */ motion: RowMotion; /** Its severity's pop, when that changed. */ changed: string
  /** AI 初诊 on this alert: shown with a ring; `running` while it runs. */ triaging: boolean; running: boolean; onTriage(): void }): ReactElement {
  const { alert } = props
  const detail = alert.summary || alert.error || alert.description || alert.folder || ''
  return (
    <div className={cn('relative min-w-0 rounded-card', props.triaging && 'ring-2 ring-[var(--pg-ly-violet)]/60')}>
    <TriageButton kind="alert" small running={props.running} onClick={props.onTriage} className="absolute bottom-2 right-2 z-[1]" />
    <button type="button" onClick={props.onOpen} title={alert.dashboardUid ? o('grafana.alerts.open_chart') : o('grafana.alerts.open_browser')} data-testid="grafana-alert-card" style={props.motion.style}
      className={cn(props.motion.className, 'pg-ly-raised relative flex h-[84px] w-full min-w-0 flex-col justify-center rounded-card py-2 pl-4 pr-[84px] text-left transition-colors hover:bg-[var(--pg-ly-well)]')}>
      <span aria-hidden="true" className="absolute bottom-2.5 left-0 top-2.5 w-[3px] rounded-round bg-destructive" />
      <b className="truncate text-[13px]">{alert.name}</b>
      {detail && <span className="truncate text-xs text-muted-foreground">{detail}</span>}
      {/* The severity on its own, so that it can pop in when it changed; what follows it is cut when the card is narrow. */}
      <span className="flex min-w-0 text-xs font-semibold text-destructive">
        <span className={cn('shrink-0', props.changed)} data-testid="grafana-alert-severity">{sevWord(alert.severity)}</span>
        <span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre"> · {o('grafana.alerts.started', { ago: ago(alert.startsAt, props.now) })}</span>
      </span>
    </button>
    </div>
  )
}

function AlertList(props: { fresh: GrafanaAlert[]; old: GrafanaAlert[]; now: number; onOpen(alert: GrafanaAlert): void; onClose(): void; /** Closing: it fades out. */ leaving: boolean
  /** A row new on a beat pops in; so does the severity of one whose severity or silence changed. */ pop(alert: GrafanaAlert): string | undefined; changed(alert: GrafanaAlert): string }): ReactElement {
  // It opens (and opens again while it still fades out); taken off once played.
  const opening = useEntrance(props.leaving, true)
  const group = (label: string, list: GrafanaAlert[]): ReactNode => list.length > 0 && (
    <div>
      <h3 className="px-3.5 pb-1 pt-2.5 text-xs font-medium text-muted-foreground">{label}</h3>
      <ul>
        {list.map((a) => (
          <li key={a.fingerprint} className={props.pop(a)}>
            <button type="button" onClick={() => props.onOpen(a)} className="flex w-full min-w-0 items-center gap-3 border-t border-[var(--pg-ly-line-soft)] px-3.5 py-2 text-left text-[13px] hover:bg-[var(--pg-ly-well)]" data-testid="grafana-alert-row">
              <span className="min-w-0 flex-1 truncate font-medium">{a.name}</span>
              <span className="hidden min-w-0 max-w-[40%] truncate text-xs text-muted-foreground md:block">{a.summary || a.error || a.folder || ''}</span>
              {a.silenced && <StatusPill testId="grafana-alert-silenced">{o('grafana.alerts.silenced')}</StatusPill>}
              <span className="shrink-0 text-xs text-muted-foreground"><span className={cn('inline-block', props.changed(a))} data-testid="grafana-alert-severity">{sevWord(a.severity)}</span> · {o('grafana.alerts.started', { ago: ago(a.startsAt, props.now) })}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
  return (
    <section className={cn('pg-ly-sheet overflow-hidden', opening && 'pg-ly-open', props.leaving && 'pg-leave')} inert={props.leaving} aria-hidden={props.leaving || undefined} aria-label={o('grafana.alerts.title')} data-testid="grafana-alert-list">
      <div className="flex items-center px-3.5 pt-2.5"><b className="flex-1 text-sm">{o('grafana.alerts.title')}</b><button type="button" className={MORE} onClick={props.onClose}>{o('grafana.alerts.close')}</button></div>
      {group(o('grafana.alerts.new_group'), props.fresh)}
      {group(o('grafana.alerts.old_group'), props.old)}
    </section>
  )
}

// --- ② the picker row ---------------------------------------------------------------------------------

/** A button that opens a panel under it; outside click or Escape closes it. Closed any way but a click outside (Escape,
 *  a choice picked, Enter, the button), the focus goes back to the button, not to the top of the page as the panel
 *  goes. The panel comes down from its button, and fades back toward it when it closes. */
function Drop(props: { trigger: ReactNode; label?: string; className: string; open: boolean; onOpenChange(open: boolean): void; children: ReactNode; testId: string; wide?: boolean }): ReactElement {
  const box = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const { open, onOpenChange } = props
  // Closing fades the panel out instead of taking it away at once.
  const { shown, leaving } = useLeave(open)
  // Opened again while it still fades: a new panel (its search box focused again), not the one that is leaving.
  const opens = useRef({ n: 0, was: open })
  if (open && !opens.current.was) opens.current.n += 1
  opens.current.was = open
  const opening = useEntrance(opens.current.n)
  // Closed by a click outside, the focus stays where that click put it.
  const outside = useRef(false)
  const wasOpen = useRef(open)
  useEffect(() => {
    if (wasOpen.current && !open && !outside.current) trigger.current?.focus()
    wasOpen.current = open
    outside.current = false
  }, [open])
  useEffect(() => {
    if (!open) return
    const away = (event: MouseEvent): void => { if (!box.current?.contains(event.target as Node)) { outside.current = true; onOpenChange(false) } }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [open, onOpenChange])
  const escape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || !open) return
    event.stopPropagation()
    onOpenChange(false)
  }
  return (
    <div ref={box} className="relative" onKeyDown={escape}>
      <button ref={trigger} type="button" aria-expanded={open} aria-label={props.label} onClick={() => onOpenChange(!open)} className={props.className} data-testid={props.testId}>{props.trigger}</button>
      {shown && (
        // While it leaves it takes no click, no key and no focus.
        <div key={opens.current.n} inert={leaving} aria-hidden={leaving || undefined} className={cn('pg-ly-sheet absolute left-0 top-full z-30 mt-1.5 flex max-h-[420px] origin-top-left flex-col overflow-hidden', opening && 'pg-ly-open', leaving && 'pg-leave', props.wide ? 'w-[min(420px,90vw)]' : 'min-w-[220px] max-w-[min(420px,90vw)]')} data-testid={`${props.testId}-panel`}>
          {props.children}
        </div>
      )}
    </div>
  )
}

/** Arrow keys move between a panel's choices (and from its search box into them). */
function arrows(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const panel = (event.currentTarget as HTMLElement).closest('[data-testid$="-panel"]')
  const items = [...(panel?.querySelectorAll<HTMLElement>('[data-choice]') ?? [])]
  if (items.length === 0) return
  event.preventDefault()
  const at = items.indexOf(document.activeElement as HTMLElement)
  const next = at < 0 ? (event.key === 'ArrowDown' ? 0 : items.length - 1) : Math.min(items.length - 1, Math.max(0, at + (event.key === 'ArrowDown' ? 1 : -1)))
  items[next]!.focus()
}

const CHOICE = 'flex min-h-8 w-full min-w-0 items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-[13px] outline-none hover:bg-[var(--pg-ly-well)] focus-visible:bg-[var(--pg-ly-well)] focus-visible:ring-2 focus-visible:ring-ring/40'
/** Rows the list in the page shows under its folders before a search narrows it. */
const EMPTY_ROWS = 60
const FIND = 'h-8 w-full rounded-control border border-[var(--pg-ly-line)] bg-card px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/30'
/** A trigger's arrow turns over while its panel is open. */
const TURN = 'transition-transform motion-reduce:transition-none'

// Thousands of dashboards: its rows carry no list marks. Only the one just made a favourite is told apart (`starred`).
function DashboardPicker(props: { hits: GrafanaHit[]; uid: string | null; title: string; local: GrafanaLocal; open: boolean; onOpenChange(open: boolean): void; onPick(uid: string): void; onStar(uid: string): void
  /** The dashboard just made a favourite: its star pulses, and its row under 收藏 pops in. */ starred: string | null }): ReactElement {
  const folder = props.hits.find((h) => h.uid === props.uid)?.folderTitle || ''
  const [find, setFind] = useState('')
  // The search is cleared as the panel opens, not as it closes: a panel fades out as it was.
  const [wasOpen, setWasOpen] = useState(props.open)
  if (wasOpen !== props.open) { setWasOpen(props.open); if (props.open) setFind('') }
  // A title that changed (another dashboard, or its name just read) swaps in; the one the page opened with came with it.
  const retitled = useEntrance(props.title)
  return (
    <Drop open={props.open} onOpenChange={props.onOpenChange} testId="grafana-dashboard" wide label={`${o('grafana.pick.dashboard')} ${props.title}`.trim()}
      className="group -ml-2 flex max-w-[640px] items-center rounded-control py-0.5 pl-2 pr-1 text-left hover:bg-[var(--pg-ly-well)]"
      trigger={<>
        {/* Keyed by the title: words only (nothing in it holds state), so a new title is a new piece that swaps in. */}
        <span key={props.title} className={cn('flex min-w-0 items-baseline gap-2.5 leading-tight', retitled && 'pg-swap-in')} data-testid="grafana-dashboard-title">
          <span className="flex min-w-0 items-center gap-1.5"><b className="truncate text-[19px] font-semibold">{props.title || o('grafana.pick.no_board')}</b><ChevronDown className={cn('h-4 w-4 shrink-0 text-muted-foreground group-hover:text-foreground', TURN, props.open && 'rotate-180')} aria-hidden="true" /></span>
          <span className="truncate text-xs text-muted-foreground">{props.uid === null ? tn('ops.grafana.pick.count', props.hits.length) : folder && o('grafana.pick.folder', { folder })}</span>
        </span>
      </>}>
      <DashboardList {...props} find={find} onFind={setFind} autoFocus />
    </Drop>
  )
}

/** The dashboards to pick from, with their search: in the picker's panel, and right in the page while none is chosen
 *  (`limit`: that many rows under the folders until a search narrows them, the rest counted). */
function DashboardList(props: { hits: GrafanaHit[]; uid: string | null; local: GrafanaLocal; onPick(uid: string): void; onStar(uid: string): void; starred: string | null
  find: string; onFind(find: string): void; autoFocus?: boolean; limit?: number; testId?: string; findTestId?: string }): ReactElement {
  const { hits, local, find } = props
  const needle = find.trim().toLowerCase()
  const matching = needle ? hits.filter((h) => `${h.title} ${h.folderTitle ?? ''} ${h.tags.join(' ')}`.toLowerCase().includes(needle)) : hits
  const byUid = (list: readonly string[] | undefined): GrafanaHit[] => (list ?? []).flatMap((one) => matching.filter((h) => h.uid === one))
  const listed = props.limit === undefined ? matching : matching.slice(0, props.limit)
  const folders = new Map<string, GrafanaHit[]>()
  for (const h of listed) folders.set(h.folderTitle ?? '', [...(folders.get(h.folderTitle ?? '') ?? []), h])
  const favourites = new Set(local.favourites ?? [])
  const row = (h: GrafanaHit, group: string): ReactElement => (
    <li key={`${group}-${h.uid}`} className={cn('flex items-center gap-1', group === 'fav' && h.uid === props.starred && 'pg-item-new')}>
      <button type="button" data-choice className={cn(CHOICE, h.uid === props.uid && 'font-semibold')} aria-current={h.uid === props.uid ? 'true' : undefined} onKeyDown={arrows} onClick={() => props.onPick(h.uid)} data-testid="grafana-dashboard-option">
        <span className="min-w-0 flex-1 truncate">{h.title}</span>
      </button>
      <button type="button" aria-pressed={favourites.has(h.uid)} aria-label={`${favourites.has(h.uid) ? o('grafana.pick.unstar') : o('grafana.pick.star')} ${h.title}`} onClick={() => props.onStar(h.uid)}
        className={cn('grid h-7 w-7 shrink-0 place-items-center rounded-control hover:bg-[var(--pg-ly-well)]', favourites.has(h.uid) ? 'text-[var(--pg-ly-gold)]' : 'text-muted-foreground')}>
        <Star className={cn('h-3.5 w-3.5', favourites.has(h.uid) && 'fill-current', h.uid === props.starred && 'pg-dot-flash')} aria-hidden="true" />
      </button>
    </li>
  )
  const section = (label: string, list: GrafanaHit[], group: string): ReactNode => list.length > 0 && (
    <div key={group} role="group" aria-label={label}>
      <h4 className="px-2.5 pb-0.5 pt-2 text-[11.5px] font-medium text-muted-foreground">{label}</h4>
      <ul>{list.map((h) => row(h, group))}</ul>
    </div>
  )
  const more = matching.length - listed.length
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid={props.testId}>
      <div className="border-b border-[var(--pg-ly-line-soft)] p-2">
        <input type="search" autoFocus={props.autoFocus} aria-label={tn('ops.grafana.pick.search', hits.length)} value={find} onChange={(event) => props.onFind(event.target.value)} onKeyDown={(event) => {
          if (event.key === 'Enter' && matching[0]) { event.preventDefault(); props.onPick(matching[0].uid) } else arrows(event)
        }} className={FIND} data-testid={props.findTestId ?? 'grafana-dashboard-find'} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5 pt-0">
        {matching.length === 0 && <p className="px-2.5 py-3 text-sm text-muted-foreground">{o('grafana.pick.none')}</p>}
        {section(o('grafana.pick.favourites'), byUid(local.favourites), 'fav')}
        {section(o('grafana.pick.recent'), byUid(local.recent), 'recent')}
        {[...folders.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([folder, list]) => section(folder || o('grafana.pick.folders'), list, `folder-${folder}`))}
        {more > 0 && <p className="px-2.5 py-2 text-xs text-muted-foreground" data-testid="grafana-dashboard-more">{o('grafana.pick.more', { n: more })}</p>}
      </div>
    </div>
  )
}

function VarChip(props: { v: GrafanaVar; entry: Values[string] | undefined; readOnly: boolean; onChoose(values: string[]): void; /** It appears after the page did (not with it). */ late: boolean }): ReactElement {
  const { v, entry } = props
  const [open, setOpen] = useState(false)
  const [find, setFind] = useState('')
  // One that arrives by itself (the choices just read, another dashboard's) pops in; one there with the page came with it.
  const pop = useEntrance(v.name, props.late)
  const options = entry?.options ?? []
  const current = entry?.values ?? []
  const all = current.includes(ALL)
  const textOf = (value: string): string => options.find((one) => one.value === value)?.text ?? value
  const shown = all ? o('grafana.pick.all') : current.map(textOf).join(', ') || o('grafana.pick.none_chosen')
  // A value that changed (picked here, or moved by the variable it depends on) rolls in; the chip clips the roll.
  const rolled = useEntrance(shown)
  const chip = cn('inline-flex h-8 max-w-[320px] items-stretch overflow-hidden rounded-control border border-[var(--pg-ly-line)] bg-card text-[12.5px]', pop && 'pg-item-new')
  const inner = <><i className="flex items-center pl-2 not-italic text-muted-foreground">{v.label}</i><b className="flex min-w-0 items-center gap-1 px-2 font-semibold"><span key={shown} className={cn('truncate', rolled && 'pg-tick')} data-testid={`grafana-var-${v.name}-value`}>{shown}</span>{!props.readOnly && <ChevronDown className={cn('h-3.5 w-3.5 shrink-0', TURN, open && 'rotate-180')} aria-hidden="true" />}</b></>
  if (props.readOnly) return <span className={chip} title={o('grafana.pick.read_only')} data-testid={`grafana-var-${v.name}`}>{inner}</span>
  const needle = find.trim().toLowerCase()
  const list = needle ? options.filter((one) => one.text.toLowerCase().includes(needle)) : options
  const toggle = (value: string): void => {
    if (!v.multi) { props.onChoose([value]); setOpen(false); return }
    if (value === ALL) { props.onChoose([ALL]); return }
    const base = all ? [] : current
    const next = base.includes(value) ? base.filter((one) => one !== value) : [...base, value]
    props.onChoose(next.length > 0 ? next : v.includeAll ? [ALL] : [value])
  }
  return (
    // The filter is cleared as the panel opens, not as it closes: a panel fades out as it was.
    <Drop open={open} onOpenChange={(next) => { setOpen(next); if (next) setFind('') }} className={cn(chip, 'hover:bg-[var(--pg-ly-well)]')} testId={`grafana-var-${v.name}`} label={`${v.label} ${shown}`} trigger={inner}>
      {options.length > 8 && (
        <div className="border-b border-[var(--pg-ly-line-soft)] p-2">
          <input type="search" autoFocus aria-label={o('grafana.pick.filter', { name: v.label })} value={find} onChange={(event) => setFind(event.target.value)} onKeyDown={arrows} className={FIND} />
        </div>
      )}
      <ul className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {v.includeAll && !needle && <li><Choice on={all} multi={v.multi} onPick={() => toggle(ALL)} autoFocus={options.length <= 8}>{o('grafana.pick.all')}</Choice></li>}
        {list.map((one, i) => <li key={one.value}><Choice on={!all && current.includes(one.value)} multi={v.multi} onPick={() => toggle(one.value)} autoFocus={options.length <= 8 && !v.includeAll && i === 0}>{one.text}</Choice></li>)}
        {list.length === 0 && <li className="px-2.5 py-2 text-sm text-muted-foreground">{o('grafana.pick.none')}</li>}
      </ul>
    </Drop>
  )
}

function Choice(props: { on: boolean; multi: boolean; onPick(): void; autoFocus?: boolean; children: ReactNode }): ReactElement {
  return (
    <button type="button" data-choice autoFocus={props.autoFocus} role={props.multi ? 'menuitemcheckbox' : 'menuitemradio'} aria-checked={props.on} onKeyDown={arrows} onClick={props.onPick} className={cn(CHOICE, props.on && 'font-semibold')} data-testid="grafana-var-option">
      <span className={cn('grid h-4 w-4 shrink-0 place-items-center', props.on ? 'text-primary' : 'text-transparent')} aria-hidden="true"><Check className="h-3.5 w-3.5" /></span>
      <span className="min-w-0 flex-1 truncate">{props.children}</span>
    </button>
  )
}

function RangeChip(props: { range: Range; onPick(key: RangeKey): void; /** How it comes in with the first dashboard chosen. */ enter?: string }): ReactElement {
  const [open, setOpen] = useState(false)
  const shown = 'since' in props.range ? o('grafana.range.since', { time: clock(props.range.since) }) : rangeWord(props.range.key)
  const rolled = useEntrance(shown) ? 'pg-tick' : undefined
  return (
    <Drop open={open} onOpenChange={setOpen} testId="grafana-range" label={`${o('grafana.pick.time')} ${shown}`}
      className={cn(props.enter, 'inline-flex h-8 items-stretch overflow-hidden rounded-control border border-[var(--pg-ly-line)] bg-card text-[12.5px] hover:bg-[var(--pg-ly-well)]')}
      trigger={<><i className="flex items-center pl-2 not-italic text-muted-foreground">{o('grafana.pick.time')}</i><b className="flex items-center gap-1 whitespace-nowrap px-2 font-semibold"><span key={shown} className={rolled || undefined} data-testid="grafana-range-value">{shown}</span><ChevronDown className={cn('h-3.5 w-3.5', TURN, open && 'rotate-180')} aria-hidden="true" /></b></>}>
      <ul className="p-1.5">
        {(Object.keys(RANGES) as RangeKey[]).map((key, i) => (
          <li key={key}><Choice on={!('since' in props.range) && props.range.key === key} multi={false} autoFocus={i === 0} onPick={() => { props.onPick(key); setOpen(false) }}>{rangeWord(key)}</Choice></li>
        ))}
      </ul>
    </Drop>
  )
}

// --- ③ the page in one word -------------------------------------------------------------------------------

const WATCH = new Set<ReadKind>(['spike', 'rising', 'near', 'over', 'state_bad', 'state_recovered'])

function Verdict(props: { reads: Record<string, ReadKind>; total: number; /** Its place at the head of the cards (motion.ts). */ motion: RowMotion
  /** P3's case for the page (null: no place known). Every card empty is never 「都正常」: unsure, unless the place is covered. */
  line: LineState | null
  /** F6: how many cards still read from before, and that whole read's age in words; null when nothing is marked. */
  old: { n: number; ago: string } | null }): ReactElement {
  const kinds = Object.values(props.reads)
  const steady = kinds.filter((k) => k === 'steady' || k === 'state_ok').length
  const watch = kinds.filter((k) => WATCH.has(k)).length
  const none = kinds.filter((k) => k === 'nodata' || k === 'error').length
  const over = kinds.includes('over') || kinds.includes('state_bad')
  const counted = steady + watch + none
  const unread = props.total - kinds.length
  const empty = counted > 0 && none === counted
  const quiet = empty && props.line === 'empty'
  const unsure = empty && !quiet
  // The one sentence kept (owner 2026-12-07): every card empty and no place known, so no coverage line can say it.
  const alone = unsure && props.line === null
  const tone: LayerTone = counted === 0 ? 'neutral' : unsure ? 'warn' : quiet ? 'info' : over ? 'bad' : watch > 0 ? 'warn' : 'ok'
  const word = counted === 0 ? o('grafana.verdict.loading') : unsure ? o('grafana.verdict.unsure') : quiet ? o('grafana.verdict.quiet') : over ? o('grafana.verdict.bad') : watch > 0 ? o('grafana.verdict.warn') : o('grafana.verdict.ok')
  const told = useEntrance(alone) ? 'pg-swap-in' : undefined
  // F6, mock A: the age as a tag after the counts, 「其余 N 张是 x 分钟前的」 once some cards are new; with cards not
  // read too, the count stays its own words and the tag says 「21 张是 3 分钟前的」.
  const old = props.old && props.old.n > 0 ? props.old : null
  const more = unread > 0 ? tn('ops.grafana.read.more', unread) : null
  const aged = !old ? null : unread > 0 ? tn('ops.grafana.old.some', old.n, { ago: old.ago }) : old.n >= counted ? old.ago : tn('ops.grafana.old.rest', old.n, { ago: old.ago })
  return (
    <section className={cn(props.motion.className, 'flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1')} style={props.motion.style} data-testid="grafana-verdict" data-tone={tone}>
      {/* The word rolls when the page's standing changes. */}
      <StatusPill tone={tone} dot><Tick value={word} /></StatusPill>
      {alone && <b className={cn(told, 'text-[15px]')} data-testid="grafana-verdict-big">{o('grafana.verdict.unsure_big')}</b>}
      {more && <span className="text-xs text-muted-foreground" data-testid="grafana-verdict-unread"><Rolling text={more} /></span>}
      <AgeTag text={aged} still={old?.ago} testId="grafana-verdict-age" />
    </section>
  )
}
