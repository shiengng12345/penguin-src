// The raw logs, as the SLS console draws them: each log's number, time, copy / 前后文 / open-close, a small table of
// its tags (C 小表格, approved by the owner 2026-12-01: a Chinese name each, long ids behind "+N"), then `key:` and its
// value; ERROR / WARN tinted, a long stack folded. Any value (tag or field) opens a menu: copy, add to or exclude from
// the query, a new tab for it, and Grafana where that value is a pod or a namespace. Rows are memoised: a page of 100
// logs with long stacks is drawn once, and the find box marks text without drawing it again.
import { Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type AnimationEvent, type CSSProperties, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Copy, Crosshair, ChartLine } from 'lucide-react'

import { formatDate } from '../../lib/i18n'
import { cn } from '../../features/workbench/cn'
import type { SlsLog } from '../opsApi'
import type { SlsDisplay } from '../opsLocal'
import { o, useOpsLanguage, type OpsKey } from '../ops.strings'
import { stamp } from './SlsTimePicker'
import { FindTerms, MARKED, ObjectValue } from './SlsObject'
import { foldsFor, jsonIn } from './slsJson'
import { CHOICE, tinted } from './slsParts'
import { CHIP, SlsColour, chipKind, isBadRow } from './slsColour'
import { FOLDED_LINES, queryKey, term, valueKind, valueText } from './slsState'

export interface ValuePick { kind: 'field' | 'tag' | 'source' | 'topic'; key: string; value: string; log: SlsLog; anchor: HTMLElement
  /** A value SLS cannot be asked for (what Node wrote in place of one, NaN, a bigint): its menu only copies. */
  copyOnly?: boolean }

