// A log value that holds JSON, drawn as an object (对象) or as the text it always was (原文). The object has no
// backslashes: a JSON string inside it is unpacked and marked so, and the text before the JSON is a small label. Its
// outer two levels are open; deeper parts are folded to a one-line preview and a long string to its first line, each
// opened and folded with a click (全部展开 / 恢复折叠 for all of them). Every value opens the value menu.
// ⌘F (FindTerms) opens the folds that hold what it finds, following its text; when the find closes, what it opened
// stays open to be read on, and 恢复折叠 folds it again. The view's own words are not found (data-find-skip). A find key
// on a match in a folded part's preview opens that part (data-find-fold).
// An object is drawn again only when what is open in it changes: a find text that opens nothing new draws nothing.
// A right-click on a line opens the JSON viewer's copy menu (key / value / "key": value / path), as Vault's secret.
import { createContext, useContext, useMemo, useState, type MouseEvent, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown } from 'lucide-react'

import { LineMenu, type MenuAt } from '../../components/json/JsonParts'
import { pathOf, type Step } from '../../components/json/jsonLines'
import { Segmented, notify } from '../../components/page'
import { copyTextToClipboard } from '../../lib/clipboard'
import { cn } from '../../features/workbench/cn'
import { tn } from '../../lib/i18n'
import { o, useOpsLanguage, type OpsKey } from '../ops.strings'
import { ExactNumber } from '../../lib/exactJson'
import { Batch, ROOT, Unpacked, allFolds, bare, childOf, entriesOf, firstFolds, foldsFor, isBox, isJsonNumber, linesAt, linesOf, markPaths, plainOf, prefixOf, previewOf, scalarText, type JsonIn, type Piece } from './slsJson'
import { Shown, type ShownType } from './slsLoose'
import { errorText } from '../opsApi'
import { tinted } from './slsParts'
import { SlsColour } from './slsColour'
import { appLogOf, type AppLog, type LevelTone } from './slsAppLog'
import type { AppLogLayout } from '../opsLocal'

/** The word for what a placeholder stands for, in its hover text. */
const SHOWN_WORD: Record<ShownType, OpsKey> = {
  object: 'sls.object.shown_type.object', array: 'sls.object.shown_type.array', function: 'sls.object.shown_type.function',
  class: 'sls.object.shown_type.class', circular: 'sls.object.shown_type.circular', getter: 'sls.object.shown_type.getter',
  more: 'sls.object.shown_type.more', symbol: 'sls.object.shown_type.symbol', buffer: 'sls.object.shown_type.buffer',
  date: 'sls.object.shown_type.date', error: 'sls.object.shown_type.error',
}

/** How several application logs in one SLS log are shown (显示设置 › 一条装多条), and the switch beside them. */
export const AppLogView = createContext<{ layout: AppLogLayout; onLayout(layout: AppLogLayout): void }>({ layout: 'table', onLayout: () => {} })
/** Each way to show them and its word. */
export const APP_LOG_WORDS: ReadonlyArray<{ value: AppLogLayout; word: 'sls.app_logs.table' | 'sls.app_logs.timeline' | 'sls.app_logs.cards' }> = [
  { value: 'table', word: 'sls.app_logs.table' }, { value: 'timeline', word: 'sls.app_logs.timeline' }, { value: 'cards', word: 'sls.app_logs.cards' },
]
/** A batch longer than this shows its first REST_SHOWN, the rest on request. */
const REST_FROM = 200
const REST_SHOWN = 50
const LEVEL_INK: Record<LevelTone, string> = {
  quiet: 'bg-[var(--pg-ly-well)] text-muted-foreground', plain: 'bg-[var(--pg-ly-well)] text-muted-foreground',
  info: 'bg-[var(--pg-ly-info-soft)] text-[var(--pg-ly-log-info)]', warn: 'bg-[var(--pg-ly-warn-soft)] text-[var(--pg-ly-log-warn)]', bad: 'bg-[var(--pg-ly-bad-soft)] text-[var(--pg-ly-log-bad)]',
}
const LEVEL_DOT: Record<LevelTone, string> = { quiet: 'bg-muted-foreground/50', plain: 'bg-muted-foreground/50', info: 'bg-[var(--pg-ly-log-info)]', warn: 'bg-[var(--pg-ly-log-bar-warn)]', bad: 'bg-[var(--pg-ly-log-bad)]' }

