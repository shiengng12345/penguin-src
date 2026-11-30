// One pod's log with the tools people reach for: find (with a count), follow the newest lines, read JSON lines as
// time / level / message, wrap long lines, only the errors, copy and download.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { ArrowDownToLine, Braces, Copy, Download, Search, TriangleAlert, WrapText } from 'lucide-react'

import { notify } from '../components/page'
import { cn } from '../features/workbench/cn'
import { levelTone, readLine } from './argoLogs'
import { isErrorLine } from './jenkinsConsole'
import { useEntrance } from './motion'
import { argoLogs, errorText, type ArgoLogLine, type ArgoPod, type Place } from './opsApi'
import { o } from './ops.strings'
import { usePaneShown } from './paneState'
import { ArrivingProblem, RefreshButton } from './parts'

const FOLLOW_MS = 3000
const TONE: Record<string, string> = { bad: 'text-[#ff8f80]', warn: 'text-[#f5c86b]', info: 'text-[#7fb6ff]', quiet: 'text-[#8a909a]' }

function marked(text: string, query: string): ReactNode {
  const q = query.trim().toLowerCase()
  if (!q) return text
  const out: ReactNode[] = []
  let at = 0
  for (let i = text.toLowerCase().indexOf(q); i >= 0; i = text.toLowerCase().indexOf(q, at)) {
    out.push(text.slice(at, i), <mark key={i} className="rounded-tiny bg-yellow-400/40 text-inherit">{text.slice(i, i + q.length)}</mark>)
    at = i + q.length
  }
  out.push(text.slice(at))
  return out
}

/** An icon that switches a view on or off; its name shows on hover and to screen readers. */
function Toggle(props: { on: boolean; onChange(on: boolean): void; icon: ReactNode; label: string; testId: string }): ReactElement {
  return (
    <button type="button" aria-pressed={props.on} aria-label={props.label} title={props.label} onClick={() => props.onChange(!props.on)} data-testid={props.testId}
      className={cn('grid h-7 w-7 place-items-center rounded-tip transition-colors [&>svg]:h-3.5 [&>svg]:w-3.5', props.on ? 'bg-card text-foreground shadow-[0_1px_2px_rgb(0_0_0_/_18%)]' : 'text-muted-foreground hover:text-foreground')}>
      {props.icon}
    </button>
  )
}

const ICON_ACTION = 'grid h-7 w-7 place-items-center rounded-tip text-muted-foreground transition-colors hover:bg-[var(--pg-ly-well)] hover:text-foreground disabled:opacity-40 [&>svg]:h-3.5 [&>svg]:w-3.5'

/** `fill`: in a popup, the log box takes the height left under the toolbar and only it scrolls; elsewhere (a page that
 * scrolls) the window's height bounds it. */
