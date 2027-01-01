// The one log a link opened (`penguin://open/sls?…&log=<time>|<packId>|<packMeta>&mark=…`) is shown in its place in
// the link's own search (plan sls-open-in-place): SlsView reads the page that holds it (`sls_logs` with `at`, which is
// sls::insight::locate, the AI's tool too) and marks its row. Here: a link's log, its marked values, its related id's
// search, and the one line above the list (B, owner 2026-12-07) that says where the log is, or why it was not placed.
// A line, never a toast (the toast corner sits on the time picker and 查询分析). Read only.
import type { ReactElement, ReactNode } from 'react'
import { LocateFixed, X } from 'lucide-react'

import { tx } from '../../lib/i18n'
import { ExactNumber } from '../../lib/exactJson'
import type { SlsIndex, SlsLog, SlsWhy } from '../opsApi'
import { o, type OpsKey } from '../ops.strings'
import { isBox, jsonIn, linesOf, markPaths } from './slsJson'
import { SlsNote } from './slsParts'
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

/** Each reason the log was not placed: its title, its words, amber when 再找一次 may place it, and its button (plan §4). */
const NOTES: Record<SlsWhy, { title: OpsKey; text: OpsKey; warn?: true; again?: true; show?: true }> = {
  gone: { title: 'sls.target.gone_title', text: 'sls.target.gone' },
  not_found: { title: 'sls.target.gone_title', text: 'sls.target.not_found' },
  not_in_search: { title: 'sls.target.not_in_search_title', text: 'sls.target.not_in_search', show: true },
  outside_window: { title: 'sls.target.outside_title', text: 'sls.target.outside', show: true },
  analytic: { title: 'sls.target.analytic_title', text: 'sls.target.analytic', show: true },
  too_many: { title: 'sls.target.far_title', text: 'sls.target.too_many', show: true },
  too_deep: { title: 'sls.target.far_title', text: 'sls.target.too_deep', show: true },
  incomplete: { title: 'sls.target.incomplete_title', text: 'sls.target.incomplete', warn: true, again: true },
  timeout: { title: 'sls.target.far_title', text: 'sls.target.timeout', warn: true, again: true },
}

const ACT = 'whitespace-nowrap text-[12.5px] font-semibold text-[var(--pg-ly-info)] hover:underline'

/** The line between the logs' toolbar and the list, outside the ⌘F box: where the link's log is, with 回到这条,
 *  只看同一次请求的日志 and ×; or, not placed, why (the list below is then page 1). */
export function SlsPlaced(props: {
  placed: true | { why: SlsWhy; n?: number }
  /** Its number in the search and its page (`pages` once the count is in); null: not on the page shown, and where it
   *  is not known (a remount, or a page change while it was being placed). */
  where: { n: number; page: number; pages: number | null } | null
  /** The related id's name, when its logs can be opened in a 分页 of their own. */ related: string | null
  /** The log's time (its link's), for `outside`. */ time: number
  /** Case 34: 前后文 opened by itself, still open. */ context: boolean
  onBack(): void; onRelated(): void; onShow(): void; onAgain(): void; onClose(): void
}): ReactElement {
  const close = (label: string): ReactNode => (
    <button type="button" aria-label={label} title={label} onClick={props.onClose} data-testid="sls-target-close"
      className="grid h-6 w-6 shrink-0 place-items-center rounded-control text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground"><X className="h-3.5 w-3.5" aria-hidden="true" /></button>
  )
  if (props.placed === true) {
    const at = props.where
    const n = at && <b className="font-semibold tabular-nums">{at.n.toLocaleString()}</b>
    const page = at && <b className="font-semibold tabular-nums">{at.page.toLocaleString()}</b>
    return (
      <div role="status" data-testid="sls-target-line" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--pg-ly-line-soft)] bg-card px-3 py-2 text-[12.5px] leading-[18px]">
        <LocateFixed className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
        {/* Narrow: the words on the first line, the buttons (44 px tall there) on the second. */}
        <span className="min-w-0 flex-1 text-foreground max-[767px]:basis-[calc(100%-26px)]" data-testid="sls-target-where">
          {!at ? o('sls.target.elsewhere') : at.pages === null ? tx('ops.sls.target.where_page', { n, page }) : tx('ops.sls.target.where', { n, page, pages: at.pages.toLocaleString() })}
        </span>
        <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
          <button type="button" className={ACT} onClick={props.onBack} data-testid="sls-target-back">{o('sls.target.back')}</button>
          {props.related !== null && <button type="button" className={ACT} title={o('sls.target.related_tip', { name: props.related })} onClick={props.onRelated} data-testid="sls-target-related">{o('sls.target.related')}</button>}
          {close(o('sls.target.close'))}
        </span>
      </div>
    )
  }
  const note = NOTES[props.placed.why]
  return (
    <SlsNote tone={note.warn ? 'warn' : 'info'} title={o(note.title)} testId="sls-target-note"
      action={(
        <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
          {note.show && <button type="button" className={ACT} onClick={props.onShow} data-testid="sls-target-show">{o('sls.target.show')}</button>}
          {note.again && <button type="button" className={ACT} onClick={props.onAgain} data-testid="sls-target-again">{o('sls.target.again')}</button>}
          {close(o('sls.target.dismiss'))}
        </span>
      )}>
      {o(note.text, { n: (props.placed.n ?? 0).toLocaleString(), time: mytTime(props.time) })}
      {props.context && <span className="ms-1" data-testid="sls-target-context">{o('sls.target.context_opened')}</span>}
    </SlsNote>
  )
}
