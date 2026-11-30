// The raw logs, as the SLS console draws them: each log's number, time, copy / 前后文 / open-close, a row of tag
// chips (the tag's name on hover), then `key:` and its value; ERROR / WARN tinted, a long stack folded. Any value
// (tag or field) opens a menu: copy, add to or exclude from the query, a new tab for it, and Grafana where
// that value is a pod or a namespace. Rows are memoised: a page of 100 logs with long stacks is drawn once, and the
// find box marks text without drawing it again.
import { Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type AnimationEvent, type CSSProperties, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Copy, Crosshair, Fingerprint, Folder, Globe, Server, Clock3, Tag as TagIcon, ChartLine } from 'lucide-react'

import { formatDate } from '../../lib/i18n'
import { cn } from '../../features/workbench/cn'
import type { SlsLog } from '../opsApi'
import type { SlsDisplay } from '../opsLocal'
import { o, useOpsLanguage } from '../ops.strings'
import { stamp } from './SlsTimePicker'
import { FindTerms, MARKED, ObjectValue } from './SlsObject'
import { foldsFor, jsonIn } from './slsJson'
import { CHOICE, tinted } from './slsParts'
import { CHIP, SlsColour, chipKind, isBadRow } from './slsColour'
import { FOLDED_LINES, queryKey, term, valueKind, valueText } from './slsState'

export interface ValuePick { kind: 'field' | 'tag' | 'source' | 'topic'; key: string; value: string; log: SlsLog; anchor: HTMLElement }