/** What the ⌘F box looks for while it is open ([] with nothing typed), once typing pauses; null while it is closed. */
export const FindTerms = createContext<readonly string[] | null>(null)

type Paths = ReadonlySet<string>
const NONE: Paths = new Set()
const plus = (set: Paths, paths: Iterable<string>): Paths => new Set([...set, ...paths])
const minus = (set: Paths, path: string): Paths => { const next = new Set(set); next.delete(path); return next }
const same = (a: Paths, b: Paths): boolean => a.size === b.size && [...a].every((path) => b.has(path))

/** Open at first or by hand (`open`); opened by the find for `terms` (`found`), less those folded by hand since (`shut`).
 *  `shown`: what is open, all told; the same set while that does not change, so the object is not drawn again. */
interface Folds { open: Paths; found: Paths; shut: Paths; terms: readonly string[] | null; shown: Paths }

function settle(before: Folds | null, next: Omit<Folds, 'shown'>): Folds {
  const shown = new Set(next.open)
  for (const path of next.found) if (!next.shut.has(path)) shown.add(path)
  return { ...next, shown: before !== null && same(shown, before.shown) ? before.shown : shown }
}

/** 黑白: the object's colours as they were (numbers in the log number token: series-4 was 2.9:1 on a white card). */
const PLAIN_INK: Record<Piece['kind'], string> = { key: 'text-[var(--pg-ly-info)]', text: 'text-[var(--pg-ly-ok-ink)]', number: 'text-[var(--pg-ly-log-num)]', literal: 'text-[var(--pg-ly-violet)]', mark: 'text-muted-foreground', shown: 'italic [font-synthesis:style] text-muted-foreground' }
/** 彩色 (sls-colour B): keys dimmed, strings not green (green is a 2xx), numbers and literals the number token. */
const COLOUR_INK: Record<Piece['kind'], string> = { key: 'text-muted-foreground', text: 'text-[var(--pg-ly-log-str)]', number: 'text-[var(--pg-ly-log-num)]', literal: 'text-[var(--pg-ly-log-num)]', mark: 'text-muted-foreground', shown: 'italic [font-synthesis:style] text-muted-foreground' }
const BADGE = 'ml-1.5 shrink-0 whitespace-nowrap rounded-tiny bg-[var(--pg-ly-info-soft)] px-1 font-sans text-[10.5px] leading-4 text-[var(--pg-ly-info)]'
/** A value SLS cannot be asked for (a placeholder Node wrote, NaN, a bigint, undefined): its menu only copies. */
const copyOnly = (value: unknown): boolean => value instanceof Shown || value === undefined || (value instanceof ExactNumber && !isJsonNumber(value))
const copySource = (text: string): void => { copyTextToClipboard(text).then(() => notify('success', o('sls.copied')), (error: unknown) => notify('error', errorText(error))) }
/** A key a link marked (its log's row, SlsView): ringed on the row's soft accent, with the 这条 bar. */
export const MARKED = '-ml-1 w-fit rounded-tiny bg-[var(--pg-ly-sheet)] pl-1 pr-1.5 ring-1 ring-inset ring-primary/50 shadow-[inset_3px_0_0_var(--color-primary)]'
const LINK = 'rounded-tiny px-1 font-sans text-[11px] leading-4 text-[var(--pg-ly-info)] outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40'