/** A log's time as the display settings say, in MYT as every time the page shows (ISO with its +08:00). */
export function logTime(seconds: number | null, format: SlsDisplay['timeFormat']): string {
  if (seconds === null) return ''
  if (format === 'full') return stamp(seconds)
  if (format === 'iso') return `${stamp(seconds).replace(' ', 'T')}+08:00`
  return formatDate(new Date(seconds * 1000), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Asia/Kuala_Lumpur' })
}

/** A tag's value: whole up to 48 characters (an IP, a host, a pod, a uid). Longer (an image's address), the middle
 *  gives way to "…" and the end stays: from the last "/" (an image's name and version) when that is 9 to 30 characters,
 *  else the last 12. */
function short(text: string): string {
  if (text.length <= 48) return text
  const at = text.lastIndexOf('/')
  const keep = at >= 0 && text.length - at >= 9 && text.length - at <= 30 ? text.length - at : 12
  return `${text.slice(0, 47 - keep)}…${text.slice(-keep)}`
}

/** The tags the table names, in its order: its left column, then its right. */
const NAMED_TAGS: Record<string, OpsKey> = {
  _namespace_: 'sls.logs.tag.namespace', _pod_name_: 'sls.logs.tag.pod', _container_name_: 'sls.logs.tag.container', _image_name_: 'sls.logs.tag.image',
  __source__: 'sls.logs.tag.node_ip', _container_ip_: 'sls.logs.tag.pod_ip', __hostname__: 'sls.logs.tag.host', __path__: 'sls.logs.tag.file',
}
const TAG_ORDER = Object.keys(NAMED_TAGS)
/** Long ids nobody reads at a glance (a pod's uid, the cluster, the log group, the pack) and the receive time (it reads
 *  as a second time): behind "+N". shortcut: a log group is known by its key or its `k8s-group-` value. */
const ID_TAGS = new Set(['_pod_uid_', '__user_defined_id__', '__topic__', '__pack_id__', '__receive_time__'])
const isIdTag = (tag: Tag): boolean => ID_TAGS.has(tag.key) || tag.key.toLowerCase().includes('cluster') || tag.value.startsWith('k8s-group-')
/** The names of the ids behind "+N", apart from NAMED_TAGS so they keep out of TAG_ORDER: short names keep the table's
 *  columns where they were when "+N" opens (the raw key stays in the value's tip). */
const ID_NAMES: Record<string, OpsKey> = {
  _pod_uid_: 'sls.logs.tag.pod_uid', __user_defined_id__: 'sls.logs.tag.log_group', __pack_id__: 'sls.logs.tag.pack_id',
  __receive_time__: 'sls.logs.tag.receive_time', __topic__: 'sls.logs.tag.topic',
}
/** A tag's name in the table: its Chinese name, or its key as written (no `__tag__:`). */
const tagName = (tag: Tag): string => {
  const key = NAMED_TAGS[tag.key] ?? ID_NAMES[tag.key] ?? (tag.key.toLowerCase().includes('cluster') ? 'sls.logs.tag.cluster' : undefined)
  return key ? o(key) : tag.key
}

/** The tags of one log, the table's named ones first in its order, the rest as SLS gave them; `id` is what the display
 *  settings hide by. */
export function chipsOf(log: SlsLog): Array<{ id: string; kind: ValuePick['kind']; key: string; value: string; shown: string }> {
  const out: ReturnType<typeof chipsOf> = []
  if (log.source) out.push({ id: 'source', kind: 'source', key: '__source__', value: log.source, shown: log.source })
  for (const [key, raw] of Object.entries(log.tags)) {
    const value = valueText(raw)
    const shown = key === '__receive_time__' && /^\d+$/.test(value) ? stamp(Number(value)) : short(value)
    out.push({ id: key, kind: 'tag', key, value, shown })
  }
  if (log.packId) out.push({ id: '__pack_id__', kind: 'tag', key: '__pack_id__', value: log.packId, shown: short(log.packId) })
  if (log.topic) out.push({ id: 'topic', kind: 'topic', key: '__topic__', value: log.topic, shown: log.topic })
  const rank = (key: string): number => TAG_ORDER.indexOf(key) >>> 0
  return out.sort((a, b) => rank(a.key) - rank(b.key))
}
type Tag = ReturnType<typeof chipsOf>[number]
/** A tag in the table: its row (from 0), its name's column (1 or 3), and whether "+N" holds it. */
type TagLine = [Tag, number, 1 | 3, boolean]

function Value(props: { text: string; wrap: boolean; unfold: boolean; onOpen(anchor: HTMLElement): void; testId?: string }): ReactElement {
  const [open, setOpen] = useState(false)
  // Unfolded by hand just now: the rest fades in. Drawn again later (its tab shown again), it is simply there.
  const [fresh, setFresh] = useState(false)
  const lines = props.text.split('\n')
  const long = lines.length > FOLDED_LINES
  const folded = long && !open && !props.unfold
  // The first lines keep their text nodes when the rest is shown or folded away (the find box marks them in place).
  const head = long ? lines.slice(0, FOLDED_LINES).join('\n') : props.text
  const rest = long && !folded ? `\n${lines.slice(FOLDED_LINES).join('\n')}` : null
  const pick = (anchor: HTMLElement): void => { if (!window.getSelection()?.toString()) props.onOpen(anchor) }
  const colour = useContext(SlsColour)
  return (
    <>
      <span role="button" tabIndex={0} data-testid={props.testId ?? 'sls-value'} aria-haspopup="menu"
        onClick={(event) => pick(event.currentTarget)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); props.onOpen(event.currentTarget) } }}
        className={cn('cursor-pointer rounded-tiny outline-none hover:bg-[var(--pg-ly-accent-soft)] focus-visible:ring-2 focus-visible:ring-ring/40', props.wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre')}>
        {tinted(head, colour)}{rest !== null && <span className={fresh ? 'pg-message-in' : undefined} onAnimationEnd={() => setFresh(false)}>{tinted(rest, colour)}</span>}
      </span>
      {long && !props.unfold && (
        <button type="button" onClick={() => { setOpen(!open); setFresh(!open) }} data-testid="sls-unfold" className="ml-1 rounded-tiny px-1 font-sans text-[11px] text-[var(--pg-ly-info)] hover:underline">
          {open ? o('sls.logs.fold') : o('sls.logs.unfold', { n: lines.length })}
        </button>
      )}
    </>
  )
}

/** A field's value as it always was; one that holds JSON is an object first (SlsObject.tsx), read once its log is open. */
function FieldValue(props: { name: string; text: string; wrap: boolean; unfold: boolean; json: SlsDisplay['json']; onPick(text: string, anchor: HTMLElement, copyOnly?: boolean): void; marks?: readonly string[] }): ReactElement {
  const json = useMemo(() => jsonIn(props.text), [props.text])
  const raw = <Value text={props.text} wrap={props.wrap} unfold={props.unfold} onOpen={(anchor) => props.onPick(props.text, anchor)} />
  return json ? <ObjectValue json={json} name={props.name} wrap={props.wrap} start={props.json ?? 'object'} raw={raw} source={props.text} onPick={props.onPick} marks={props.marks} /> : raw
}