/** A log's time as the display settings say, in MYT as every time the page shows (ISO with its +08:00). */
export function logTime(seconds: number | null, format: SlsDisplay['timeFormat']): string {
  if (seconds === null) return ''
  if (format === 'full') return stamp(seconds)
  if (format === 'iso') return `${stamp(seconds).replace(' ', 'T')}+08:00`
  return formatDate(new Date(seconds * 1000), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Asia/Kuala_Lumpur' })
}

/** A chip's value: whole up to 48 characters (an IP, a host, a pod, a uid). Longer (an image's address), the middle
 *  gives way to "…" and the end stays: from the last "/" (an image's name and version) when that is 9 to 30 characters,
 *  else the last 12. */
function short(text: string): string {
  if (text.length <= 48) return text
  const at = text.lastIndexOf('/')
  const keep = at >= 0 && text.length - at >= 9 && text.length - at <= 30 ? text.length - at : 12
  return `${text.slice(0, 47 - keep)}…${text.slice(-keep)}`
}

/** The chips of one log, in the console's order; `id` is what the display settings hide by. */
export function chipsOf(log: SlsLog): Array<{ id: string; kind: ValuePick['kind']; key: string; value: string; shown: string; icon: ReactNode }> {
  const out: ReturnType<typeof chipsOf> = []
  const icon = (key: string): ReactNode => key === '__hostname__' ? <Server /> : key === '__receive_time__' ? <Clock3 /> : key === '__path__' ? <Folder /> : key === '__pack_id__' ? <Fingerprint /> : null
  if (log.source) out.push({ id: 'source', kind: 'source', key: '__source__', value: log.source, shown: log.source, icon: <Globe /> })
  const tags = Object.entries(log.tags).map(([key, value]) => [key, valueText(value)] as const)
  const order = (key: string): number => ['__hostname__', '__pack_id__', '__receive_time__', '__path__'].indexOf(key) >>> 0
  for (const [key, value] of tags.sort((a, b) => order(a[0]) - order(b[0]))) {
    const shown = key === '__receive_time__' && /^\d+$/.test(value) ? stamp(Number(value)) : short(value)
    out.push({ id: key, kind: 'tag', key, value, shown, icon: icon(key) })
  }
  if (log.packId) out.push({ id: '__pack_id__', kind: 'tag', key: '__pack_id__', value: log.packId, shown: short(log.packId), icon: <Fingerprint /> })
  if (log.topic) out.push({ id: 'topic', kind: 'topic', key: '__topic__', value: log.topic, shown: log.topic, icon: <TagIcon /> })
  return out
}
type Chip = ReturnType<typeof chipsOf>[number]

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
function FieldValue(props: { name: string; text: string; wrap: boolean; unfold: boolean; json: SlsDisplay['json']; onPick(text: string, anchor: HTMLElement): void; marks?: readonly string[] }): ReactElement {
  const json = useMemo(() => jsonIn(props.text), [props.text])
  const raw = <Value text={props.text} wrap={props.wrap} unfold={props.unfold} onOpen={(anchor) => props.onPick(props.text, anchor)} />
  return json ? <ObjectValue json={json} name={props.name} wrap={props.wrap} start={props.json ?? 'object'} raw={raw} onPick={props.onPick} marks={props.marks} /> : raw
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
  // One chip per value: a tag repeating a value already shown (the node's IP is the source, its name the host) and the
  // receive time (it reads as a second time) wait behind "+N", each still a chip with its own menu.
  const front: Chip[] = []
  const back: Chip[] = []
  for (const chip of chipsOf(log)) {
    if (hidden.has(chip.id)) continue
    if (chip.key === '__receive_time__' || front.some((one) => one.value === chip.value)) back.push(chip)
    else front.push(chip)
  }
  const [more, setMore] = useState(false)
  const colour = useContext(SlsColour)
  // Read once per log drawn (rows are memoised; only the page shown is drawn).
  const bad = useMemo(() => colour && isBadRow(log.fields), [colour, log.fields])
  const when = logTime(log.time, display.timeFormat)
  const cut = colour ? when.lastIndexOf(' ') : -1
  const entries = Object.entries(log.fields).filter(([key]) => props.fields === null || props.fields.includes(key))
  const pick = (kind: ValuePick['kind'], key: string, value: string) => (anchor: HTMLElement): void => props.onPick({ kind, key, value, log, anchor })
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
  const chip = (one: Chip): ReactElement => {
    const same = back.filter((other) => other.value === one.value && other.id !== one.id).map((other) => queryKey(other.kind, other.key))
    return (
      <span key={one.id} data-tip={`${queryKey(one.kind, one.key)}: ${one.value}${same.length > 0 ? o('sls.logs.same_value', { names: same.join(o('sls.logs.name_sep')) }) : ''}`} className="inline-flex min-w-0 max-w-full items-center">
        <ChipValue kind={colour ? chipKind(one.key) : null} shown={one.shown} icon={one.icon} onOpen={pick(one.kind, one.key, one.value)} />
      </span>
    )
  }
  return (
    // Four columns: the number, the time, the field names, the values. Each column's left edge is one line down the
    // page: the time's width is set by its format (TIME_WIDTH), the names' by the page (SlsView's --sls-names: its
    // longest shown name, at most 24 characters). The buttons, "+N" and the chips lead the names' column, as the
    // console's do. Under 768px the time joins the buttons' line, over the names, and the values keep the width.
    <div data-log-row data-testid="sls-log" data-level={bad ? 'bad' : undefined} data-target={props.target ? '' : undefined} style={{ '--sls-time': TIME_WIDTH[display.timeFormat] } as CSSProperties}
      className={cn('grid grid-cols-[28px_minmax(var(--sls-time),min-content)_minmax(var(--sls-names,0px),max-content)_minmax(0,1fr)] gap-x-3 border-b border-[var(--pg-ly-line-soft)] px-3 py-1.5 font-mono text-[12px] leading-[18px] data-[find-current]:shadow-[inset_3px_0_0_var(--color-primary)] data-[target]:bg-[var(--pg-ly-accent-soft)] data-[target]:shadow-[inset_3px_0_0_var(--color-primary)] max-[767px]:grid-cols-[28px_minmax(var(--sls-names,0px),max-content)_minmax(0,1fr)]', bad && 'shadow-[inset_3px_0_0_var(--pg-ly-log-bad)]', props.className)}>
      {/* Under 768px the row's buttons are 44px (page.css): the number and the time take the first line's height. */}
      <span className="col-start-1 row-start-1 font-sans text-xs leading-5 tabular-nums text-muted-foreground max-[767px]:leading-[44px]" data-testid="sls-log-n">{props.n}</span>
      {/* The date over the clock: one text (⌘F and copying see it whole) in a column as wide as its longest word, so it
          breaks only at its space (keep-all holds 11月27日 together). Beside the buttons' line and the first field's. */}
      <b className="col-start-2 row-span-2 row-start-1 self-start break-keep font-sans text-[12px] leading-5 tabular-nums max-[767px]:row-span-1 max-[767px]:whitespace-nowrap max-[767px]:leading-[44px]" data-testid="sls-log-time">{cut > 0 ? <><span className="font-medium text-muted-foreground">{when.slice(0, cut)}</span>{when.slice(cut, cut + 1)}<span className="text-foreground">{when.slice(cut + 1)}</span></> : when}</b>
      {/* The buttons and "+N" (next to them: never alone on a line), then the chips: on the same lines in a wide window;
          in a narrow one (under 768px) the chips take the whole width under them, from the names' edge. */}
      <div className="col-span-2 col-start-3 row-start-1 mb-0.5 flex min-w-0 flex-wrap items-center gap-1 max-[767px]:contents" data-testid="sls-log-head">
        <span className="flex shrink-0 items-center gap-1 max-[767px]:col-start-3 max-[767px]:row-start-1">
          <span className="flex items-center">
            <button type="button" className={icon} aria-label={o('sls.logs.copy_log')} title={o('sls.logs.copy_log')} onClick={() => props.onCopy(log)} data-testid="sls-log-copy"><Copy aria-hidden="true" /></button>
            <button type="button" className={icon} aria-label={o('sls.logs.context')} title={log.packId && log.packMeta ? o('sls.logs.context') : o('sls.logs.no_context')} disabled={!log.packId || !log.packMeta} onClick={() => props.onContext(log)} data-testid="sls-log-context"><Crosshair aria-hidden="true" /></button>
            <button type="button" className={icon} aria-expanded={props.open} aria-label={props.open ? o('sls.logs.collapse') : o('sls.logs.expand')} onClick={() => props.onToggle(props.name)} data-testid="sls-log-toggle">{props.open ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}</button>
          </span>
          {back.length > 0 && (
            <span data-tip={more ? undefined : o('sls.logs.more_tip', { n: back.length, names: back.map((one) => queryKey(one.kind, one.key)).join(o('sls.logs.name_sep')) })} className="inline-flex">
              <span role="button" tabIndex={0} aria-expanded={more} aria-label={more ? o('sls.logs.more_hide') : o('sls.logs.more_show', { n: back.length })} data-find-skip data-testid="sls-chip-more"
                onClick={() => setMore(!more)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setMore(!more) } }}
                className="inline-flex h-[18px] cursor-pointer items-center rounded-control border border-dashed border-[var(--pg-ly-line)] px-1.5 font-sans text-[11px] leading-4 text-muted-foreground outline-none hover:bg-[var(--pg-ly-well)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40">
                {more ? o('sls.logs.fold') : `+${back.length}`}
              </span>
              <FindMore back={back} onFound={setMore} />
            </span>
          )}
        </span>
        {/* What "+N" holds comes in its place: right after it, or first under it in a narrow window. */}
        <div className="contents max-[767px]:col-span-2 max-[767px]:col-start-2 max-[767px]:row-start-2 max-[767px]:mb-0.5 max-[767px]:flex max-[767px]:min-w-0 max-[767px]:flex-wrap max-[767px]:gap-1 max-[767px]:empty:hidden" data-testid="sls-log-chips">
          {more && back.map(chip)}
          {front.map(chip)}
        </div>
      </div>
      {props.open ? (
        // A name sits on its value's first line, however tall that line is (a value as an object starts with its view's
        // switch, 44px in a narrow window).
        <div className={cn('col-span-2 col-start-3 row-start-2 grid grid-cols-subgrid items-baseline max-[767px]:col-start-2 max-[767px]:row-start-3', swapped && 'pg-swap-in')} onAnimationEnd={arrived} data-testid="sls-log-fields">
          {entries.map(([key, value]) => (
            <Fragment key={key}>
              <FieldName name={key} />
              <div className={cn('min-w-0', props.marks?.includes(key) && MARKED)} data-mark={props.marks?.includes(key) ? '' : undefined} data-testid={props.marks?.includes(key) ? 'sls-field-marked' : undefined}>
                <FieldValue name={key} text={valueText(value)} wrap={display.wrap} unfold={props.unfold} json={display.json} onPick={(text, anchor) => pick('field', key, text)(anchor)} marks={props.marks} />
              </div>
            </Fragment>
          ))}
        </div>
      ) : (
        <div className={cn('col-span-2 col-start-3 row-start-2 grid grid-cols-subgrid max-[767px]:col-start-2 max-[767px]:row-start-3', swapped && 'pg-swap-in')} onAnimationEnd={arrived} data-testid="sls-log-preview">
          {previewKey === undefined ? <span /> : <FieldName name={previewKey} />}<div className="truncate text-muted-foreground">{tinted(preview ?? '', colour)}</div>
        </div>
      )}
    </div>
  )
})

