// The one log a link opened (`penguin://open/sls?…&log=<time>|<packId>|<packMeta>&mark=…`), as a card above the
// results: one context read (0 before, 1 after) fetches it by its pair, at any traffic; its first line is its time
// (Malaysia time, said so) and each marked value; below that the log itself, open, the marked keys' folds open and
// the keys ringed. When the log carries a related id (a traceId, else a requestId), the search below becomes that id,
// so the list is small and this log is marked in it (SlsView). A log no longer in SLS (context's QUERY_ERROR) is one
// line in the card's place, not a toast (the toast corner sits on the time picker and 查询分析); the results show as
// usual either way. Read only.
import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { X } from 'lucide-react'

import { cn } from '../../features/workbench/cn'
import { ExactNumber } from '../../lib/exactJson'
import { errorCode, errorText, slsContext, type SlsIndex, type SlsLog } from '../opsApi'
import type { SlsDisplay, SlsTab } from '../opsLocal'
import { o } from '../ops.strings'
import { LogRow, type ValuePick } from './SlsLogs'
import { isBox, jsonIn, linesOf, markPaths } from './slsJson'
import { term, valueText } from './slsState'

/** A link's `log`: its time and pair (the packMeta holds `|` itself, the packId never does). */
export function pairOf(log: string): { time: number; packId: string; packMeta: string } | null {
  const [time, packId, ...meta] = log.split('|')
  return time && packId && meta.length > 0 ? { time: Number(time), packId, packMeta: meta.join('|') } : null
}

/** A log's time as Malaysia time (UTC+8, no daylight saving), the date with it, said so. */
// i18n-ignore: a time zone's name
export const mytTime = (seconds: number): string => `${new Date((seconds + 8 * 3600) * 1000).toISOString().slice(0, 19).replace('T', ' ')} MYT`

const shownValue = (value: unknown): string =>
  typeof value === 'string' ? linesOf(value)[0] ?? '' : value instanceof ExactNumber ? value.text : isBox(value) ? '{…}' : String(value)

/** Each name's first value in the log: a top-level field, else the shallowest key of that name in the JSON its fields hold. */
export function markedValues(log: SlsLog, names: readonly string[]): Map<string, { value: string; top: boolean }> {
  const out = new Map<string, { value: string; top: boolean }>()
  for (const name of names) if (name in log.fields) out.set(name, { value: valueText(log.fields[name]), top: true })
  for (const value of Object.values(log.fields)) {
    const rest = names.filter((name) => !out.has(name))
    if (rest.length === 0) break
    const json = jsonIn(valueText(value))
    if (json) for (const one of markPaths(json.value, rest).found) out.set(one.name, { value: shownValue(one.value), top: false })
  }
  return out
}

/** The ids that tie a request's logs together, the trace first. */
const RELATED = ['traceId', 'trace_id', 'requestId', 'request_id', 'reqId', 'x-penguin-id']
const ID = /^[A-Za-z0-9_.:/+=@-]{4,256}$/

/** The search for the logs sharing this log's related id: the id as a phrase over full text, or as its field's term
 *  when only that field is indexed; null when the log has none, or the logstore cannot search for it. */
export function relatedQuery(log: SlsLog, index: SlsIndex): { name: string; query: string } | null {
  const found = markedValues(log, RELATED)
  for (const name of RELATED) {
    const one = found.get(name)
    if (!one || !ID.test(one.value)) continue
    if (index.fullText) return { name, query: `"${one.value}"` }
    if (one.top && index.fields.some((field) => field.name === name)) return { name, query: term(name, one.value) }
  }
  return null
}

type Read = { state: 'loading' } | { state: 'ok'; log: SlsLog } | { state: 'gone' } | { state: 'error'; error: unknown }