/** The time column's least width for each time format, so every log's names start at one place: 11月27日 over
 *  17:38:07 (a date and a clock, 12px bold), the full date over the clock, and an ISO time on one line (it has no space).
 *  shortcut: sized for the app's font and its zh/en dates; a wider date makes its own row's column wider. */
const TIME_WIDTH: Record<SlsDisplay['timeFormat'], string> = { short: '4.75em', full: '6em', iso: '14em' }

export const LogRow = memo(function LogRow(props: {
  /** `name`: the log's name on its page (slsState.logKeys), what opening or closing it is kept by. */
  log: SlsLog; n: number; name: string; display: SlsDisplay; open: boolean; unfold: boolean; fields: readonly string[] | null
  onToggle(name: string): void; onPick(pick: ValuePick): void; onContext(log: SlsLog): void; onCopy(log: SlsLog): void
  /** The field names a link marks in this log (its card), at any depth; `target`: the log a link opened, in the list. */
  marks?: readonly string[]; target?: boolean; className?: string
}): ReactElement {
  // Memoised: a language switch reaches its words only through this.
  useOpsLanguage()
  const { log, display } = props
  const hidden = new Set(display.hiddenTags)
  // One line per value: a long id (isIdTag) and a tag repeating a value already shown (the node's IP is the source, its
  // name the host) wait behind "+N", each still a value with its own menu.
  const front: Tag[] = []
  const back: Tag[] = []
  for (const tag of chipsOf(log)) {
    if (hidden.has(tag.id)) continue
    if (isIdTag(tag) || front.some((one) => one.value === tag.value)) back.push(tag)
    else front.push(tag)
  }
  const [more, setMore] = useState(false)
  // Opened by a click just now: its lines fade in (a tab shown again plays nothing).
  const [fresh, setFresh] = useState(false)
  const showMore = (open: boolean): void => { setMore(open); setFresh(open) }
  const colour = useContext(SlsColour)
  // Read once per log drawn (rows are memoised; only the page shown is drawn).
  const bad = useMemo(() => colour && isBadRow(log.fields), [colour, log.fields])
  const when = logTime(log.time, display.timeFormat)
  const cut = colour ? when.lastIndexOf(' ') : -1
  const entries = Object.entries(log.fields).filter(([key]) => props.fields === null || props.fields.includes(key))
  const pick = (kind: ValuePick['kind'], key: string, value: string, copyOnly?: boolean) => (anchor: HTMLElement): void => props.onPick({ kind, key, value, log, anchor, ...(copyOnly ? { copyOnly } : {}) })
  // A closed log keeps one line: the field that says most, under its name (a log with no field: an empty line).
  const previewKey = ['content', 'message', 'msg'].find((key) => (log.fields[key] ?? null) !== null) ?? entries[0]?.[0]
  const preview = previewKey === undefined ? '' : valueText(log.fields[previewKey] ?? '').split('\n')[0]
  // Opened or closed by hand: what takes the other's place arrives. A log first drawn does not move (its list rises), and
  // the class comes off when it has played, so a tab shown again plays nothing.
  const [drawn, setDrawn] = useState({ open: props.open, swapped: false })
  if (drawn.open !== props.open) setDrawn({ open: props.open, swapped: true })
  const swapped = drawn.swapped || drawn.open !== props.open
  const arrived = (event: AnimationEvent<HTMLDivElement>): void => { if (event.target === event.currentTarget) setDrawn((now) => (now.swapped ? { ...now, swapped: false } : now)) }
  const icon = 'grid h-5 w-5 place-items-center rounded-control text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground disabled:opacity-40 [&>svg]:h-3.5 [&>svg]:w-3.5'
  // The table's two columns: the pod's tags left, the node's right, any other tag under the shorter one. A logstore
  // with only one side's (not on Kubernetes) is split in halves, so the table keeps two. Then what "+N" holds, two a
  // line. Under 768px one name and value a line: the left column, then the right, then "+N"'s.
  let left = front.filter((tag) => TAG_ORDER.indexOf(tag.key) >>> 0 < 4)
  let right = front.filter((tag) => TAG_ORDER.slice(4).includes(tag.key))
  const others = front.filter((tag) => !TAG_ORDER.includes(tag.key))
  if (left.length === 0 || right.length === 0) {
    const all = [...left, ...right, ...others]
    left = all.slice(0, Math.ceil(all.length / 2))
    right = all.slice(left.length)
  } else for (const tag of others) (left.length <= right.length ? left : right).push(tag)
  const rows = Math.max(left.length, right.length)
  const lines: TagLine[] = [...left.map((tag, i): TagLine => [tag, i, 1, false]), ...right.map((tag, i): TagLine => [tag, i, 3, false]),
    ...(more ? back.map((tag, i): TagLine => [tag, rows + Math.floor(i / 2), i % 2 === 0 ? 1 : 3, true]) : [])]
  // The fields: under the tags' table, or beside the time's clock when there is none.
  const below = lines.length > 0 ? 'row-start-3' : 'row-start-2'
  const tagLine = ([one, row, col, extra]: TagLine): ReactElement => {
    const at = { '--tag-row': row + 1, '--tag-col': col, '--tag-val': col + 1 } as CSSProperties
    const same = back.filter((other) => other.value === one.value && other.id !== one.id).map((other) => queryKey(other.kind, other.key))
    const kind = colour ? chipKind(one.key) : null
    const open = pick(one.kind, one.key, one.value)
    return (
      <Fragment key={one.id}>
        <span data-find-skip data-testid="sls-tag-name" style={at} className={cn('whitespace-nowrap font-sans text-[11px] text-muted-foreground min-[768px]:[grid-column:var(--tag-col)] min-[768px]:[grid-row:var(--tag-row)]', extra && fresh && 'pg-message-in')}>{tagName(one)}</span>
        <span role="button" tabIndex={0} aria-haspopup="menu" data-testid="sls-tag" style={at} onAnimationEnd={() => setFresh(false)}
          data-tip={`${queryKey(one.kind, one.key)}: ${one.value}${same.length > 0 ? o('sls.logs.same_value', { names: same.join(o('sls.logs.name_sep')) }) : ''}`}
          onClick={(event) => open(event.currentTarget)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(event.currentTarget) } }}
          className={cn('min-w-0 max-w-full cursor-pointer justify-self-start truncate rounded-tiny outline-none hover:bg-[var(--pg-ly-accent-soft)] focus-visible:ring-2 focus-visible:ring-ring/40 min-[768px]:[grid-column:var(--tag-val)] min-[768px]:[grid-row:var(--tag-row)]', kind ? CHIP[kind] : 'text-foreground', extra && fresh && 'pg-message-in')}>
          {one.shown}
        </span>
      </Fragment>
    )
  }
  return (
    // Four columns: the number, the time, the field names, the values. Each column's left edge is one line down the
    // page: the time's width is set by its format (TIME_WIDTH), the names' by the page (SlsView's --sls-names: its
    // longest shown name, at most 24 characters). The buttons and "+N" lead the names' column, as the console's do,
    // the tags' table under them. Under 768px the time joins the buttons' line, over the names, and the values keep
    // the width.
    <div data-log-row data-testid="sls-log" data-level={bad ? 'bad' : undefined} data-target={props.target ? '' : undefined} style={{ '--sls-time': TIME_WIDTH[display.timeFormat] } as CSSProperties}
      className={cn('grid grid-cols-[28px_minmax(var(--sls-time),min-content)_minmax(var(--sls-names,0px),max-content)_minmax(0,1fr)] gap-x-3 border-b border-[var(--pg-ly-line-soft)] px-3 py-1.5 font-mono text-[12px] leading-[18px] data-[find-current]:shadow-[inset_3px_0_0_var(--color-primary)] data-[target]:bg-[var(--pg-ly-accent-soft)] data-[target]:shadow-[inset_3px_0_0_var(--color-primary)] max-[767px]:grid-cols-[28px_minmax(var(--sls-names,0px),max-content)_minmax(0,1fr)]', bad && 'shadow-[inset_3px_0_0_var(--pg-ly-log-bad)]', props.className)}>
      {/* Under 768px the row's buttons are 44px (page.css): the number and the time take the first line's height. */}
      <span className="col-start-1 row-start-1 font-sans text-xs leading-5 tabular-nums text-muted-foreground max-[767px]:leading-[44px]" data-testid="sls-log-n">{props.n}</span>
      {/* The date over the clock: one text (⌘F and copying see it whole) in a column as wide as its longest word, so it
          breaks only at its space (keep-all holds 11月27日 together). Beside the buttons' line and the tags' table (the first field's when there is none). */}
      <b className="col-start-2 row-span-2 row-start-1 self-start break-keep font-sans text-[12px] leading-5 tabular-nums max-[767px]:row-span-1 max-[767px]:whitespace-nowrap max-[767px]:leading-[44px]" data-testid="sls-log-time">{cut > 0 ? <><span className="font-medium text-muted-foreground">{when.slice(0, cut)}</span>{when.slice(cut, cut + 1)}<span className="text-foreground">{when.slice(cut + 1)}</span></> : when}</b>
      {/* The buttons and "+N" (next to them: never alone on a line); the tags' table on the next line. */}
      <div className="col-span-2 col-start-3 row-start-1 mb-0.5 flex min-w-0 flex-wrap items-center gap-1 max-[767px]:contents" data-testid="sls-log-head">
        <span className="flex shrink-0 items-center gap-1 max-[767px]:col-start-3 max-[767px]:row-start-1">
          <span className="flex items-center">
            <button type="button" className={icon} aria-label={o('sls.logs.copy_log')} title={o('sls.logs.copy_log')} onClick={() => props.onCopy(log)} data-testid="sls-log-copy"><Copy aria-hidden="true" /></button>
            <button type="button" className={icon} aria-label={o('sls.logs.context')} title={log.packId && log.packMeta ? o('sls.logs.context') : o('sls.logs.no_context')} disabled={!log.packId || !log.packMeta} onClick={() => props.onContext(log)} data-testid="sls-log-context"><Crosshair aria-hidden="true" /></button>
            <button type="button" className={icon} aria-expanded={props.open} aria-label={props.open ? o('sls.logs.collapse') : o('sls.logs.expand')} onClick={() => props.onToggle(props.name)} data-testid="sls-log-toggle">{props.open ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}</button>
          </span>
          {back.length > 0 && (
            <span data-tip={more ? undefined : o('sls.logs.more_tip', { n: back.length, names: back.map((one) => queryKey(one.kind, one.key)).join(o('sls.logs.name_sep')) })} className="inline-flex">
              <span role="button" tabIndex={0} aria-expanded={more} aria-label={more ? o('sls.logs.more_hide') : o('sls.logs.more_show', { n: back.length })} data-find-skip data-testid="sls-tags-more"
                onClick={() => showMore(!more)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); showMore(!more) } }}
                className="inline-flex h-[18px] cursor-pointer items-center rounded-control border border-dashed border-[var(--pg-ly-line)] px-1.5 font-sans text-[11px] leading-4 text-muted-foreground outline-none hover:bg-[var(--pg-ly-well)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40">
                {more ? o('sls.logs.fold') : `+${back.length}`}
              </span>
              <FindMore back={back} onFound={setMore} />
            </span>
          )}
        </span>
      </div>
      {/* A soft well from the names' edge to the row's end: a name and its value twice a line (once under 768px). */}
      {lines.length > 0 && (
        <div data-testid="sls-log-tags" className="col-span-2 col-start-3 row-start-2 mb-1 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2.5 rounded-control bg-[var(--pg-ly-well)] px-2.5 py-1 min-[768px]:grid-cols-[minmax(4.5em,auto)_minmax(0,1fr)_minmax(4.5em,auto)_minmax(0,1fr)] max-[767px]:col-start-2">
          {lines.map(tagLine)}
        </div>
      )}
      {props.open ? (
        // A name sits on its value's first line, however tall that line is (a value as an object starts with its view's
        // switch, 44px in a narrow window).
        <div className={cn('col-span-2 col-start-3 grid grid-cols-subgrid items-baseline max-[767px]:col-start-2 max-[767px]:row-start-3', below, swapped && 'pg-swap-in')} onAnimationEnd={arrived} data-testid="sls-log-fields">
          {entries.map(([key, value]) => (
            <Fragment key={key}>
              <FieldName name={key} />
              <div className={cn('min-w-0', props.marks?.includes(key) && MARKED)} data-mark={props.marks?.includes(key) ? '' : undefined} data-testid={props.marks?.includes(key) ? 'sls-field-marked' : undefined}>
                <FieldValue name={key} text={valueText(value)} wrap={display.wrap} unfold={props.unfold} json={display.json} onPick={(text, anchor, copyOnly) => pick('field', key, text, copyOnly)(anchor)} marks={props.marks} />
              </div>
            </Fragment>
          ))}
        </div>
      ) : (
        <div className={cn('col-span-2 col-start-3 grid grid-cols-subgrid max-[767px]:col-start-2 max-[767px]:row-start-3', below, swapped && 'pg-swap-in')} onAnimationEnd={arrived} data-testid="sls-log-preview">
          {previewKey === undefined ? <span /> : <FieldName name={previewKey} />}<div className="truncate text-muted-foreground">{tinted(preview ?? '', colour)}</div>
        </div>
      )}
    </div>
  )
})

