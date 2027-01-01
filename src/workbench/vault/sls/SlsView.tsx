// One open logstore, as the SLS console's 原始日志 page: the header (name, time, auto refresh, indexed fields, saved
// queries, display settings, copy link), the query, the histogram (a bar or a dragged stretch narrows the time),
// the fields column and the logs with their toolbar and pager. Read only: nothing here can change SLS.
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react'
import { ChevronDown, ChevronsDownUp, ChevronsUpDown, Download, Gauge, ListTree, Search, Settings2, Share2, Star, Trash2, History } from 'lucide-react'

import { Segmented, Switch, notify } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { copyTextToClipboard } from '../../lib/clipboard'
import { OpenGrafana } from '../fixHere'
import { STAGGER_CAP, motionWanted, useEntrance, useLeave, useListMotion, useSettle } from '../motion'
import { errorCode, errorText, slsHistogram, slsIndex, slsLogs, type GrafanaArgoLink, type SlsHistogram, type SlsIndex, type SlsLocated, type SlsLog, type SlsLogs, type SlsSearch, type SlsWhy } from '../opsApi'
import { SlsColour } from './slsColour'
import { DEFAULT_SLS_DISPLAY, SLS_DISPLAY_EVENT, type AppLogLayout, slsDisplay, slsLocal, writeSlsDisplay, writeSlsLocal, type SlsDisplay, type SlsLocal, type SlsSaved, type SlsTab, type SlsTime } from '../opsLocal'
import { tn } from '../../lib/i18n'
import { o } from '../ops.strings'
import { LINK, ProblemNote, Quiet } from '../parts'
import { RoleSwitch } from '../../settings/IdaasLogin'
import { SlsContextSheet } from './SlsContext'
import { SlsFind } from './SlsFind'
import { LogRow, ValueMenu, chipsOf, nameColumns, type ValueActions, type ValuePick } from './SlsLogs'
import { APP_LOG_WORDS, AppLogView, FindTerms } from './SlsObject'
import { BAR, CHOICE, GroupHead, Pop, SQUARE, SlsNote, TypeBadge, dialogOpen, narrow as isNarrow, useArrive } from './slsParts'
import { DEFAULT_TIME, addTerm, findQuery, findTerms, flatFields, appOfPod, consoleUrl, logKeys, logsCsv, logsJson, namespaceOf, pagerPages, queryKey, rememberTime, resolveTime } from './slsState'
import { SlsTimePicker, mytRange, stamp, timeLabel } from './SlsTimePicker'
import { SlsPlaced, markedValues, pairOf, relatedQuery } from './SlsTarget'
import { usePaneShown } from '../paneState'
import { retryRefused } from '../autoRetry'

/** `failed`: the timer's read again went wrong; what is shown stays, and the problem is said above it. */
type Loaded<T> = { state: 'loading' } | { state: 'ok'; value: T; failed?: unknown } | { state: 'error'; error: unknown }
const failure = (one: Loaded<unknown> | null): unknown => (one?.state === 'error' ? one.error : one?.state === 'ok' ? one.failed : undefined)

export const DEFAULT_DISPLAY = DEFAULT_SLS_DISPLAY
const PER_PAGE = [20, 50, 100] as const
const AUTO = [0, 5, 15, 30, 60] as const
/** Not placed because SLS could not page that far (or in time): 前后文 reaches it. */
const FAR: readonly SlsWhy[] = ['too_many', 'too_deep', 'timeout']

interface Ran { query: string; time: SlsTime; from: number; to: number }
/** What a placed log's number and page depend on: the search's query and window, the page size and the order. */
const placeOf = (r: Ran, size: number, newest: boolean): string => JSON.stringify([r.query, r.from, r.to, size, newest])
/** What started a read: the tab's first look, the owner's search, page, order or page size, 回到这条 (`back`), or the
 *  timer of 自动刷新. Only the owner's own show, on what they pressed. */
type By = 'first' | 'run' | 'page' | 'sort' | 'size' | 'back' | 'auto'
/** The counts shown, and the search they came from (`list`: a new search's bars grow, the same one read again does not). */
type Counts = SlsHistogram & { list: string }
/** The page of logs shown: its number (`at`) and the number its first log has; which list it is (`list`: another
 *  search, page, order or size is another, the timer reading it again is the same); the name its marks go by (`marks`:
 *  a new one rises); each log's name (slsState.logKeys); `quiet`: drawn without marks. */
type Page = SlsLogs & { at: number; first: number; list: string; marks: string; keys: string[]; quiet: boolean }
/** The one row of a page with no log: the words saying so. */
const NO_LOG = '\u0000none'
/** How long typing in ⌘F pauses before the logs shown as objects open what holds its text. */
const FIND_PAUSE_MS = 200