export function ObjectValue(props: { json: Omit<JsonIn, 'kind'> & { kind?: JsonIn['kind'] }; /** The field's name. */ name: string; wrap: boolean
  /** How it is first shown (显示设置 › JSON 默认显示); a change there turns it too. */ start?: 'object' | 'raw'
  /** The value as the text it is (原文), as it was always drawn; `source`: that text, to copy (复制原文). */ raw: ReactNode; source?: string
  /** `copyOnly`: a value SLS cannot be asked for, whose menu only copies. */ onPick(text: string, anchor: HTMLElement, copyOnly?: boolean): void
  /** Key names a link marks (its log's row, SlsView): their folds start open and the keys are ringed. */ marks?: readonly string[] }): ReactElement {
  const { json, name, wrap, onPick } = props
  const root = json.value
  const start = props.start ?? 'object'
  const [mode, setMode] = useState<'object' | 'raw'>(start)
  const [started, setStarted] = useState(start)
  if (started !== start) { setStarted(start); setMode(start) }
  const terms = useContext(FindTerms)
  const marked = useMemo(() => markPaths(root, props.marks ?? []), [root, props.marks])
  const markedAt = useMemo(() => new Set(marked.found.map((one) => one.path)), [marked])
  const [folds, setFolds] = useState<Folds>(() => settle(null, { open: plus(firstFolds(root), marked.open), found: foldsFor(root, terms ?? []), shut: NONE, terms }))
  let now = folds
  if (folds.terms !== terms) {
    // Another text to find: what holds it opens instead. The find closed: what it had opened stays open, being read.
    const kept = terms === null ? [...folds.found].filter((path) => !folds.shut.has(path)) : []
    now = settle(folds, { open: kept.length > 0 ? plus(folds.open, kept) : folds.open, found: foldsFor(root, terms ?? []), shut: NONE, terms })
    setFolds(now)
  }
  // Opened by hand just now: what it holds rises in (opened by the find, it is simply there).
  const [fresh, setFresh] = useState<string | null>(null)
  const [menu, setMenu] = useState<MenuAt | null>(null)
  const { shown } = now
  // Its words are kept with the drawing: a language switch draws it again.
  const language = useOpsLanguage()
  const colour = useContext(SlsColour)
  const view = useContext(AppLogView)

  const tree = useMemo((): ReactElement | null => {
    if (mode === 'raw') return null
    const INK = colour ? COLOUR_INK : PLAIN_INK
    const opened = (path: string): boolean => shown.has(path)
    const toggle = (path: string): void => {
      const was = opened(path)
      setFolds((f) => settle(f, { ...f, open: was ? minus(f.open, path) : plus(f.open, [path]), shut: was && f.found.has(path) ? plus(f.shut, [path]) : f.shut }))
      setFresh(was ? null : path)
    }

    const leaf = (text: string, drawn: ReactNode, className: string, only = false, title?: string): ReactElement => (
      <span role="button" tabIndex={0} aria-haspopup="menu" data-testid="sls-object-value" title={title}
        onClick={(event) => { if (!window.getSelection()?.toString()) onPick(text, event.currentTarget, only) }}
        onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onPick(text, event.currentTarget, only) } }}
        className={cn('cursor-pointer rounded-tiny outline-none hover:bg-[var(--pg-ly-accent-soft)] focus-visible:ring-2 focus-visible:ring-ring/40', wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre', className)}>
        {drawn}
      </span>
    )
    // A line is its twisty (or room for one) and its key, then its value, which wraps under itself, not under the key;
    // what an open part holds goes under its line. Each part gives [what follows its key, what goes under its line].
    const scalar = (value: unknown, path: string): [ReactNode, ReactNode] => {
      // What Node wrote in place of a value (`[Object]`, `Symbol(x)`, a date): muted, its kind on hover.
      if (value instanceof Shown) return [leaf(value.text, value.text, INK.shown, true, o('sls.object.shown_title', { type: o(SHOWN_WORD[value.type]) })), null]
      if (typeof value !== 'string') return [leaf(scalarText(value), scalarText(value), INK[typeof value === 'number' || value instanceof ExactNumber ? 'number' : 'literal'], copyOnly(value)), null]
      const lines = linesOf(value)
      if (lines.length === 1) return [leaf(value, <>"{tinted(lines[0]!, colour)}"</>, INK.text), null]
      // A long string: its first line, the rest on request.
      const all = opened(linesAt(path))
      return [null, (
        <>
          {/* The first line keeps its text nodes when the rest opens or folds (the find box marks it in place). */}
          {leaf(value, <>{tinted(lines[0]!, colour)}{all && tinted(`\n${lines.slice(1).join('\n')}`, colour)}</>, cn(INK.text, 'my-px ml-4 block overflow-x-auto rounded-control bg-[var(--pg-ly-accent-soft)] px-1.5'))}
          <button type="button" data-find-skip onClick={() => toggle(linesAt(path))} data-testid="sls-object-lines" className={cn(LINK, 'ml-3')}>
            {all ? o('sls.logs.fold') : tn('ops.sls.object.more_lines', lines.length - 1)}
          </button>
        </>
      )]
    }
    const twisty = (path: string, label: string): ReactElement => {
      const open = opened(path)
      // A span, as the values beside it: a narrow window's 44px buttons would make every folded line that tall.
      return (
        <span role="button" tabIndex={0} aria-expanded={open} aria-label={o(open ? 'sls.object.fold' : 'sls.object.open', { name: label })} data-testid="sls-object-twisty"
          onClick={() => toggle(path)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(path) } }}
          className="mt-px grid h-4 w-4 shrink-0 cursor-pointer place-items-center self-start rounded-tiny text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40">
          <ChevronDown aria-hidden="true" className={cn('h-3 w-3 transition-transform duration-150 motion-reduce:transition-none', !open && '-rotate-90')} />
        </span>
      )
    }
    const count = (n: number): ReactElement => <span data-find-skip className="ml-1 shrink-0 whitespace-nowrap font-sans text-[11px] text-muted-foreground">{tn('ops.sls.object.items', n)}</span>
    const line = (lead: ReactNode, [first, under]: [ReactNode, ReactNode]): ReactNode => <><div className="flex items-baseline">{lead}{first}</div>{under}</>
    // The copy menu for the part at `at` (its key, if it has one); a line inside another opens only its own.
    const copyMenu = (event: MouseEvent, value: unknown, at: Step[], key?: string, source?: string): void => {
      event.preventDefault()
      event.stopPropagation()
      // An unpacked string (or the field read as Node's text, or after a label) copies as the text it was, too.
      const original = value instanceof Unpacked ? value.source : source
      const extra = original ? [{ label: o('sls.object.copy_source'), onClick: () => copySource(original), testId: 'sls-object-copy-source' }] : []
      setMenu({ ln: { depth: 0, key, node: plainOf(value), comma: false, path: pathOf(at), at }, x: event.clientX, y: event.clientY, extra })
    }
    // Before a box, what util.inspect wrote ahead of it (`Map(2)`, `Service`, `<ref *1>`), muted.
    const prefixed = (value: unknown): ReactNode => { const prefix = prefixOf(value); return prefix && <span data-find-skip data-testid="sls-object-prefix" className="mr-1 shrink-0 whitespace-nowrap text-muted-foreground">{prefix}</span> }
    const box = (value: unknown, path: string, title: string, steps: Step[]): [ReactNode, ReactNode] => {
      if (value instanceof Batch) return batch(value, path, title, steps)
      // The text a JSON string had before its JSON (`[MKT] {…}`, a first line before `key: value` lines).
      const labelled = value instanceof Unpacked && value.label && <span data-testid="sls-object-inner-label" className="mr-1.5 min-w-0 shrink-0 text-muted-foreground">{value.label}</span>
      // One application log (pino, winston, OTel): its time in MYT and its level by name lead it, as in a batch.
      const read = appLogOf(bare(value))
      const inner = <>{read && <span data-find-skip data-testid="sls-object-app-log" className="mr-1.5 flex shrink-0 items-center gap-1.5"><span className="text-[var(--pg-ly-log-time)]">{read.clock || '—'}</span>{level(read)}</span>}{labelled}{prefixed(value)}</>
      const list = Array.isArray(bare(value))
      const entries = entriesOf(value)
      // After the count, so `message: {` reads as the JSON it is.
      const mark = value instanceof Unpacked && <span data-find-skip data-testid="sls-object-unpacked" className={BADGE}>{o(value.kind === 'inspect' ? 'sls.object.unpacked_inspect' : 'sls.object.unpacked')}</span>
      if (entries.length === 0) return [<>{inner}<span className={INK.mark}>{list ? '[]' : '{}'}</span>{mark}</>, null]
      // Folded: its preview gives way, so the count stays on its line.
      if (!opened(path)) {
        return [(
          <>
            {inner}
            <span onClick={() => toggle(path)} data-find-fold data-testid="sls-object-preview" className="min-w-0 cursor-pointer truncate rounded-tiny opacity-85 hover:bg-[var(--pg-ly-accent-soft)]">
              {previewOf(value).map((piece, i) => <span key={i} className={INK[piece.kind]}>{piece.text}</span>)}
            </span>
            {count(entries.length)}{mark}
          </>
        ), null]
      }
      return [<>{inner}<span className={INK.mark}>{list ? '[' : '{'}</span>{count(entries.length)}{mark}</>, (
        <>
          {kids(value, path, title, steps)}
          <span className={INK.mark}>{list ? ']' : '}'}</span>
        </>
      )]
    }
    // What an open box holds, a line each, under a dashed line.
    const kids = (value: unknown, path: string, title: string, steps: Step[]): ReactElement => {
      const list = Array.isArray(bare(value))
      return (
        <div className={cn('ml-[7px] border-l border-dashed border-[var(--pg-ly-line)] pl-2', fresh === path && 'pg-swap-in')} onAnimationEnd={(event) => { if (event.target === event.currentTarget) setFresh(null) }}>
          {entriesOf(value).map(([key, child]) => {
            const at = childOf(path, key)
            const childSteps = [...steps, list ? Number(key) : key]
            const label = list ? `${title}[${key}]` : key
            const lead = isBox(child) && entriesOf(child).length > 0 ? twisty(at, label) : <span className="w-4 shrink-0" />
            const marked = !list && markedAt.has(at)
            const named = !list && <span className="shrink-0 whitespace-pre" data-mark={marked ? '' : undefined}><span className={cn(INK.key, marked && 'font-semibold')}>{key}</span><span className={INK.mark}>: </span></span>
            return <div key={key} data-testid={marked ? 'sls-object-marked' : undefined} className={marked ? MARKED : undefined} onContextMenu={(event) => copyMenu(event, child, childSteps, list ? undefined : key)}>{line(<>{lead}{named}</>, isBox(child) ? box(child, at, label, childSteps) : scalar(child, at))}</div>
          })}
        </div>
      )
    }
    // One application log's line: its time, its level, what it says (a label, or a JSON msg's preview), its trace.
    const said = (log: unknown, read: AppLog | null): ReactNode => {
      const one = log !== null && typeof log === 'object' ? (log as Record<string, unknown>) : {}
      const msg = one.msg ?? one.message ?? one.context
      if (msg instanceof Unpacked) {
        return <>{msg.label && <span className="mr-1.5 rounded-tiny border border-[var(--pg-ly-line)] bg-[var(--pg-ly-well)] px-1 text-muted-foreground">{msg.label}</span>}{previewOf(msg).map((piece, i) => <span key={i} className={INK[piece.kind]}>{piece.text}</span>)}</>
      }
      return read ? tinted(read.text, colour) : previewOf(log).map((piece, i) => <span key={i} className={INK[piece.kind]}>{piece.text}</span>)
    }
    const level = (read: AppLog | null): ReactNode => read?.levelName
      ? <span data-testid="sls-app-log-level" className={cn('inline-block min-w-[44px] shrink-0 rounded-tiny px-1 text-center font-sans text-[10.5px] font-bold leading-4', LEVEL_INK[colour ? read.tone : 'plain'])}>{read.levelName}</span>
      : <span className="min-w-[44px] shrink-0" />
    const trace = (read: AppLog | null): ReactNode => read?.trace ? <span className="shrink-0" title={read.trace}>{leaf(read.trace, `…${read.trace.slice(-8)}`, 'text-[var(--pg-ly-log-trace)]')}</span> : null
    const batch = (value: Batch, path: string, title: string, steps: Step[]): [ReactNode, ReactNode] => {
      const head = (
        <span data-find-skip className="ml-1 flex shrink-0 items-center gap-1.5 font-sans">
          <span data-testid="sls-app-logs-count" className="whitespace-nowrap rounded-tiny bg-[var(--pg-ly-well)] px-1.5 text-[11px] leading-4 text-muted-foreground">{o('sls.app_logs.count', { n: value.logs.length })}</span>
          {opened(path) && <Segmented<AppLogLayout> label={o('sls.app_logs.view')} value={view.layout} onChange={view.onLayout} testId="sls-app-logs-view" className="p-px [&>button]:px-1.5 [&>button]:py-0 [&>button]:text-[11px] [&>button]:leading-[14px] [&>span]:inset-y-px"
            options={APP_LOG_WORDS.map((one) => ({ value: one.value, label: o(one.word) }))} />}
        </span>
      )
      if (!opened(path)) return [head, null]
      const all = value.logs.length <= REST_FROM || opened(linesAt(path))
      const shown = all ? value.logs : value.logs.slice(0, REST_SHOWN)
      const rows = shown.map((log, i) => {
        const key = String(i)
        const at = childOf(path, key)
        const at_steps = [...steps, i]
        const read = appLogOf(log)
        const open = view.layout === 'cards' || opened(at)
        const toggle_ = (): void => toggle(at)
        const label = o(open ? 'sls.app_logs.fold' : 'sls.app_logs.open', { n: i + 1 })
        const clock = <span className="shrink-0 text-[var(--pg-ly-log-time)]">{read?.clock || '—'}</span>
        const body = open && <div className={cn(view.layout === 'cards' ? 'px-2 py-1' : 'pb-1 pl-5')}>{kids(log, at, `${title}[${key}]`, at_steps)}</div>
        const menu = (event: MouseEvent): void => copyMenu(event, log, at_steps)
        if (view.layout === 'timeline') {
          return (
            <li key={key} data-testid="sls-app-log" data-tone={read?.tone} onContextMenu={menu} className="relative pb-1.5 pl-4">
              <span aria-hidden="true" className={cn('absolute -left-[5px] top-[5px] h-2 w-2 rounded-round ring-2 ring-[var(--pg-ly-sheet)]', LEVEL_DOT[colour && read ? read.tone : 'plain'])} />
              <span role="button" tabIndex={0} aria-expanded={open} aria-label={label} onClick={toggle_} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle_() } }}
                className="flex cursor-pointer items-center gap-2 rounded-tiny outline-none hover:bg-[var(--pg-ly-accent-soft)] focus-visible:ring-2 focus-visible:ring-ring/40">{clock}{level(read)}{trace(read)}</span>
              <div data-find-skip className="whitespace-pre-wrap break-all">{said(log, read)}</div>
              {body}
            </li>
          )
        }
        if (view.layout === 'cards') {
          return (
            <li key={key} data-testid="sls-app-log" data-tone={read?.tone} onContextMenu={menu} className="overflow-hidden rounded-control border border-[var(--pg-ly-line)] bg-[var(--pg-ly-sheet)]">
              <div className="flex items-center gap-2 border-b border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] px-2 py-0.5">{clock}{level(read)}<span className="flex-1" />{trace(read)}</div>
              {body}
            </li>
          )
        }
        return (
          <li key={key} data-testid="sls-app-log" data-tone={read?.tone} onContextMenu={menu} className={cn('border-t border-[var(--pg-ly-line-soft)] first:border-t-0', open && 'bg-[var(--pg-ly-well)]')}>
            <span role="button" tabIndex={0} aria-expanded={open} aria-label={label} onClick={toggle_} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle_() } }}
              className="flex cursor-pointer items-center gap-2 px-1.5 py-px outline-none hover:bg-[var(--pg-ly-accent-soft)] focus-visible:ring-2 focus-visible:ring-ring/40">
              <ChevronDown aria-hidden="true" className={cn('h-3 w-3 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none', !open && '-rotate-90')} />
              {clock}{level(read)}
              <span data-find-skip className={cn('min-w-0 flex-1', wrap ? 'whitespace-pre-wrap break-all' : 'truncate')}>{said(log, read)}</span>
              {trace(read)}
            </span>
            {body}
          </li>
        )
      })
      return [head, (
        <div className={cn('ml-[7px] mt-0.5', fresh === path && 'pg-swap-in')} data-testid="sls-app-logs" data-layout={view.layout}>
          <ul className={cn(view.layout === 'table' && 'overflow-hidden rounded-control border border-[var(--pg-ly-line-soft)]', view.layout === 'timeline' && 'ml-1 border-l-2 border-[var(--pg-ly-line-soft)] pt-1', view.layout === 'cards' && 'flex flex-col gap-1.5')}>{rows}</ul>
          {!all && <button type="button" data-find-skip onClick={() => toggle(linesAt(path))} className={cn(LINK, 'mt-1')}>{o('sls.app_logs.rest', { n: value.logs.length - REST_SHOWN })}</button>}
        </div>
      )]
    }
    // The text before the JSON (a time, a process) leads the object's first line, as it leads the raw text.
    // Not min-w-0: a narrow window wraps it at its spaces, never squeezes a word under the time beside it.
    const label = json.label !== null && <span title={o('sls.object.label')} data-testid="sls-object-label" className="mr-2 text-muted-foreground">{json.label}</span>
    // The field read as Node's text or after a label copies as that text, too (复制原文).
    const source = json.kind === 'inspect' || json.label !== null ? props.source : undefined
    return <div data-testid="sls-object" onContextMenu={(event) => copyMenu(event, root, [], undefined, source)}>{line(<>{entriesOf(root).length > 0 && twisty(ROOT, name)}{label}</>, box(root, ROOT, name, []))}</div>
  }, [mode, root, json.label, json.kind, props.source, name, wrap, onPick, shown, fresh, language, markedAt, colour, view])

  return (
    <>
      {/* 对象: the view's own line, as tall as a field line (how to show the value, open or fold it all); the object
          starts on the next line at the same left edge. 原文: the switch leads the text's first line, as the console's
          JSON mark does, and the text wraps back to that edge. The same element either way (focus stays on it). */}
      <span data-find-skip className={cn('items-center gap-1.5 font-sans', mode === 'raw' ? 'mr-1.5 inline-flex align-middle' : 'flex min-h-[18px]')}>
        <Segmented<'object' | 'raw'> label={o('sls.object.view')} value={mode} onChange={setMode} testId="sls-object-mode" className="p-px [&>button]:px-1.5 [&>button]:py-0 [&>button]:text-[11px] [&>button]:leading-[14px] [&>span]:inset-y-px"
          options={[{ value: 'object', label: o('sls.object.object') }, { value: 'raw', label: o('sls.object.raw') }]} />
        {mode === 'object' && (
          <>
            <button type="button" className={LINK} onClick={() => setFolds((f) => settle(f, { ...f, open: allFolds(root), shut: NONE }))} data-testid="sls-object-expand-all">{o('sls.object.expand_all')}</button>
            <button type="button" className={LINK} onClick={() => setFolds((f) => settle(f, { ...f, open: firstFolds(root), shut: f.found }))} data-testid="sls-object-fold-back">{o('sls.object.fold_back')}</button>
            {json.kind === 'inspect' && <span data-testid="sls-object-unpacked" className={BADGE}>{o('sls.object.unpacked_inspect')}</span>}
          </>
        )}
      </span>
      {mode === 'raw' ? props.raw : tree}
      {/* On the page's body: a moving log row would carry a fixed menu with it, and ⌘F would find its words. Its clicks
          and keys stop here, not at the log row around it. */}
      {menu && createPortal(<div onClick={(event) => event.stopPropagation()} onContextMenu={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}><LineMenu at={menu} onClose={() => setMenu(null)} /></div>, document.body)}
    </>
  )
}