/** Opens "+N" when ⌘F looks for text one of the tags behind it shows: the find only finds what is drawn. Apart from the
 *  row, so a row is drawn again only when this opens its tags. As the object's folds: another text to find that is
 *  there opens them again, and what the find opened stays open when it closes (收起 folds it). */
function FindMore(props: { back: Tag[]; onFound(open: boolean): void }): null {
  const terms = useContext(FindTerms)
  // The rule the object's folds open by (slsJson.foldsFor): any case, a term of 3 characters or more (2 wide ones).
  const found = terms !== null && foldsFor(props.back.map((one) => one.shown), terms).size > 0
  const { onFound } = props
  useEffect(() => { if (found) onFound(true) }, [found, onFound, terms])
  return null
}

/** A field's name in the names' column, against the column's right edge so it ends one gap before its value, with a
 *  faint ':' after it (outside the name's own box, so a cut name keeps it: "kubernetes.labels.app_k…:"); one SLS gives
 *  with no name says so in words (its value works as any other). */
/** How many `ch` a name takes in the names' column: a wide (CJK) character counts two, no name is its label. */
export function nameColumns(name: string): number {
  let n = 0
  for (const ch of name === '' ? o('sls.logs.unnamed') : name) n += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1
  return n
}
const NAME = "flex min-w-0 justify-self-end text-muted-foreground after:opacity-50 after:content-[':']"
function FieldName(props: { name: string }): ReactElement {
  // Its value menu is every field's (加入查询 gives `"": value`): querying by the value alone waits for a test on a real SLS.
  if (props.name === '') return <span data-find-skip title={o('sls.logs.unnamed_help')} className={NAME}><span className="max-w-[24ch] truncate">{o('sls.logs.unnamed')}</span></span>
  // Past 24 characters a name is cut: the whole of it on hover.
  return <span title={props.name.length > 24 ? props.name : undefined} className={NAME}><span className="max-w-[24ch] truncate">{props.name}</span></span>
}