/** Opens "+N" when ⌘F looks for text one of the chips behind it shows: the find only finds what is drawn. Apart from the
 *  row, so a row is drawn again only when this opens its chips. As the object's folds: another text to find that is
 *  there opens them again, and what the find opened stays open when it closes (收起 folds it). */
function FindMore(props: { back: Chip[]; onFound(open: boolean): void }): null {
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

function ChipValue(props: { kind: keyof typeof CHIP | null; shown: string; icon: ReactNode; onOpen(anchor: HTMLElement): void }): ReactElement {
  // The value as short() gave it; a line too short for even that (a narrow window) cuts its end, the whole on hover.
  return (
    <span role="button" tabIndex={0} aria-haspopup="menu" data-testid="sls-chip"
      onClick={(event) => props.onOpen(event.currentTarget)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); props.onOpen(event.currentTarget) } }}
      className={cn('inline-flex h-[18px] min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-control border px-1 font-mono text-[11px] leading-4 outline-none hover:bg-[var(--pg-ly-well)] focus-visible:ring-2 focus-visible:ring-ring/40 [&>svg]:h-[11px] [&>svg]:w-[11px] [&>svg]:shrink-0', props.kind ? CHIP[props.kind] : 'border-[var(--pg-ly-line)] text-muted-foreground')}>
      {props.icon}<span className="truncate">{props.shown}</span>
    </span>
  )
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
  const opens = kind !== null && actions.grafana
  return (
    <div ref={box} role="menu" aria-label={o('sls.menu.title', { value: pick.value.slice(0, 60) })} onKeyDown={keys} data-testid="sls-value-menu" inert={props.leaving} aria-hidden={props.leaving || undefined}
      style={{ left: at.left, top: at.top }} className={cn('pg-ly-sheet pg-ly-open fixed z-50 flex w-[320px] max-w-[92vw] origin-top-left flex-col p-1.5', props.leaving && 'pg-leave')}>
      <div className="flex items-start gap-2 px-2.5 py-1.5">
        <span className="min-w-0 flex-1 break-all font-mono text-[12.5px] font-semibold" data-testid="sls-value-menu-value">{pick.value.length > 200 ? `${pick.value.slice(0, 200)}…` : pick.value}</span>
        <button type="button" role="menuitem" tabIndex={-1} className="shrink-0 text-[13px] font-medium text-[var(--pg-ly-info)] hover:underline" onClick={run(() => actions.onCopy(pick.value))} data-testid="sls-menu-copy">{o('sls.menu.copy')}</button>
      </div>
      <div className="px-2.5 pb-0.5 pt-1 text-[11.5px] text-muted-foreground">{o('sls.menu.query')}</div>
      {item(o('sls.menu.add'), () => actions.onAdd(key, pick.value, false), 'sls-menu-add', term(key, pick.value))}
      {/* i18n-ignore: query syntax */}
      {item(o('sls.menu.exclude'), () => actions.onAdd(key, pick.value, true), 'sls-menu-exclude', `not ${term(key, pick.value)}`)}
      {item(o('sls.menu.new_tab'), () => actions.onNewTab(key, pick.value), 'sls-menu-new-tab')}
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