export function SlsView(props: {
  tab: SlsTab
  region: string | null
  active: boolean
  /** Grafana's dashboard for a pod / namespace (Settings › 日志的「在 Grafana 打开」), when Grafana is set up. */
  grafanaLink: GrafanaArgoLink | null
  /** Keeps what the tab was left with (query, time, page, find text, scroll), for when it is shown again. */
  onRemember(id: string, patch: Partial<SlsTab>): void
  /** `log`: B's 只看同一次请求的日志, a 分页 of its own with the link's log placed in it. */
  onNewTab(query: string, time: SlsTime, log?: string): void
  onOpenSaved(saved: SlsSaved): void
  /** Drawn after its page was: it took another's place, so it fades in (one drawn with the page does not). */
  arrive?: boolean
}): ReactElement {
  const { tab } = props
  const id = `${tab.project}/${tab.logstore}`
  const [local, setLocal] = useState<SlsLocal>(slsLocal)
  const write = useCallback((change: (current: SlsLocal) => SlsLocal) => setLocal(writeSlsLocal(change)), [])
  const display = local.display ?? DEFAULT_DISPLAY
  // 显示设置 › 彩色 (a setting kept before the switch existed: 彩色).
  const colour = display.colour !== false
  // A display change, made here, in another tab or by the AI (settings_sls_display_set), shows at once.
  useEffect(() => {
    const follow = (): void => setLocal((current) => ({ ...current, display: slsDisplay() }))
    window.addEventListener(SLS_DISPLAY_EVENT, follow)
    return () => window.removeEventListener(SLS_DISPLAY_EVENT, follow)
  }, [])
  const shownFields = useMemo(() => local.shown?.[id] ?? [], [local.shown, id])
  const [index, setIndex] = useState<Loaded<SlsIndex>>({ state: 'loading' })
  // The index panel's 重试: the same index read again.
  const [indexTry, setIndexTry] = useState(0)
  const [draft, setDraft] = useState(tab.query ?? '')
  const [time, setTime] = useState<SlsTime>(tab.time ?? DEFAULT_TIME)
  const [ran, setRan] = useState<Ran | null>(null)
  const [page, setPage] = useState(1)
  // A link's order and page size win (so it lands on the same logs); else the owner's size, newest first.
  const [perPage, setPerPage] = useState<number>(tab.size ?? local.perPage ?? 20)
  const [reverse, setReverse] = useState(tab.order ? tab.order === 'newest' : true)
  // What is shown stays while it is read again (a list that empties and fills again jumps); `…Busy` says a read is on
  // its way, and what started it.
  const [hist, setHist] = useState<Loaded<Counts> | null>(null)
  const [logs, setLogs] = useState<Loaded<Page> | null>(null)
  const [histBusy, setHistBusy] = useState<By | null>(null)
  const [logsBusy, setLogsBusy] = useState<By | null>(null)
  // SLS refused a read and it is read again quietly (autoRetry's retryRefused): the logs, the chart.
  const [retrying, setRetrying] = useState({ logs: false, hist: false })
  const [auto, setAuto] = useState(0)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [unfold, setUnfold] = useState(false)
  const [finding, setFinding] = useState(Boolean(tab.find))
  const [context, setContext] = useState<SlsLog | null>(null)
  const [menu, setMenu] = useState<ValuePick | null>(null)
  const [pop, setPop] = useState<string | null>(null)
  const popOf = (name: string) => ({ open: pop === name, onOpenChange: (open: boolean) => setPop(open ? name : null) })
  const list = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  // The newest read of the logs, and of the counts (a page change reads only the logs: the counts on their way stay wanted).
  const seq = useRef(0)
  const histSeq = useRef(0)
  // The searches the owner ran (the timer reads the same one again); the page last drawn, and how often a list started
  // its marks over.
  const runs = useRef(0)
  const drawnPage = useRef<Page | null>(null)
  const restarts = useRef(0)
  // The log being read, and where it was on screen, while new logs arrive above it; the value whose menu is open.
  const anchor = useRef<{ key: string; top: number } | null>(null)
  const menuNow = useRef(menu)
  menuNow.current = menu
  // The log a link opened (plan sls-open-in-place): placed in the link's own search, on its page, its row marked.
  const target = useMemo(() => (tab.log ? pairOf(tab.log) : null), [tab.log])
  const targetKey = target ? `${target.packId}|${target.packMeta}` : null
  // Being placed: each read of the link's search carries the log (`at`) until an answer says where it is or why not;
  // another page ends it, another order or size places it again, the owner's own search forgets it (§2.4). A tab whose
  // log was placed (`placed`) is not placed again when shown again (D10).
  const placing = useRef(target !== null && tab.placed === undefined)
  // Where it was last found, and in which search (`of`, placeOf): the line keeps saying so on another page. Not known
  // after a remount, or after a page change while it was being placed (§3 B).
  const [foundAt, setFoundAt] = useState<{ n: number; page: number; of: string } | null>(null)
  // The placed row is centred once its page is drawn, the tab shown; the 前后文 that opened by itself (case 34).
  const centring = useRef(false)
  const autoContext = useRef<SlsLog | null>(null)
  // The log as its pair names it, for 前后文 (看这条日志): its fields are read there.
  const pairLog = useMemo((): SlsLog | null => (target ? { time: target.time, source: null, topic: null, packId: target.packId, packMeta: target.packMeta, tags: {}, fields: {} } : null), [target])

  useEffect(() => {
    let live = true
    slsIndex(tab.project, tab.logstore).then((value) => { if (live) setIndex({ state: 'ok', value }) }).catch((error: unknown) => { if (live) setIndex({ state: 'error', error }) })
    return () => { live = false }
  }, [tab.project, tab.logstore, indexTry])

  const searchOf = (r: Ran): SlsSearch => ({ project: tab.project, logstore: tab.logstore, from: r.from, to: r.to, query: r.query })
  /** The answer to a read that placed the log: `placed` on the tab (D10; its page is kept where it is drawn). A log
   *  link with no query whose log could not be reached opens 前后文 by itself, once (case 34). */
  const placedAs = (located: SlsLocated, query: string): void => {
    placing.current = false
    if (located.found) centring.current = true
    const n = located.found ? undefined : located.read ?? located.before ?? located.seconds
    props.onRemember(tab.id, { placed: located.found ? true : { why: located.why, ...(n === undefined ? {} : { n }) } })
    if (located.found || !FAR.includes(located.why) || (query !== '' && query !== '*') || autoContext.current || !pairLog) return
    autoContext.current = pairLog
    setContext((now) => now ?? pairLog)
  }
  /** `log`: the link's log to place: Rust reads the page that holds it (`at`), else page 1 and why not (`located`). */
  const readLogs = (r: Ran, at: number, size: number, newest: boolean, number: number, by: By, log: typeof target = null): void => {
    // While it is read again, what is shown stays: the logs, or what went wrong (not taken away to be said again). A
    // centring still waiting (the tab hidden) is for a page about to be replaced.
    setLogs((now) => (now?.state === 'ok' || now?.state === 'error' ? now : { state: 'loading' }))
    setLogsBusy(by)
    setRetrying((now) => ({ ...now, logs: false }))
    centring.current = false
    retryRefused(() => slsLogs(searchOf(r), size, (at - 1) * size, newest, log ?? undefined),
      { stale: () => seq.current !== number, waiting: (on) => setRetrying((now) => ({ ...now, logs: on })) })
      .then((value) => {
        if (seq.current !== number) return
        setLogsBusy(null)
        // The log's page, drawn under its own number (a later click on page 1 is another list); `located` only while the
        // log is still wanted (× may have forgotten it meanwhile).
        const shown = value.located?.found ? value.located.page : at
        const located = log && placing.current ? value.located : undefined
        const first = (shown - 1) * size
        const listed = `${runs.current}/${shown}/${size}/${newest ? 'newest' : 'oldest'}`
        const keys = logKeys(value.logs)
        const was = drawnPage.current?.list === listed ? drawnPage.current : null
        let page: Page
        if (!was) {
          // A new list (another search, page, order or size): it rises; what was opened, closed or pointed at goes. The
          // placed log's page opens only that log: the others are one line each, so the logs around it are in view.
          page = { ...value, at: shown, first, list: listed, marks: listed, keys, quiet: false }
          setCollapsed(located?.found ? new Set(keys.filter((key) => key !== targetKey)) : new Set()); setUnfold(false); setMenu(null)
        } else if (keys.join('\n') === was.keys.join('\n')) {
          // The same logs again: they stay as they are drawn (open or closed, their menu, their text).
          page = { ...was, ...value, logs: was.logs, keys: was.keys }
        } else {
          // The same list with logs new in it (the timer): only those pop in, the others stay as the owner left them, and
          // the log being read stays where it is. A stream of new logs (more than rise one by one) is drawn without marks,
          // and its marks start over. (The marks forget the logs that left: a long watch piles nothing up.)
          const before = new Map(was.keys.map((key, i) => [key, was.logs[i]!]))
          const quiet = keys.filter((key) => !before.has(key)).length > STAGGER_CAP
          const kept = value.logs.map((log, i) => before.get(keys[i]!) ?? log)
          page = { ...value, logs: kept, at: shown, first, list: listed, marks: quiet ? `${listed}#${++restarts.current}` : was.marks, keys, quiet }
          const box = scroller.current
          // The one whose value's menu is open is being read too, at the top as well (or its menu would point elsewhere).
          const picked = menuNow.current ? was.logs.indexOf(menuNow.current.log) : -1
          const stays = picked >= 0 && keys.includes(was.keys[picked]!) ? picked : box && box.scrollTop > 0 ? was.keys.findIndex((key) => keys.includes(key)) : -1
          const frame = list.current?.children[stays]
          anchor.current = box && frame ? { key: was.keys[stays]!, top: frame.getBoundingClientRect().top - box.getBoundingClientRect().top } : null
          setCollapsed((now) => (now.size === 0 ? now : new Set(keys.filter((key) => now.has(key)))))
          setMenu((now) => (now && !kept.includes(now.log) ? null : now))
        }
        drawnPage.current = page
        setLogs({ state: 'ok', value: page })
        // The page an answer that carries the log is drawn under is the tab's page, × or not: shown and kept agree.
        if (value.located) { setPage(shown); props.onRemember(tab.id, { page: shown }) }
        if (located) placedAs(located, r.query)
        if (located?.found) setFoundAt({ n: located.offset + 1, page: shown, of: placeOf(r, size, newest) })
      })
      .catch((error: unknown) => {
        if (seq.current !== number) return
        setLogsBusy(null)
        // The timer's read that failed leaves the logs as they are drawn; what went wrong is said above them.
        if (by === 'auto' && drawnPage.current) { setLogs((now) => (now?.state === 'ok' ? { ...now, failed: error } : now)); return }
        drawnPage.current = null
        setLogs({ state: 'error', error })
        setCollapsed(new Set()); setUnfold(false); setMenu(null)
      })
  }
  /** Runs the query over the time (a preset counted from now again), from page 1. `by` 'auto': the timer reading the
   *  same search again, on the page shown. */
  const run = (next: { query?: string; time?: SlsTime; page?: number } = {}, by: By = 'run'): void => {
    // The timer waits for a read still on its way (it would replace the owner's, and settle their button too early).
    if (by === 'auto' && (histBusy !== null || logsBusy !== null)) return
    // The timer reads again what ran, not what is being typed (the box and the history are left alone).
    const query = by === 'auto' && ran ? ran.query : (next.query ?? draft).replace(/\s*\n\s*/g, ' ').trim()
    const chosen = next.time ?? time
    const range = resolveTime(chosen)
    const r: Ran = { query, time: chosen, ...range }
    // The owner's search with the same query and time (重试, 再查一次, 再找一次) places the link's log again; another
    // forgets it: the line and the marks belong to the AI's search (D15).
    const forget = by === 'run' && target !== null && ran !== null && (query !== ran.query || JSON.stringify(chosen) !== JSON.stringify(ran.time))
    if (by === 'run' && target !== null) placing.current = !forget
    const log = placing.current ? target : null
    if (by === 'run') runs.current += 1
    const number = ++seq.current
    const histNumber = ++histSeq.current
    const listed = String(runs.current)
    // The timer keeps the owner on the page they are reading (a read that fails leaves it drawn under its own number);
    // the log being placed answers its own page.
    const start = log ? 1 : by === 'auto' ? page : Math.max(1, next.page ?? 1)
    setTime(chosen); setRan(r); setPage(start)
    setHist((now) => (now?.state === 'ok' || now?.state === 'error' ? now : { state: 'loading' }))
    setHistBusy(by)
    setRetrying((now) => ({ ...now, hist: false }))
    retryRefused(() => slsHistogram(searchOf(r), colour),
      { stale: () => histSeq.current !== histNumber, waiting: (on) => setRetrying((now) => ({ ...now, hist: on })), refusal: (value) => value.chartDenied })
      .then((value) => { if (histSeq.current === histNumber) { setHistBusy(null); setHist({ state: 'ok', value: { ...value, list: listed } }) } })
      // The timer's read that failed leaves the bars as they are; what went wrong is said above them.
      .catch((error: unknown) => { if (histSeq.current === histNumber) { setHistBusy(null); setHist((now) => (by === 'auto' && now?.state === 'ok' ? { ...now, failed: error } : { state: 'error', error })) } })
    readLogs(r, start, perPage, reverse, number, by, log)
    props.onRemember(tab.id, { query, time: chosen, page: start, ...(forget ? { log: undefined, mark: undefined, placed: undefined } : {}) })
    if (by === 'auto') return
    setDraft(query)
    write((current) => ({ ...current, history: query ? [query, ...(current.history ?? []).filter((one) => one !== query)].slice(0, 20) : current.history, times: next.time ? rememberTime(current.times, chosen) : current.times }))
  }
  const runRef = useRef(run)
  runRef.current = run
  // 黑白 → 彩色: what ran is read again, so the bars get their level split now, not at the next search.
  const colourWas = useRef(colour)
  useEffect(() => {
    if (colour && !colourWas.current && ran) runRef.current({}, 'auto')
    colourWas.current = colour
  }, [colour]) // eslint-disable-line react-hooks/exhaustive-deps
  // The first look runs the query the tab was left with, on the page it was left on, scrolled where it was.
  useEffect(() => { runRef.current({ page: tab.page }, 'first') }, []) // eslint-disable-line react-hooks/exhaustive-deps
  // Gone (the tab closed, another role reads the page anew): a refusal being read again quietly stops.
  useEffect(() => () => { seq.current += 1; histSeq.current += 1 }, [])
  const scrollBack = useRef<number | null>(placing.current ? null : tab.scroll ?? null)
  useEffect(() => {
    if (logs?.state !== 'ok' || scrollBack.current === null) return
    if (scroller.current) scroller.current.scrollTop = scrollBack.current
    scrollBack.current = null
  }, [logs])
  // A new page of logs starts at its top (the list did not empty in between); the same page read again stays where it is.
  const shownList = logs?.state === 'ok' ? logs.value.list : undefined
  useLayoutEffect(() => { if (scrollBack.current === null && scroller.current) scroller.current.scrollTop = 0 }, [shownList])
  // Logs new above the one being read push nothing: it is put back where it was on screen (WebKit keeps no scroll anchor).
  const shownPage = logs?.state === 'ok' ? logs.value : null
  useLayoutEffect(() => {
    const at = anchor.current
    anchor.current = null
    const box = scroller.current
    const frame = at && shownPage ? list.current?.children[shownPage.keys.indexOf(at.key)] : undefined
    if (at && box && frame) box.scrollTop += frame.getBoundingClientRect().top - box.getBoundingClientRect().top - at.top
  }, [shownPage])
  // A tab shown in an Ops page that is itself shown: only then it refreshes and answers ⌘F.
  const paneShown = usePaneShown()
  const live = props.active && paneShown
  /** Centres the placed row in what the list shows (below the ⌘F box), or puts a row taller than that 8 px under its
   *  top (D9): offsetTop arithmetic, which the rows' rise does not move, never scrollIntoView (it scrolls the section
   *  around the list too). `glide`: 回到这条, smooth unless the owner turned motion down. False: nothing to centre yet. */
  const centreRow = (glide: boolean): boolean => {
    const box = scroller.current
    const frames = list.current?.children
    const at = shownPage && targetKey ? shownPage.keys.indexOf(targetKey) : -1
    const frame = at >= 0 ? (frames?.[at] as HTMLElement | undefined) : undefined
    const first = frames?.[0] as HTMLElement | undefined
    const last = frames?.[frames.length - 1] as HTMLElement | undefined
    if (!box || !frame || !first || !last || box.clientHeight === 0) return false
    // Counted from the first row, not the list's top: the room under the ⌘F box (the list's top padding) eases in for
    // 150 ms after ⌘F opens. The end from the rows' layout: their rise (a transform) adds to what scrolls until it ends.
    const room = finding ? (isNarrow() ? 64 : 48) : 0
    const view = box.clientHeight - room
    const y = frame.offsetTop - first.offsetTop
    const most = last.offsetTop + last.offsetHeight - first.offsetTop + room - box.clientHeight
    const top = Math.max(0, Math.min(most, frame.offsetHeight <= view ? y - (view - frame.offsetHeight) / 2 : y - 8))
    if (glide && motionWanted()) box.scrollTo({ top, behavior: 'smooth' })
    else box.scrollTop = top
    return true
  }
  // Once per placing, after the effect above that puts a new list at its top, before paint: the first frame painted
  // is already centred.
  useLayoutEffect(() => {
    if (!centring.current || !live || !centreRow(false)) return
    centring.current = false
    // shortcut: one re-measure on the next frame (a late layout: fonts, a JSON value laid out); more frames if the harness shows later shifts.
    const again = requestAnimationFrame(() => { centreRow(false) })
    return () => cancelAnimationFrame(again)
  }, [shownPage, live]) // eslint-disable-line react-hooks/exhaustive-deps -- centreRow reads the page drawn now
  const rememberRef = useRef(props.onRemember)
  rememberRef.current = props.onRemember
  useEffect(() => {
    if (!props.active) return
    const el = scroller.current
    return () => rememberRef.current(tab.id, { scroll: el?.scrollTop ?? 0 })
  }, [props.active, tab.id])
  useEffect(() => {
    if (auto === 0 || !live) return
    const timer = window.setInterval(() => runRef.current({}, 'auto'), auto * 1000)
    return () => window.clearInterval(timer)
  }, [auto, live])

  const goPage = (next: number, size = perPage, newest = reverse, by: By = 'page'): void => {
    if (!ran) return
    // Another order or page size places the link's log again in it (D14), as 回到这条 does; another page ends its
    // placing (the line then says where it was found, or, not found yet, that it is not on this page). The order and
    // size stay with the tab.
    const log = target && (by === 'sort' || by === 'size' || by === 'back') ? target : null
    const ends = placing.current && !log
    placing.current = log !== null
    setPage(next)
    readLogs(ran, log ? 1 : next, size, newest, ++seq.current, by, log)
    props.onRemember(tab.id, { page: next, ...(ends ? { placed: true } : {}), ...(by === 'sort' ? { order: newest ? 'newest' : 'oldest' } : {}), ...(by === 'size' ? { size } : {}) })
  }
  const histFailure = failure(hist)
  const logsFailure = failure(logs)
  // No count: the counts failed (whatever the reason), or were read without one. A count kept while the timer's read
  // failed still stands.
  const countUnavailable = hist?.state === 'error' || (hist?.state === 'ok' && hist.value.total === null)
  const total = (hist?.state === 'ok' ? hist.value.total : null) ?? shownPage?.count ?? (countUnavailable ? null : 0)
  // The log's page is drawn before the count is in: never fewer pages than the one shown.
  const pages = countUnavailable ? page + (shownPage?.nextCursor ? 1 : 0) : Math.max(page, Math.ceil((total ?? 0) / perPage))
  const shownLogs = useMemo(() => (logs?.state === 'ok' ? logs.value.logs : []), [logs])

  // The find box opened by hand slides in; drawn again with its tab it is simply there. Closed, it fades out.
  const findArrives = useRef(false)
  useEffect(() => { findArrives.current = false })
  const openFind = (): void => { findArrives.current = !finding; setFinding(true) }
  const openFindRef = useRef(openFind)
  openFindRef.current = openFind
  const findLeave = useLeave(finding)
  // What the find looks for, for the logs shown as objects (they open what holds it); null: the find is closed. Given
  // once typing pauses, so the objects are not drawn again at every key (the find itself marks what is shown at once).
  const [findText, setFindText] = useState(tab.find ?? '')
  useEffect(() => { const timer = window.setTimeout(() => setFindText(tab.find ?? ''), FIND_PAUSE_MS); return () => window.clearTimeout(timer) }, [tab.find])
  const findNow = useMemo(() => (finding ? findTerms(findText) : null), [finding, findText])
  // 搜全部日志: the find's terms become the query, run here over the same time. The query it replaces, run or only
  // typed, goes into 最近的查询, to go back to.
  const searchAll = (text: string): void => {
    const typed = draft.replace(/\s*\n\s*/g, ' ').trim()
    if (typed) write((current) => ({ ...current, history: [typed, ...(current.history ?? []).filter((one) => one !== typed)].slice(0, 20) }))
    run({ query: findQuery(findTerms(text.trim())) })
  }
  // ⌘F finds in the logs shown (this tab only); not under a dialog.
  useEffect(() => {
    if (!live) return
    const key = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'f' && !dialogOpen()) {
        event.preventDefault()
        openFindRef.current()
        document.querySelector<HTMLInputElement>('[data-testid="sls-find-input"]')?.select()
      }
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [live])

  const toggle = useCallback((name: string) => setCollapsed((now) => { const next = new Set(now); if (next.has(name)) next.delete(name); else next.add(name); return next }), [])
  const copyLog = useCallback((log: SlsLog) => { copyTextToClipboard(JSON.stringify(log, null, 2)).then(() => notify('success', o('sls.copied')), (error: unknown) => notify('error', errorText(error))) }, [])
  // One sheet at a time: a click that falls through one that is fading out opens nothing.
  const openContext = useCallback((log: SlsLog) => setContext((now) => now ?? log), [])
  const openMenu = useCallback((pick: ValuePick) => setMenu(pick), [])
  // The line above the list (B): where the link's log is (its number in the search, its page, the pages once counted),
  // and its related id's 分页 when the log is on the page shown (its fields are known only there) and the search is not
  // already that id's (an sls_find or trace link, or the 分页 this opens).
  const targetRow = shownPage && targetKey ? shownPage.keys.indexOf(targetKey) : -1
  const targetLog = targetRow >= 0 ? shownPage!.logs[targetRow]! : null
  const counted = hist?.state === 'ok' && hist.value.total !== null
  // Not on the page shown: where it was found, while the search shown is the one it was found in.
  const known = foundAt && ran && foundAt.of === placeOf(ran, perPage, reverse) ? foundAt : null
  const placedAt = targetRow >= 0 ? { n: shownPage!.first + targetRow + 1, page: shownPage!.at, pages: counted ? pages : null }
    : known ? { n: known.n, page: known.page, pages: counted ? Math.max(known.page, pages) : null } : null
  const related = useMemo(() => {
    const one = targetLog && index.state === 'ok' && ran ? relatedQuery(targetLog, index.value) : null
    const id = one ? markedValues(targetLog!, [one.name]).get(one.name)?.value ?? '' : ''
    return one && ran && ran.query !== one.query && !ran.query.includes(id) ? one : null
  }, [targetLog, index, ran])
  const lineArrive = useArrive(target && tab.placed !== undefined ? (tab.placed === true ? 'placed' : tab.placed.why) : null, 'pg-swap-in')
  /** ×: the log is forgotten for good (the line and its marks go, and stay gone when the tab is shown again). */
  const forget = (): void => { placing.current = false; props.onRemember(tab.id, { log: undefined, mark: undefined, placed: undefined }) }
  const openGrafana = useContext(OpenGrafana)
  const link = props.grafanaLink
  const actions: ValueActions = {
    onAdd: (key, value, exclude) => runRef.current({ query: addTerm(draft, key, value, exclude) }),
    onNewTab: (key, value) => props.onNewTab(addTerm('', key, value), time),
    onCopy: (text) => { copyTextToClipboard(text).then(() => notify('success', o('sls.copied')), (error: unknown) => notify('error', errorText(error))) },
    grafana: openGrafana && link ? (pick, kind) => {
      const namespace = kind === 'namespace' ? pick.value : namespaceOf(pick.log)
      const vars: Record<string, string[]> = {}
      if (namespace && link.namespaceVar) vars[link.namespaceVar] = [namespace]
      if (kind === 'pod' && link.nameVar) vars[link.nameVar] = [appOfPod(pick.value)]
      openGrafana({ dashboardUid: link.dashboardUid, vars, since: ((pick.log.time ?? Math.floor(Date.now() / 1000)) - 1800) * 1000 })
    } : null,
  }
  const setDisplay = (next: SlsDisplay): void => { writeSlsDisplay({ ...next }) }
  const copyLink = (): void => {
    const r = ran ?? { query: draft, ...resolveTime(time) }
    copyTextToClipboard(consoleUrl({ project: tab.project, logstore: tab.logstore, region: props.region, query: r.query || '*', from: r.from, to: r.to }))
      .then(() => notify('success', o('sls.link_copied')), (error: unknown) => notify('error', errorText(error)))
  }
  const download = (kind: 'json' | 'csv'): void => {
    const text = kind === 'json' ? logsJson(shownLogs) : logsCsv(shownLogs)
    const url = URL.createObjectURL(new Blob([text], { type: kind === 'json' ? 'application/json' : 'text/csv' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `${tab.logstore}-p${page}.${kind}`
    a.click()
    URL.revokeObjectURL(url)
    setPop(null)
  }
  const narrow = (from: number, to: number): void => run({ time: { from, to } })
  // The logs drawn, not their read: the timer reading the same ones again finds nothing anew (and scrolls nowhere).
  const version = useMemo(() => ({ shownLogs, collapsed, unfold, display, shownFields }), [shownLogs, collapsed, unfold, display, shownFields])
  // If both reads are denied, offer a role for the logs. The chart is secondary.
  const searchFailure = errorCode(histFailure) === 'ROLE_DENIED' && errorCode(logsFailure) === 'ROLE_DENIED' ? logsFailure : histFailure ?? logsFailure
  const problem = (index.state === 'error' && errorCode(index.error) === 'NO_INDEX' ? index.error : undefined) ?? searchFailure
  // 正在重试… stands in for the red box, except when only the timer (自动刷新) is reading again a problem already said:
  // the refusal that outlasted its waits stays said (with its 换角色), not hidden again at every tick.
  const quietRetry = (retrying.logs || retrying.hist) && (problem === undefined || (retrying.logs && logsBusy !== 'auto') || (retrying.hist && histBusy !== 'auto'))
  const shownFieldList = shownFields.length > 0 ? shownFields : null
  // The three outcomes, each said its own way (owner, 2026-11-28): 查询失败 under the query box (red, the problem);
  // 范围不完整 (amber) and 查不到 (blue: read in full, nothing matched) above the list, naming the place and the MYT range.
  const where = tab.place ? `${tab.place.site} · ${tab.place.env} · ${tab.logstore}` : tab.logstore
  const range = ran ? mytRange(ran.from, ran.to) : ''
  const incomplete = problem === undefined && ran !== null && logs?.state === 'ok' && (!logs.value.complete || (hist?.state === 'ok' && !hist.value.complete))
  const nothing = problem === undefined && ran !== null && !incomplete && page === 1 && logs?.state === 'ok' && logs.value.logs.length === 0
  // What the owner pressed carries a light while it is read, then settles (or shakes when it failed): the search
  // button, the page's number, the order, the page size. The timer's reads show nothing of this.
  const failed = hist?.state === 'error' || logs?.state === 'error'
  const searchLook = useSettle(histBusy === 'run' || logsBusy === 'run', failed)
  const pageLook = useSettle(logsBusy === 'page', logs?.state === 'error')
  const sortLook = useSettle(logsBusy === 'sort', logs?.state === 'error')
  const sizeLook = useSettle(logsBusy === 'size', logs?.state === 'error')
  // The logs: a new list (another search, page, order or size) rises row by row; the same list read again moves
  // nothing, and a log new in it pops in. With no log, the words saying so are its one row.
  const rowMotion = useListMotion(`sls-logs:${tab.id}:${shownPage?.marks ?? ''}`, shownPage ? (shownPage.keys.length > 0 ? shownPage.keys : [NO_LOG]) : [])
  // Said in other words, it arrives; the timer meeting the same problem again moves nothing.
  const problemArrive = useArrive(problem === undefined ? null : errorText(problem))
  // A view that took another's place (a tab opened later, a kept tab shown again) fades in; one drawn with its page
  // does not (the page around it swaps in). Taken off once played, so coming back to Ops plays nothing again.
  const entering = useEntrance(props.active, props.arrive)
  // A value's menu that closes fades out, drawn as it last was.
  const menuLeave = useLeave(menu !== null)
  const lastMenu = useRef(menu)
  if (menu) lastMenu.current = menu
  const shownMenu = menu ?? (menuLeave.leaving ? lastMenu.current : null)
  const seenTags = useMemo(() => [...new Set(shownLogs.flatMap((log) => chipsOf(log).map((chip) => chip.id)))], [shownLogs])
  // The page's longest shown field name, at most 24 characters (the names' column adds 1 for the ':' after each).
  const nameWidth = useMemo(() => Math.min(24, Math.max(0, ...shownLogs.flatMap((log) => Object.keys(log.fields).filter((key) => shownFields.length === 0 || shownFields.includes(key)).map(nameColumns)))), [shownLogs, shownFields])

  return (
    // Opacity only, so the menus and sheets inside stay where they are.
    <SlsColour.Provider value={colour}>
    <AppLogView.Provider value={{ layout: display.appLogs ?? 'table', onLayout: (appLogs) => setDisplay({ ...display, appLogs }) }}>
    <div className={cn(entering && 'pg-message-in', 'relative flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 px-3 py-2')} hidden={!props.active} data-testid="sls-view" data-logstore={tab.logstore} data-colour={colour ? 'on' : 'off'}>
      <header className="flex flex-wrap items-center gap-1.5">
        {/* What is read: the site · environment it was opened for, the logstore, and the range read, in MYT. */}
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          {tab.place && <span className="shrink-0 rounded-control border border-primary/40 bg-[var(--pg-ly-accent-soft)] px-1.5 text-[12px] font-bold leading-5 text-[var(--pg-ly-accent-ink)]" data-testid="sls-view-place">{`${tab.place.site} · ${tab.place.env}`}</span>}
          <h2 className="pg-ly-display min-w-0 truncate text-[15px] font-bold" data-testid="sls-view-title">{tab.logstore}</h2>
          {ran && <span className="whitespace-nowrap font-mono text-[12px] tabular-nums text-muted-foreground" data-testid="sls-view-range">{mytRange(ran.from, ran.to)}</span>}
        </div>
        <span className="flex-1" />
        <SlsTimePicker time={time} recent={local.times ?? []} onChange={(next) => run({ time: next })} />
        <Pop {...popOf('auto')} testId="sls-auto" label={o('sls.auto.title')} title={o('sls.auto.title')} align="right" className={cn(SQUARE, auto > 0 && 'w-auto gap-1 px-2 text-primary')}
          trigger={<><Gauge aria-hidden="true" />{auto > 0 && <span className="text-xs font-semibold">{o('sls.auto.every', { n: auto })}</span>}</>}>
          {AUTO.map((n) => <button key={n} type="button" data-choice className={cn(CHOICE, auto === n && 'font-semibold')} aria-pressed={auto === n} onClick={() => { setAuto(n); setPop(null) }} data-testid={`sls-auto-${n}`}>{n === 0 ? o('sls.auto.off') : o('sls.auto.every', { n })}</button>)}
        </Pop>
        <Pop {...popOf('index')} testId="sls-index" label={o('sls.index.title')} align="right" className={cn(BAR, 'h-[26px] text-[12px]')} panelClassName="w-[300px]"
          trigger={<><ListTree aria-hidden="true" />{o('sls.index.title')}<ChevronDown aria-hidden="true" /></>}>
          {index.state === 'loading' && <Quiet>{o('common.loading')}</Quiet>}
          {index.state === 'error' && <ProblemNote error={index.error} onRetry={() => { setIndex({ state: 'loading' }); setIndexTry((n) => n + 1) }} />}
          {index.state === 'ok' && (
            <>
              <p className="px-2 py-1 text-xs text-muted-foreground" data-testid="sls-index-fulltext">{index.value.fullText ? o('sls.index.full_text_on') : o('sls.index.full_text_off')}</p>
              {flatFields(index.value.fields).map((field) => (
                <div key={field.name} className="flex items-center gap-2 px-2 py-1 text-[12.5px]" data-testid="sls-index-field">
                  <TypeBadge type={field.type} /><span className="min-w-0 flex-1 truncate font-mono">{field.name}</span>{field.alias && <span className="truncate text-xs text-muted-foreground">{field.alias}</span>}
                </div>
              ))}
            </>
          )}
        </Pop>
        <SavedQueries pop={popOf('saved')} saved={local.saved ?? []} current={{ project: tab.project, logstore: tab.logstore, query: draft, time }}
          onSave={(saved) => write((current) => ({ ...current, saved: [saved, ...(current.saved ?? [])] }))}
          onDelete={(at) => write((current) => ({ ...current, saved: (current.saved ?? []).filter((_, i) => i !== at) }))}
          onOpen={(saved) => { setPop(null); if (saved.project === tab.project && saved.logstore === tab.logstore) run({ query: saved.query, time: saved.time }); else props.onOpenSaved(saved) }} />
        <DisplaySettings pop={popOf('display')} testId="sls-display" display={display} tags={seenTags} onChange={setDisplay} />
        <button type="button" className={SQUARE} aria-label={o('sls.copy_link')} title={o('sls.copy_link')} onClick={copyLink} data-testid="sls-copy-link"><Share2 aria-hidden="true" /></button>
      </header>

      <QueryBar draft={draft} history={local.history ?? []} pop={popOf('history')} onDraft={setDraft} onRun={(query) => run(query === undefined ? {} : { query })} look={searchLook} />

      {/* 重试 is the owner's search (what the box holds); by itself the note reads as the timer does: what ran, on the page shown. */}
      {quietRetry
        ? <p role="status" className="py-1 text-[13px] text-muted-foreground" data-testid="sls-retrying">{o('common.retrying')}</p>
        : problem !== undefined && <div className={problemArrive || undefined}><ProblemNote error={problem} lead={tab.place ? o('sls.note.failed', { where }) : undefined} onRetry={() => run({})} onAutoRetry={() => runRef.current({}, 'auto')} testId="sls-problem" /></div>}

      <Histogram hist={hist} ran={ran} colour={colour} onNarrow={narrow} elapsed={logs?.state === 'ok' ? logs.value.elapsedMs : null} busy={histBusy === 'run'} />

      <div className="flex min-h-0 flex-1 gap-2.5">
        <section className="pg-ly-sheet relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" aria-label={o('sls.logs.title')} data-testid="sls-logs">
          <div className="flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-[var(--pg-ly-line-soft)] px-2.5 py-1 text-[12px]" data-testid="sls-toolbar">
            <button type="button" className={cn(SQUARE, 'h-[22px] w-[22px]')} aria-label={collapsed.size > 0 ? o('sls.logs.expand_all') : o('sls.logs.collapse_all')} title={collapsed.size > 0 ? o('sls.logs.expand_all') : o('sls.logs.collapse_all')} data-testid="sls-expand-all"
              onClick={() => { if (collapsed.size > 0) { setCollapsed(new Set()); setUnfold(true) } else { setCollapsed(new Set(shownPage?.keys)); setUnfold(false) } }}>
              {collapsed.size > 0 ? <ChevronsUpDown aria-hidden="true" /> : <ChevronsDownUp aria-hidden="true" />}
            </button>
            <span className="flex items-center gap-1.5 whitespace-nowrap">{o('sls.logs.wrap')}<Switch label={o('sls.logs.wrap')} checked={display.wrap} onChange={(wrap) => setDisplay({ ...display, wrap })} /></span>
            <button type="button" className={cn(BAR, 'h-[22px] text-[12px]', sortLook)} aria-label={reverse ? o('sls.logs.newest_first') : o('sls.logs.oldest_first')} onClick={() => { setReverse(!reverse); goPage(1, perPage, !reverse, 'sort') }} data-testid="sls-sort">{o('sls.logs.time')} {reverse ? '↓' : '↑'}</button>
            <button type="button" className={cn(BAR, 'h-[22px] text-[12px]')} onClick={openFind} data-testid="sls-find-open"><Search aria-hidden="true" />{o('sls.find.button')}<kbd className="font-sans text-[11px] text-muted-foreground">⌘F</kbd></button>
            <Pop {...popOf('download')} testId="sls-download" label={o('sls.logs.download')} title={o('sls.logs.download')} className={cn(SQUARE, 'h-[22px] w-[22px]')} trigger={<Download aria-hidden="true" />}>
              <button type="button" data-choice className={CHOICE} onClick={() => download('json')} disabled={shownLogs.length === 0} data-testid="sls-download-json">{o('sls.logs.download_json')}</button>
              <button type="button" data-choice className={CHOICE} onClick={() => download('csv')} disabled={shownLogs.length === 0} data-testid="sls-download-csv">{o('sls.logs.download_csv')}</button>
            </Pop>
            <DisplaySettings pop={popOf('display-bar')} testId="sls-display-bar" small display={display} tags={seenTags} onChange={setDisplay} />
            <span className="flex-1" />
            <Pager page={page} pages={pages} total={total} currentPageOnly={countUnavailable} perPage={perPage} onPage={goPage} look={pageLook} sizeLook={sizeLook}
              onPerPage={(size) => { setPerPage(size); write((current) => ({ ...current, perPage: size })); goPage(1, size, reverse, 'size') }} />
          </div>
          {/* The link's log: where it is, or why it was not placed. Outside the find box's wrapper, so ⌘F never covers it. */}
          {target && tab.placed !== undefined && (
            <div className={lineArrive || undefined}>
              <SlsPlaced placed={tab.placed} where={placedAt} related={related?.name ?? null} time={target.time} context={context !== null && context === autoContext.current}
                onBack={() => { if (!centreRow(true)) goPage(page, perPage, reverse, 'back') }} onRelated={() => { if (related && ran) props.onNewTab(related.query, ran.time, tab.log) }}
                onShow={() => { if (pairLog) openContext(pairLog) }} onAgain={() => run({ query: ran?.query })} onClose={forget} />
            </div>
          )}
          <div className="relative flex min-h-0 flex-1 flex-col">
          {findLeave.shown && props.active && <SlsFind target={list} scroller={scroller} version={version} initial={tab.find} arrive={findArrives.current} leaving={findLeave.leaving} onQuery={(find) => props.onRemember(tab.id, { find })} onClose={() => { setFinding(false); props.onRemember(tab.id, { find: undefined }) }} onSearchAll={searchAll} />}
          <FindTerms.Provider value={findNow}>
          {incomplete && (
            <SlsNote tone="warn" title={o('sls.note.incomplete_title')} testId="sls-note-incomplete"
              action={<button type="button" className="text-[12.5px] font-semibold text-[var(--pg-ly-info)] hover:underline" onClick={() => run({})}>{o('sls.note.again')}</button>}>
              {o('sls.note.incomplete', { where, range })}
            </SlsNote>
          )}
          <div ref={scroller} className="relative min-h-0 flex-1 overflow-auto" data-testid="sls-log-scroller">
            {/* What is shown stays, paler, while the owner's next search or page is read: it is about to be replaced. */}
            <div ref={list} aria-busy={logsBusy !== null || undefined} style={{ '--sls-names': `${nameWidth + 1}ch` } as CSSProperties} className={cn('transition-[opacity,padding] duration-150 motion-reduce:transition-none', shownPage && logsBusy !== null && logsBusy !== 'auto' && 'opacity-60', finding && 'pt-12 max-[767px]:pt-16')}>
              {logs?.state === 'loading' && <Quiet>{o('common.loading')}</Quiet>}
              {shownPage && shownPage.logs.length === 0 && <div {...rowMotion.row(NO_LOG)}>{nothing
                ? <div data-testid="sls-logs-empty"><SlsNote tone="info" title={o('sls.note.none_title')} testId="sls-note-none">{o('sls.note.none', { where, range })}</SlsNote>
                  {shownPage.emptyHint && (() => {
                    const hint = shownPage.emptyHint
                    const sep = o('sls.note.tag_sep')
                    return (
                      <SlsNote tone="warn" title={o('sls.note.tag_title')} testId="sls-note-tag"
                        action={<button type="button" className="text-[12.5px] font-semibold text-[var(--pg-ly-info)] hover:underline" onClick={() => run({ query: hint.query })}>{o('sls.note.tag_use')}</button>}>
                        {o('sls.note.tag', { fields: hint.fields.join(sep), tags: hint.fields.map((f) => queryKey('tag', f)).join(sep), count: hint.count })}
                      </SlsNote>
                    )
                  })()}</div>
                : <Quiet testId="sls-logs-empty">{o('sls.logs.none')}</Quiet>}</div>}
              {shownPage && shownPage.logs.map((log, i) => {
                const name = shownPage.keys[i]!
                // The marks sit on a frame around the row, so a row is not drawn again for them; a quiet page takes none.
                const moves = shownPage.quiet ? null : rowMotion.row(name)
                // The link's log: the accent and bar, its marked keys ringed, every field (one hidden in 显示字段 too).
                const marked = name === targetKey
                return (
                  <div key={name} className={moves?.className || undefined} style={moves?.style}>
                    <LogRow log={log} n={shownPage.first + i + 1} name={name} display={display} open={!collapsed.has(name)} unfold={unfold} fields={marked ? null : shownFieldList}
                      target={marked} marks={marked ? tab.mark : undefined}
                      onToggle={toggle} onPick={openMenu} onContext={openContext} onCopy={copyLog} />
                  </div>
                )
              })}
            </div>
          </div>
          </FindTerms.Provider>
          </div>
        </section>
      </div>
      {shownMenu && <ValueMenu pick={shownMenu} leaving={menu === null} page={shownPage} actions={actions} onClose={() => setMenu(null)} />}
      {context && <SlsContextSheet project={tab.project} logstore={tab.logstore} log={context} onClose={() => setContext(null)} />}
    </div>
    </AppLogView.Provider>
    </SlsColour.Provider>
  )
}

function QueryBar(props: { draft: string; history: readonly string[]; pop: { open: boolean; onOpenChange(open: boolean): void }; onDraft(text: string): void; onRun(query?: string): void; /** The search's state on its button (motion.ts useSettle). */ look: string }): ReactElement {
  const area = useRef<HTMLTextAreaElement>(null)
  // One line that grows with what is typed (a query never holds a line break).
  // i18n-ignore: CSS
  useEffect(() => { const el = area.current; if (el) { el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 140)}px` } }, [props.draft])
  return (
    <div className="flex items-stretch gap-1.5">
      <Pop {...props.pop} testId="sls-history" label={o('sls.query.history')} title={o('sls.query.history')} className={cn(SQUARE, 'h-full min-h-[28px]')} panelClassName="w-[min(560px,80vw)]" trigger={<History aria-hidden="true" />}>
        <GroupHead>{o('sls.query.history')}</GroupHead>
        {props.history.length === 0 && <p className="px-2.5 py-1 text-xs text-muted-foreground">{o('sls.query.history_none')}</p>}
        {props.history.map((query) => <button key={query} type="button" data-choice className={cn(CHOICE, 'font-mono text-[12px]')} onClick={() => { props.pop.onOpenChange(false); props.onRun(query) }} data-testid="sls-history-item"><span className="truncate">{query}</span></button>)}
      </Pop>
      <label className="flex min-h-[28px] min-w-0 flex-1 items-start gap-2 rounded-control border-[1.5px] border-[var(--pg-ly-line)] bg-card px-2 py-[2.5px] focus-within:border-primary/60">
        <span aria-hidden="true" className="select-none border-r border-[var(--pg-ly-line-soft)] pr-2 font-mono text-[12.5px] leading-5 text-muted-foreground">1</span>
        <textarea ref={area} rows={1} aria-label={o('sls.query.label')} value={props.draft} spellCheck={false} data-testid="sls-query"
          onChange={(event) => props.onDraft(event.target.value.replace(/\n/g, ' '))}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); props.onRun() } }}
          className="min-w-0 flex-1 resize-none border-0 bg-transparent p-0 font-mono text-[12.5px] leading-5 outline-none" />
      </label>
      <button type="button" className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-control bg-primary px-3 text-[12.5px] font-semibold text-primary-foreground hover:bg-primary/85', props.look)} onClick={() => props.onRun()} data-testid="sls-run">
        <Search className="h-3.5 w-3.5" aria-hidden="true" />{o('sls.query.run')}
      </button>
    </div>
  )
}

function Histogram(props: { hist: Loaded<Counts> | null; ran: Ran | null; /** 彩色: bars split by level when the split is known. */ colour: boolean; elapsed: number | null; onNarrow(from: number, to: number): void; /** The owner's search is read: the bars shown are about to be replaced. */ busy: boolean }): ReactElement {
  const [drag, setDrag] = useState<{ a: number; b: number } | null>(null)
  const buckets = props.hist?.state === 'ok' ? props.hist.value.buckets : []
  // A new search's bars grow from the baseline, left to right; the same search read again (the timer) grows nothing,
  // a bar more than last time included (the range moved on: a bar is a stretch of time, not a row that arrived).
  const search = props.hist?.state === 'ok' ? props.hist.value.list : ''
  const grow = useEntrance(search)
  const max = Math.max(1, ...buckets.map((b) => b.count))
  const dragRef = useRef(drag)
  dragRef.current = drag
  useEffect(() => {
    if (!drag) return
    const up = (): void => {
      const now = dragRef.current
      setDrag(null)
      if (!now) return
      const lo = buckets[Math.min(now.a, now.b)]
      const hi = buckets[Math.max(now.a, now.b)]
      if (lo && hi) props.onNarrow(lo.from, hi.to)
    }
    document.addEventListener('mouseup', up)
    return () => document.removeEventListener('mouseup', up)
  }, [drag !== null]) // eslint-disable-line react-hooks/exhaustive-deps
  const inDrag = (i: number): boolean => drag !== null && i >= Math.min(drag.a, drag.b) && i <= Math.max(drag.a, drag.b)
  const short = (n: number): string => (n >= 1_000_000 ? `${Math.round(n / 100_000) / 10}M` : n >= 1000 ? `${Math.round(n / 100) / 10}K` : String(n))
  const ticks = buckets.length > 0 ? Array.from({ length: Math.min(8, buckets.length) }, (_, k) => buckets[Math.floor((k * (buckets.length - 1)) / Math.max(1, Math.min(8, buckets.length) - 1))]!) : []
  const total = props.hist?.state === 'ok' ? props.hist.value.total : null
  const chartDenied = props.hist?.state === 'ok' ? props.hist.value.chartDenied : undefined
  const complete = props.hist?.state === 'ok' && total !== null ? props.hist.value.complete : null
  // The count rolls in when it is first known and when it changes (the timer's same count moves nothing). Its words
  // are drawn anew for each count, so a second change right after the first rolls too.
  const totalArrive = useArrive(total, 'pg-tick')
  // 彩色 and a level told in the range: each bar in three, errors at the bottom (none told: one colour, as before).
  const levels = props.colour && props.hist?.state === 'ok' ? props.hist.value.levels : undefined
  const split = levels !== undefined && levels.buckets.length === buckets.length && levels.bad + levels.warn > 0 ? levels : null
  // A chart read that failed (refused, or anything else) has nothing to draw: only the line saying the total is
  // unavailable, with no axis, ticks or empty plot under it.
  const drawn = props.hist?.state !== 'error'
  const key = (tone: string, word: string, n: number): ReactElement => (
    <span className="inline-flex items-center gap-1 whitespace-nowrap text-[11.5px] text-muted-foreground"><span aria-hidden="true" className={cn('h-2.5 w-2.5 rounded-tiny', tone)} />{word}<b className="font-semibold tabular-nums text-foreground">{n.toLocaleString()}</b></span>
  )
  return (
    <section className={drawn ? 'pg-ly-sheet shrink-0 px-3 pb-1 pt-1.5' : 'pg-ly-sheet shrink-0 px-3 py-1.5'} aria-label={o('sls.hist.title')} data-testid="sls-histogram">
      <div className="flex items-center gap-2 text-[12px]">
        <b key={String(total)} data-testid="sls-total" className={totalArrive || undefined}>{total === null && (chartDenied || props.hist?.state === 'error') ? o('sls.hist.count_unavailable') : o('sls.hist.total', { n: total === null ? '…' : total.toLocaleString() })}</b>
        {split && total !== null && (
          <span className="ml-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5" aria-label={o('sls.hist.legend')} data-testid="sls-hist-legend">
            {key('bg-[var(--pg-ly-log-bar-bad)]', o('sls.hist.bad'), split.bad)}{key('bg-[var(--pg-ly-log-bar-warn)]', o('sls.hist.warn'), split.warn)}{key('bg-[var(--pg-ly-log-bar-rest)]', o('sls.hist.rest'), Math.max(0, total - split.bad - split.warn))}
          </span>
        )}
        <span className="flex-1" />
        {props.elapsed !== null && <span className="text-xs text-muted-foreground">{o('sls.hist.elapsed', { ms: props.elapsed })}</span>}
        {complete !== null && <span className={cn('text-xs font-semibold', complete ? 'text-[var(--pg-ly-ok-ink)]' : 'text-[var(--pg-ly-warn-ink)]')} data-testid="sls-complete">{complete ? o('sls.hist.complete') : o('sls.hist.incomplete')}</span>}
      </div>
      {/* Paler while the owner's search is read, as the logs are. */}
      {drawn && <div className={cn('relative mt-1 flex select-none items-end gap-[3px] transition-opacity duration-150 motion-reduce:transition-none', chartDenied ? 'min-h-[44px]' : 'ml-9 h-[44px]', props.busy && buckets.length > 0 && 'opacity-60')} role="group" aria-label={o('sls.hist.bars')} onMouseLeave={() => undefined}>
        {!chartDenied && <div aria-hidden="true" className="absolute -left-9 bottom-0 top-[-4px] flex w-8 flex-col justify-between text-right text-[10px] text-muted-foreground"><span>{short(max)}</span><span>0</span></div>}
        {props.hist?.state === 'loading' && <span className="m-auto text-xs text-muted-foreground">{o('common.loading')}</span>}
        {/* The role may read the logs but not their chart: the count stands, the chart says why it is not drawn. */}
        {chartDenied && (
          <span className="m-auto flex flex-wrap items-center justify-center gap-x-3 text-xs text-muted-foreground" role="status" data-testid="sls-chart-denied">
            {o('sls.hist.chart_denied', { role: (chartDenied.details as { role?: string } | undefined)?.role ?? '' })}
            <RoleSwitch error={chartDenied} className={LINK} chart />
          </span>
        )}
        {/* Bars of a chart, not touch targets: the narrow window's 44 px minimum width (page.css) would push 30 of them past the edge. */}
        {buckets.map((bucket, i) => (
          <button key={i} type="button" data-testid="sls-bar" aria-label={split ? o('sls.hist.bar_levels', { from: stamp(bucket.from), to: stamp(bucket.to), n: bucket.count, bad: split.buckets[i]!.bad, warn: split.buckets[i]!.warn }) : tn('ops.sls.hist.bar', bucket.count, { from: stamp(bucket.from), to: stamp(bucket.to) })}
            onMouseDown={(event) => { event.preventDefault(); setDrag({ a: i, b: i }) }} onMouseEnter={() => drag && setDrag({ ...drag, b: i })}
            onClick={(event) => { if (event.detail === 0) props.onNarrow(bucket.from, bucket.to) }}
            className={cn('flex h-full min-w-[2px]! flex-1 flex-col p-0 outline-none focus-visible:ring-2 focus-visible:ring-ring/50', inDrag(i) && 'bg-[var(--pg-ly-accent-soft)]')}>
            {/* Drawn anew for each search (a bare mark, nothing kept in it), so a search right after another grows too. */}
            {split ? (
              // Errors at the bottom, warnings over them, the rest on top; a hairline between. A bar SLS has not read whole is paler.
              <span key={search} data-testid="sls-bar-split" className={cn('flex w-full flex-col-reverse overflow-hidden rounded-tiny', !bucket.complete && 'opacity-60', inDrag(i) && 'opacity-80', grow && 'pg-sls-bar-in')}
                style={{ height: `${Math.max(bucket.count > 0 ? 3 : 0, (bucket.count / max) * 100)}%`, marginTop: 'auto', '--pg-i': Math.floor((i * STAGGER_CAP) / buckets.length) } as CSSProperties}>
                <span className="block w-full shrink-0 bg-[var(--pg-ly-log-bar-bad)]" style={{ height: `${Math.min(100, (split.buckets[i]!.bad / Math.max(1, bucket.count)) * 100)}%`, minHeight: split.buckets[i]!.bad > 0 ? 2 : 0 }} />
                <span className="block w-full shrink-0 border-b border-[var(--pg-ly-sheet)] bg-[var(--pg-ly-log-bar-warn)]" style={{ height: `${Math.min(100, (split.buckets[i]!.warn / Math.max(1, bucket.count)) * 100)}%`, minHeight: split.buckets[i]!.warn > 0 ? 2 : 0 }} />
                <span className="block w-full flex-1 border-b border-[var(--pg-ly-sheet)] bg-[var(--pg-ly-log-bar-rest)]" />
              </span>
            ) : (
              <span key={search} className={cn('block w-full rounded-tiny', bucket.complete ? 'bg-[oklch(0.72_0.13_145)]' : 'bg-[oklch(0.8_0.09_80)]', inDrag(i) && 'bg-[oklch(0.62_0.14_145)]', grow && 'pg-sls-bar-in')}
                style={{ height: `${Math.max(bucket.count > 0 ? 3 : 0, (bucket.count / max) * 100)}%`, marginTop: 'auto', '--pg-i': Math.floor((i * STAGGER_CAP) / buckets.length) } as CSSProperties} />
            )}
          </button>
        ))}
      </div>}
      {drawn && <div aria-hidden="true" className="ml-9 mt-0.5 flex justify-between text-[10px] tabular-nums text-muted-foreground">{ticks.map((bucket, k) => <span key={k}>{stamp(bucket.from).slice(11)}</span>)}</div>}
    </section>
  )
}

function Pager(props: { page: number; pages: number; total: number | null; currentPageOnly: boolean; perPage: number; onPage(page: number): void; onPerPage(size: number): void
  /** The read of a page on its number, and of a page size on its choice (useSettle). */ look: string; sizeLook: string }): ReactElement {
  const [jump, setJump] = useState('')
  // The same count as the histogram's, rolling in as that one does.
  const countArrive = useArrive(props.total, 'pg-tick')
  const go = (): void => { const n = Number.parseInt(jump, 10); if (Number.isFinite(n) && n >= 1) { props.onPage(Math.min(n, props.pages)); setJump('') } }
  const cell = 'grid h-5 min-w-5 place-items-center rounded-control px-1 tabular-nums text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground disabled:opacity-40'
  return (
    <div className="flex flex-wrap items-center gap-1.5 whitespace-nowrap" data-testid="sls-pager">
      <label className="flex items-center gap-1 text-muted-foreground">{o('sls.page.per_page')}
        {/* The light is drawn on a frame: a select draws none of its own. */}
        <span className={cn('relative inline-flex rounded-control', props.sizeLook)} data-testid="sls-per-page-frame">
          <select value={props.perPage} onChange={(event) => props.onPerPage(Number(event.target.value))} data-testid="sls-per-page" className="h-[22px] rounded-control border border-[var(--pg-ly-line)] bg-card px-1.5 text-foreground">
            {/* A link's size other than these shows as it is. */}
            {[...new Set<number>([...PER_PAGE, props.perPage])].sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </span>
      </label>
      <span key={props.total} data-testid="sls-count" className={countArrive || undefined}>{props.total === null ? o('sls.hist.count_unavailable') : o(props.currentPageOnly ? 'sls.page.received' : 'sls.page.total', { n: props.total.toLocaleString() })}</span>
      <nav className="flex items-center gap-0.5" aria-label={o('sls.page.pages')}>
        <button type="button" className={cell} disabled={props.page <= 1} aria-label={o('sls.page.prev')} onClick={() => props.onPage(props.page - 1)} data-testid="sls-page-prev">‹</button>
        {pagerPages(props.page, props.pages).map((n, i) => (n === null
          ? <span key={`gap${i}`} className="px-0.5 text-muted-foreground">…</span>
          : <button key={n} type="button" aria-current={n === props.page ? 'page' : undefined} onClick={() => props.onPage(n)} data-testid={`sls-page-${n}`}
            className={cn(cell, n === props.page && 'border border-primary font-semibold text-primary', n === props.page && props.look)}>{n}</button>))}
        <button type="button" className={cell} disabled={props.page >= props.pages} aria-label={o('sls.page.next')} onClick={() => props.onPage(props.page + 1)} data-testid="sls-page-next">›</button>
      </nav>
      <label className="flex items-center gap-1 text-muted-foreground">{o('sls.page.jump')}
        <input type="number" min={1} max={props.pages} value={jump} onChange={(event) => setJump(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') go() }} data-testid="sls-jump"
          className="h-[22px] w-12 rounded-control border border-[var(--pg-ly-line)] bg-card px-1.5 text-foreground" />
      </label>
      <button type="button" className={cn(BAR, 'h-[22px] px-2 text-[12px]')} onClick={go} data-testid="sls-jump-go">{o('sls.page.go')}</button>
    </div>
  )
}

function DisplaySettings(props: { pop: { open: boolean; onOpenChange(open: boolean): void }; testId: string; small?: boolean; display: SlsDisplay; tags: readonly string[]; onChange(display: SlsDisplay): void }): ReactElement {
  const { display } = props
  const hidden = new Set(display.hiddenTags)
  const all = [...new Set([...props.tags, ...display.hiddenTags])]
  return (
    <Pop {...props.pop} testId={props.testId} label={o('sls.display.title')} title={o('sls.display.title')} align="right" className={cn(SQUARE, props.small && 'h-[22px] w-[22px]')} panelClassName="w-[420px] max-w-[90vw]" trigger={<Settings2 aria-hidden="true" />}>
      <div className="flex flex-col gap-2.5 p-1.5">
        <label className="flex items-center justify-between gap-2 text-[13px]">{o('sls.display.wrap')}<Switch label={o('sls.display.wrap')} checked={display.wrap} onChange={(wrap) => props.onChange({ ...display, wrap })} /></label>
        <div className="flex flex-col gap-1 text-[13px]">{o('sls.display.colour')}
          <Segmented<'on' | 'off'> label={o('sls.display.colour')} value={display.colour === false ? 'off' : 'on'} onChange={(on) => props.onChange({ ...display, colour: on === 'on' })} testId={`${props.testId}-colour`}
            options={[{ value: 'on', label: o('sls.display.colour_on') }, { value: 'off', label: o('sls.display.colour_off') }]} />
        </div>
        <div className="flex flex-col gap-1 text-[13px]">{o('sls.display.time')}
          <Segmented<SlsDisplay['timeFormat']> label={o('sls.display.time')} value={display.timeFormat} onChange={(timeFormat) => props.onChange({ ...display, timeFormat })} testId={`${props.testId}-time`}
            options={[{ value: 'short', label: o('sls.display.time_short') }, { value: 'full', label: o('sls.display.time_full') }, { value: 'iso', label: o('sls.display.time_iso') }]} />
        </div>
        <div className="flex flex-col gap-1 text-[13px]">{o('sls.display.json')}
          <Segmented<'object' | 'raw'> label={o('sls.display.json')} value={display.json ?? 'object'} onChange={(json) => props.onChange({ ...display, json })} testId={`${props.testId}-json`}
            options={[{ value: 'object', label: o('sls.object.object') }, { value: 'raw', label: o('sls.object.raw') }]} />
        </div>
        <div className="flex flex-col gap-1 text-[13px]">{o('sls.display.app_logs')}
          <Segmented<AppLogLayout> label={o('sls.display.app_logs')} value={display.appLogs ?? 'table'} onChange={(appLogs) => props.onChange({ ...display, appLogs })} testId={`${props.testId}-app-logs`}
            options={APP_LOG_WORDS.map((one) => ({ value: one.value, label: o(one.word) }))} />
        </div>
        <div className="flex flex-col gap-0.5 text-[13px]">{o('sls.display.tags')}
          {all.length === 0 && <span className="text-xs text-muted-foreground">{o('sls.display.tags_none')}</span>}
          {all.map((tag) => (
            <label key={tag} className="flex items-center gap-2 py-0.5 font-mono text-[12px]">
              <input type="checkbox" checked={!hidden.has(tag)} data-testid={`${props.testId}-tag-${tag}`} className="h-3.5 w-3.5 accent-[var(--color-primary)]"
                onChange={(event) => props.onChange({ ...display, hiddenTags: event.target.checked ? display.hiddenTags.filter((one) => one !== tag) : [...display.hiddenTags, tag] })} />
              {/* i18n-ignore: SLS field names */}
              {tag === 'source' ? '__source__' : tag === 'topic' ? '__topic__' : `__tag__:${tag}`}
            </label>
          ))}
        </div>
      </div>
    </Pop>
  )
}

/** A name for each saved query that stays the same while the list changes around it. A repeat is numbered from the
 *  oldest, so the one saved last (on top) is the new name, and it is the one that pops in. */
function savedKeys(saved: readonly SlsSaved[]): string[] {
  const seen = new Map<string, number>()
  return [...saved].reverse().map((one) => {
    const name = JSON.stringify([one.name, one.project, one.logstore, one.query, one.time])
    const n = seen.get(name) ?? 0
    seen.set(name, n + 1)
    return n === 0 ? name : `${name}#${n}`
  }).reverse()
}

function SavedQueries(props: { pop: { open: boolean; onOpenChange(open: boolean): void }; saved: readonly SlsSaved[]; current: Omit<SlsSaved, 'name'>; onSave(saved: SlsSaved): void; onDelete(at: number): void; onOpen(saved: SlsSaved): void }): ReactElement {
  const [name, setName] = useState('')
  // Each saved query's name (a repeat numbered): the one just saved pops in on top of the list.
  const names = savedKeys(props.saved)
  const savedMotion = useListMotion('sls-saved', names)
  return (
    <Pop {...props.pop} testId="sls-saved" label={o('sls.saved.title')} title={o('sls.saved.title')} align="right" className={SQUARE} panelClassName="w-[360px]" trigger={<Star aria-hidden="true" />}>
      <form className="flex flex-col gap-1.5 p-1.5" onSubmit={(event) => { event.preventDefault(); props.onSave({ ...props.current, name: name.trim() || props.current.query || '*' }); setName('') }}>
        <span className="text-xs text-muted-foreground">{o('sls.saved.save_lead')}</span>
        <div className="flex gap-1.5">
          <input aria-label={o('sls.saved.name')} value={name} onChange={(event) => setName(event.target.value)} data-testid="sls-saved-name" className="h-8 min-w-0 flex-1 rounded-control border border-[var(--pg-ly-line)] bg-card px-2 text-[13px]" />
          <button type="submit" className={cn(BAR, 'bg-primary text-primary-foreground hover:bg-primary/85')} data-testid="sls-saved-save">{o('sls.saved.save')}</button>
        </div>
      </form>
      <GroupHead>{o('sls.saved.list')}</GroupHead>
      {props.saved.length === 0 && <p className="px-2.5 py-1 text-xs text-muted-foreground">{o('sls.saved.none')}</p>}
      {props.saved.map((saved, i) => (
        <div key={names[i]} className={cn('flex items-center gap-1', savedMotion.row(names[i]!).className)} style={savedMotion.row(names[i]!).style} data-testid="sls-saved-item">
          <button type="button" data-choice className={cn(CHOICE, 'flex-col items-start gap-0')} onClick={() => props.onOpen(saved)}>
            <span className="w-full truncate font-medium">{saved.name}</span>
            <span className="w-full truncate text-[11.5px] text-muted-foreground">{saved.logstore} · {timeLabel(saved.time)} · <span className="font-mono">{saved.query || '*'}</span></span>
          </button>
          <button type="button" className="grid h-7 w-7 shrink-0 place-items-center rounded-control text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-destructive" aria-label={o('sls.saved.delete', { name: saved.name })} onClick={() => props.onDelete(i)} data-testid="sls-saved-delete"><Trash2 className="h-3.5 w-3.5" aria-hidden="true" /></button>
        </div>
      ))}
    </Pop>
  )
}