export function ArgoPodLogs(props: { place: Place; app: string; pod: ArgoPod; fill?: boolean; /** A link's container (the pod's default when none). */ container?: string }): ReactElement {
  const [lines, setLines] = useState<ArgoLogLine[] | null>(null)
  // Older lines past the size cap: how many, and the cursor that reads them.
  const [older, setOlder] = useState<{ cursor: string; omitted: number } | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  const [follow, setFollow] = useState(true)
  const [pretty, setPretty] = useState(true)
  const [wrap, setWrap] = useState(false)
  const [errorsOnly, setErrorsOnly] = useState(false)
  // Lines opened in full by a click (error lines always are).
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set())
  const box = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const { place, app, pod, container } = props
  // Gives whether the log was read: a press of the refresh button settles or shakes on it.
  const load = useCallback((): Promise<boolean> => {
    setBusy(true)
    return argoLogs(place, app, pod, 500, undefined, container).then((page) => {
      setLines(page.lines); setOlder(page.olderCursor ? { cursor: page.olderCursor, omitted: page.olderOmitted } : null); setError(null); return true
    }, (failure: unknown) => { setError(failure); return false }).finally(() => setBusy(false))
  }, [place, app, pod, container])
  // Older lines go in front; following stops, so its next read does not put the newest page back in their place.
  const loadOlder = (): void => {
    if (!older) return
    setFollow(false)
    void argoLogs(place, app, pod, 500, older.cursor, container).then((page) => {
      setLines((now) => [...page.lines, ...(now ?? [])]); setOlder(page.olderCursor ? { cursor: page.olderCursor, omitted: page.olderOmitted } : null)
    }, (failure: unknown) => setError(failure))
  }
  useEffect(() => { void load() }, [load])
  // Following stops while the page is hidden; it reads again on its next beat once shown.
  const paneShown = usePaneShown()
  useEffect(() => {
    if (!follow || !paneShown) return
    const timer = window.setInterval(load, FOLLOW_MS)
    return () => window.clearInterval(timer)
  }, [follow, load, paneShown])
  const rows = useMemo(() => (lines ?? []).map((line) => ({ raw: line.content, read: readLine(line.content) })), [lines])
  const isBad = (r: { raw: string; read: ReturnType<typeof readLine> }): boolean => (r.read ? levelTone(r.read.level) === 'bad' || isErrorLine(r.read.message) : isErrorLine(r.raw))
  const shown = rows.map((r, i) => ({ ...r, i })).filter((r) => !errorsOnly || isBad(r))
  const q = query.trim().toLowerCase()
  const hits = q ? shown.filter((r) => r.raw.toLowerCase().includes(q)).length : 0
  const arrived = useEntrance(lines === null)
  // Stay at the newest line while following, unless the reader scrolled up.
  useEffect(() => {
    const el = box.current
    if (el && follow && atBottom.current) el.scrollTop = el.scrollHeight
  }, [lines, follow])
  const text = (): string => shown.map((r) => r.raw).join('\n')
  const copy = (): void => { void navigator.clipboard?.writeText(text()).then(() => notify('success', o('argo.logs.copied')), (e: unknown) => notify('error', errorText(e))) }
  const download = (): void => {
    const url = URL.createObjectURL(new Blob([text()], { type: 'text/plain' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `${pod.name}.log`
    a.click()
    URL.revokeObjectURL(url)
  }
  return (
    <div className={cn('flex min-h-0 flex-col gap-2.5', props.fill && 'flex-1')} data-testid="argo-pod-logs">
      <div className="flex items-center gap-2">
        <label className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-control border border-[var(--pg-ly-line)] px-2 focus-within:border-ring">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} aria-label={o('argo.logs.find')} className="min-w-0 flex-1 bg-transparent text-xs outline-none" data-testid="argo-logs-find" />
          {q && <span className="whitespace-nowrap text-[11.5px] tabular-nums text-muted-foreground" data-testid="argo-logs-count">{o('argo.logs.hits', { n: hits })}</span>}
        </label>
        <div className="flex items-center gap-0.5 rounded-control bg-[var(--pg-ly-well)] p-0.5" role="group" aria-label={o('argo.logs.view')}>
          <Toggle on={follow} onChange={setFollow} icon={<ArrowDownToLine />} label={o('argo.logs.follow')} testId="argo-logs-follow" />
          <Toggle on={pretty} onChange={setPretty} icon={<Braces />} label={o('argo.logs.pretty')} testId="argo-logs-pretty" />
          <Toggle on={wrap} onChange={setWrap} icon={<WrapText />} label={o('argo.logs.wrap')} testId="argo-logs-wrap" />
          <Toggle on={errorsOnly} onChange={setErrorsOnly} icon={<TriangleAlert />} label={o('argo.logs.errors_only')} testId="argo-logs-errors" />
        </div>
        <span className="flex items-center">
          <button type="button" className={ICON_ACTION} aria-label={o('argo.logs.copy')} title={o('argo.logs.copy')} disabled={shown.length === 0} onClick={copy}><Copy /></button>
          <button type="button" className={ICON_ACTION} aria-label={o('argo.logs.download')} title={o('argo.logs.download')} disabled={shown.length === 0} onClick={download} data-testid="argo-logs-download"><Download /></button>
          {/* Only the first read turns it: following reads every few seconds, and the follow button already says so. */}
          <RefreshButton onClick={load} busy={busy && lines === null} />
        </span>
      </div>
      {/* It swaps in, and its 重试 shows its read: the refresh button turns only for the first one. */}
      {error !== null && <ArrivingProblem error={error} place={place} onRetry={load} />}
      {older && <p className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="argo-logs-older">
        <span>{o('argo.logs.older_cut', { n: older.omitted })}</span>
        <button type="button" className="text-primary hover:underline" onClick={loadOlder}>{o('argo.logs.load_older')}</button>
      </p>}
      {/* Nothing read and the read failed: the problem alone, no empty box under it. */}
      {!(error !== null && lines === null) && <div ref={box} onScroll={(event) => { const el = event.currentTarget; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40 }}
        className={cn(props.fill ? 'min-h-[160px] flex-1' : 'max-h-[calc(100vh-280px)] min-h-[240px]', 'overflow-auto rounded-card bg-[#121317] py-2 font-mono text-[12px] leading-[1.7] text-[#d7dae0] [scrollbar-width:thin]')} data-testid="argo-logs-lines">
        {lines === null ? <p className="px-3 text-[#8a909a]">{o('common.loading')}</p>
          : shown.length === 0 ? <p className="px-3 text-[#8a909a]">{errorsOnly ? o('argo.logs.no_errors') : o('argo.empty_log')}</p>
            // The first lines read swap in for the loading line (inside the scroll box, not the box itself).
            : <div className={cn(arrived && 'pg-swap-in')}>{shown.map((r) => {
              const read = pretty ? r.read : null
              const bad = isBad(r)
              const tone = read && !bad ? levelTone(read.level) : bad ? 'bad' : null
              const full = wrap || bad || opened.has(r.i)
              const flip = (): void => setOpened((now) => { const next = new Set(now); if (next.has(r.i)) next.delete(r.i); else next.add(r.i); return next })
              return (
                <div key={r.i} data-testid="argo-log-line" data-bad={bad || undefined} onClick={bad || wrap ? undefined : flip} title={full ? undefined : o('argo.logs.open_line')}
                  className={cn('grid gap-x-2.5 px-3 hover:bg-white/[0.04]', read ? 'grid-cols-[64px_52px_minmax(0,1fr)]' : 'grid-cols-[minmax(0,1fr)]', full ? 'whitespace-pre-wrap break-all' : 'cursor-pointer whitespace-pre',
                    bad && 'bg-destructive/[0.12] shadow-[inset_2px_0_0_var(--color-destructive)]')}>
                  {read ? <>
                    {/* A time that is not a clock is cut at its column (never drawn over the level); the time as written on hover. */}
                    <span className="truncate text-[#6c727c]" title={read.stamp || undefined}>{read.time}</span>
                    <span className={cn('font-semibold', TONE[tone ?? 'quiet'])}>{bad && !read.level ? 'ERROR' : read.level || '·'}</span>
                    <span className={cn(!full && 'overflow-hidden text-ellipsis', bad && 'text-[#ffb3a8]')}>
                      {read.source && <span className="mr-2 rounded-tiny bg-white/[0.07] px-1 text-[11px] text-[#9aa0aa]">{read.source}</span>}
                      {marked(read.message, query)}{read.rest && <span className="text-[#8a909a]"> {marked(read.rest, query)}</span>}
                    </span>
                  </> : <span className={cn(!full && 'overflow-hidden text-ellipsis', bad && 'text-[#ffb3a8]')}>{marked(r.raw || ' ', query)}</span>}
                </div>
              )
            })}</div>}
      </div>}
    </div>
  )
}