export function SlsTarget(props: {
  tab: SlsTab; display: SlsDisplay; index: SlsIndex | null
  /** The related id's search (SlsView runs it once per link). */ onRelated(query: string): void
  /** The search the list below shows: the related id's, said so on the card's last line. */ query: string | null
  onClose(): void; onPick(pick: ValuePick): void; onContext(log: SlsLog): void; onCopy(log: SlsLog): void
}): ReactElement | null {
  const { tab, index, onRelated } = props
  const pair = useMemo(() => (tab.log ? pairOf(tab.log) : null), [tab.log])
  const marks = useMemo(() => tab.mark ?? [], [tab.mark])
  const [read, setRead] = useState<Read>({ state: 'loading' })
  useEffect(() => {
    if (!pair) return
    let live = true
    setRead({ state: 'loading' })
    const asked: SlsLog = { time: pair.time, source: null, topic: null, packId: pair.packId, packMeta: pair.packMeta, tags: {}, fields: {} }
    slsContext(tab.project, tab.logstore, asked, 0, 1).then((answer) => {
      if (!live) return
      const one = answer.logs.find((each) => each.index === 0 && each.packId === pair.packId && each.packMeta === pair.packMeta)
      setRead(one ? { state: 'ok', log: one } : { state: 'gone' })
    }, (error: unknown) => {
      // SLS answers a log that is not there (expired, or a wrong pair) with QUERY_ERROR, never an empty context.
      if (live) setRead(errorCode(error) === 'QUERY_ERROR' ? { state: 'gone' } : { state: 'error', error })
    })
    return () => { live = false }
  }, [tab.project, tab.logstore, pair])
  const found = read.state === 'ok' ? read.log : null
  const related = useMemo(() => (found && index ? relatedQuery(found, index) : null), [found, index])
  useEffect(() => { if (related) onRelated(related.query) }, [related, onRelated])
  const values = useMemo(() => (found ? markedValues(found, marks) : new Map<string, { value: string; top: boolean }>()), [found, marks])

  if (!pair || read.state === 'loading') return null
  const close = (
    <button type="button" aria-label={read.state === 'ok' ? o('sls.target.close') : o('sls.target.dismiss')} title={read.state === 'ok' ? o('sls.target.close') : o('sls.target.dismiss')} onClick={props.onClose} data-testid="sls-target-close"
      className="grid h-6 w-6 shrink-0 place-items-center rounded-control text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground"><X className="h-3.5 w-3.5" aria-hidden="true" /></button>
  )
  if (read.state !== 'ok') return (
    <div role="status" data-testid={read.state === 'gone' ? 'sls-target-gone' : 'sls-target-failed'}
      className={cn('pg-swap-in flex items-center gap-x-3 border-b border-[var(--pg-ly-line-soft)] px-3 py-2 text-[12.5px] leading-[18px]', read.state === 'gone' ? 'bg-[var(--pg-ly-info-soft)]' : 'bg-[var(--pg-ly-bad-soft)]')}>
      <b className={cn('shrink-0', read.state === 'gone' ? 'text-[var(--pg-ly-info)]' : 'text-destructive')}>{o(read.state === 'gone' ? 'sls.target.gone_title' : 'sls.target.failed_title')}</b>
      <span className="min-w-0 flex-1 break-words text-foreground">{read.state === 'gone' ? o('sls.target.gone') : errorText(read.error)}</span>
      {close}
    </div>
  )
  const log = read.log
  const missing = marks.filter((name) => !values.has(name))
  return (
    // 前后文's「这条」 look: the soft accent background and the bar.
    <section aria-label={o('sls.target.label')} data-testid="sls-target" className="pg-swap-in border-b-2 border-[var(--pg-ly-line)] bg-[var(--pg-ly-accent-soft)] shadow-[inset_3px_0_0_var(--color-primary)]">
      <div className="flex items-start gap-2 px-3 pb-1 pt-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-1 text-[13px] leading-5" data-testid="sls-target-line">
          <span className="shrink-0 rounded-tiny bg-primary px-1.5 font-sans text-[11px] font-semibold leading-[18px] text-primary-foreground">{o('sls.target.badge')}</span>
          <b className="whitespace-nowrap font-mono tabular-nums" data-testid="sls-target-time">{mytTime(log.time ?? pair.time)}</b>
          {marks.filter((name) => values.has(name)).map((name) => {
            const value = values.get(name)!.value
            return (
              <span key={name} className="inline-flex min-w-0 items-baseline gap-1.5 before:text-muted-foreground before:content-['·']" data-testid="sls-target-value">
                <span className="font-mono text-[12px] text-muted-foreground">{name}</span>
                {/* A 5xx status reads as the failure it is. */}
                <b className={cn('break-all font-mono', /^5\d\d$/.test(value) && 'text-destructive')}>{value}</b>
              </span>
            )
          })}
          {missing.length > 0 && <span className="text-[12px] text-muted-foreground before:mr-2 before:content-['·']" data-testid="sls-target-missing">{o('sls.target.missing', { names: missing.join(', ') })}</span>}
        </div>
        {close}
      </div>
      <LogRow log={log} n={'' as unknown as number} name="target" display={props.display} open unfold={false} fields={null} marks={marks} className="border-b-0"
        onToggle={noop} onPick={props.onPick} onContext={props.onContext} onCopy={props.onCopy} />
      <p className="px-3 pb-1.5 text-[11.5px] text-muted-foreground" data-testid="sls-target-below">{related && props.query === related.query ? o('sls.target.below_related', { name: related.name }) : o('sls.target.below')}</p>
    </section>
  )
}

const noop = (): void => undefined