/** What the value menu can do; Grafana only where it is set up. */
export interface ValueActions {
  onAdd(key: string, value: string, exclude: boolean): void
  onNewTab(key: string, value: string): void
  onCopy(text: string): void
  /** Opens Grafana for this pod / namespace of this log; null: no Grafana, or no dashboard chosen for it. */
  grafana: ((pick: ValuePick, kind: 'pod' | 'namespace') => void) | null
}

export function ValueMenu(props: { pick: ValuePick; actions: ValueActions; onClose(): void; /** Closed, fading out: not clicked, focused or typed into. */ leaving?: boolean
  /** The logs under it: read again, the menu follows its value where that moved. */ page?: unknown }): ReactElement {
  const { pick, actions } = props
  const box = useRef<HTMLDivElement>(null)
  const [at, setAt] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 })
  const key = queryKey(pick.kind, pick.key)
  const kind = valueKind(key)
  const place = useCallback((): void => {
    // A value whose log left the page: its menu (fading out) stays where it was.
    if (!pick.anchor.isConnected) return
    const anchor = pick.anchor.getBoundingClientRect()
    const width = box.current?.offsetWidth ?? 300
    const height = box.current?.offsetHeight ?? 320
    const left = Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8))
    const below = anchor.bottom + 4
    const top = below + height > window.innerHeight - 8 ? Math.max(8, anchor.top - height - 4) : below
    setAt((now) => (now.left === left && now.top === top ? now : { left, top }))
  }, [pick])
  useLayoutEffect(() => place(), [place])
  // After the page has put the log being read back in place (a list too short to scroll cannot): where its value is now.
  useEffect(() => place(), [place, props.page])
  const onClose = useRef(props.onClose)
  onClose.current = props.onClose
  useEffect(() => {
    box.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
    const away = (event: MouseEvent): void => { if (!box.current?.contains(event.target as Node)) onClose.current() }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [pick])
  const close = (): void => { props.onClose(); pick.anchor.focus?.() }
  const keys = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Tab') return
    const items = [...(box.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]
    const index = items.indexOf(document.activeElement as HTMLElement)
    const down = event.key === 'ArrowDown' || (event.key === 'Tab' && !event.shiftKey)
    event.preventDefault()
    items[(index + (down ? 1 : -1) + items.length) % items.length]?.focus()
  }
  const run = (action: () => void) => (): void => { action(); props.onClose() }
  const item = (label: ReactNode, action: () => void, testId: string, aside?: string, icon?: ReactNode): ReactElement => (
    <button type="button" role="menuitem" tabIndex={-1} className={cn(CHOICE, '[&>svg]:h-3.5 [&>svg]:w-3.5 [&>svg]:shrink-0')} onClick={run(action)} data-testid={testId}>
      {icon}<span className="min-w-0 flex-1 truncate">{label}</span>{aside && <span className="max-w-[45%] truncate font-mono text-[11px] text-muted-foreground">{aside}</span>}
    </button>
  )
  const opens = kind !== null && actions.grafana && !pick.copyOnly
  return (
    <div ref={box} role="menu" aria-label={o('sls.menu.title', { value: pick.value.slice(0, 60) })} onKeyDown={keys} data-testid="sls-value-menu" inert={props.leaving} aria-hidden={props.leaving || undefined}
      style={{ left: at.left, top: at.top }} className={cn('pg-ly-sheet pg-ly-open fixed z-50 flex w-[320px] max-w-[92vw] origin-top-left flex-col p-1.5', props.leaving && 'pg-leave')}>
      <div className="flex items-start gap-2 px-2.5 py-1.5">
        <span className="min-w-0 flex-1 break-all font-mono text-[12.5px] font-semibold" data-testid="sls-value-menu-value">{pick.value.length > 200 ? `${pick.value.slice(0, 200)}…` : pick.value}</span>
        <button type="button" role="menuitem" tabIndex={-1} className="shrink-0 text-[13px] font-medium text-[var(--pg-ly-info)] hover:underline" onClick={run(() => actions.onCopy(pick.value))} data-testid="sls-menu-copy">{o('sls.menu.copy')}</button>
      </div>
      {!pick.copyOnly && (
        <>
          <div className="px-2.5 pb-0.5 pt-1 text-[11.5px] text-muted-foreground">{o('sls.menu.query')}</div>
          {item(o('sls.menu.add'), () => actions.onAdd(key, pick.value, false), 'sls-menu-add', term(key, pick.value))}
          {/* i18n-ignore: query syntax */}
          {item(o('sls.menu.exclude'), () => actions.onAdd(key, pick.value, true), 'sls-menu-exclude', `not ${term(key, pick.value)}`)}
          {item(o('sls.menu.new_tab'), () => actions.onNewTab(key, pick.value), 'sls-menu-new-tab')}
        </>
      )}
      {opens && (
        <>
          <div className="mx-2 my-1 h-px bg-[var(--pg-ly-line-soft)]" />
          <div className="px-2.5 pb-0.5 pt-1 text-[11.5px] text-muted-foreground">{o('sls.menu.open_in')}</div>
          {actions.grafana && item(o(kind === 'pod' ? 'sls.menu.grafana_pod' : 'sls.menu.grafana_ns'), () => actions.grafana!(pick, kind), 'sls-menu-grafana', undefined, <ChartLine aria-hidden="true" />)}
        </>
      )}
    </div>
  )
}
