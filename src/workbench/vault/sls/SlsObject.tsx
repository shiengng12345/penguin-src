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
import { Segmented } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { tn } from '../../lib/i18n'
import { o, useOpsLanguage } from '../ops.strings'
import { ExactNumber } from '../../lib/exactJson'
import { ROOT, Unpacked, allFolds, childOf, entriesOf, firstFolds, foldsFor, isBox, linesAt, linesOf, markPaths, plainOf, previewOf, scalarText, type Piece } from './slsJson'
import { tinted } from './slsParts'
import { SlsColour } from './slsColour'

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
const PLAIN_INK: Record<Piece['kind'], string> = { key: 'text-[var(--pg-ly-info)]', text: 'text-[var(--pg-ly-ok-ink)]', number: 'text-[var(--pg-ly-log-num)]', literal: 'text-[var(--pg-ly-violet)]', mark: 'text-muted-foreground' }
/** 彩色 (sls-colour B): keys dimmed, strings not green (green is a 2xx), numbers and literals the number token. */
const COLOUR_INK: Record<Piece['kind'], string> = { key: 'text-muted-foreground', text: 'text-[var(--pg-ly-log-str)]', number: 'text-[var(--pg-ly-log-num)]', literal: 'text-[var(--pg-ly-log-num)]', mark: 'text-muted-foreground' }
/** A key a link marked (SlsTarget): ringed on the soft card, with the 这条 bar. */
export const MARKED = '-ml-1 w-fit rounded-tiny bg-[var(--pg-ly-sheet)] pl-1 pr-1.5 ring-1 ring-inset ring-primary/50 shadow-[inset_3px_0_0_var(--color-primary)]'
const LINK = 'rounded-tiny px-1 font-sans text-[11px] leading-4 text-[var(--pg-ly-info)] outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40'

export function ObjectValue(props: { json: { label: string | null; value: unknown }; /** The field's name. */ name: string; wrap: boolean
  /** How it is first shown (显示设置 › JSON 默认显示); a change there turns it too. */ start?: 'object' | 'raw'
  /** The value as the text it is (原文), as it was always drawn. */ raw: ReactNode; onPick(text: string, anchor: HTMLElement): void
  /** Key names a link marks (SlsTarget): their folds start open and the keys are ringed. */ marks?: readonly string[] }): ReactElement {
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

  const tree = useMemo((): ReactElement | null => {
    if (mode === 'raw') return null
    const INK = colour ? COLOUR_INK : PLAIN_INK
    const opened = (path: string): boolean => shown.has(path)
    const toggle = (path: string): void => {
      const was = opened(path)
      setFolds((f) => settle(f, { ...f, open: was ? minus(f.open, path) : plus(f.open, [path]), shut: was && f.found.has(path) ? plus(f.shut, [path]) : f.shut }))
      setFresh(was ? null : path)
    }

    const leaf = (text: string, drawn: ReactNode, className: string): ReactElement => (
      <span role="button" tabIndex={0} aria-haspopup="menu" data-testid="sls-object-value"
        onClick={(event) => { if (!window.getSelection()?.toString()) onPick(text, event.currentTarget) }}
        onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onPick(text, event.currentTarget) } }}
        className={cn('cursor-pointer rounded-tiny outline-none hover:bg-[var(--pg-ly-accent-soft)] focus-visible:ring-2 focus-visible:ring-ring/40', wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre', className)}>
        {drawn}
      </span>
    )
    // A line is its twisty (or room for one) and its key, then its value, which wraps under itself, not under the key;
    // what an open part holds goes under its line. Each part gives [what follows its key, what goes under its line].
    const scalar = (value: unknown, path: string): [ReactNode, ReactNode] => {
      if (typeof value !== 'string') return [leaf(scalarText(value), scalarText(value), INK[typeof value === 'number' || value instanceof ExactNumber ? 'number' : 'literal']), null]
      const lines = linesOf(value)
      if (lines.length === 1) return [leaf(value, <>"{tinted(lines[0]!, colour)}"</>, INK.text), null]
      // A long string: its first line, the rest on request.
      const all = opened(linesAt(path))
      return [null, (
        <>
          {/* The first line keeps its text nodes when the rest opens or folds (the find box marks it in place). */}
          {leaf(value, <>{tinted(lines[0]!, colour)}{all && tinted(`\n${lines.slice(1).join('\n')}`, colour)}</>, cn(INK.text, 'my-px ml-4 block overflow-x-auto rounded-control bg-[var(--pg-ly-accent-soft)] px-1.5'))}
          <button type="button" data-find-skip onClick={() => toggle(linesAt(path))} data-testid="sls-object-lines" className={cn(LINK, 'ml-3')}>
            {all ? o('sls.logs.fold') : o('sls.object.more_lines', { n: lines.length - 1 })}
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
    const copyMenu = (event: MouseEvent, value: unknown, at: Step[], key?: string): void => {
      event.preventDefault()
      event.stopPropagation()
      setMenu({ ln: { depth: 0, key, node: plainOf(value), comma: false, path: pathOf(at), at }, x: event.clientX, y: event.clientY, extra: [] })
    }
    const box = (value: unknown, path: string, title: string, steps: Step[]): [ReactNode, ReactNode] => {
      const list = Array.isArray(value instanceof Unpacked ? value.value : value)
      const entries = entriesOf(value)
      // After the count, so `message: {` reads as the JSON it is.
      const mark = value instanceof Unpacked && <span data-find-skip data-testid="sls-object-unpacked" className="ml-1.5 shrink-0 whitespace-nowrap rounded-tiny bg-[var(--pg-ly-info-soft)] px-1 font-sans text-[10.5px] leading-4 text-[var(--pg-ly-info)]">{o('sls.object.unpacked')}</span>
      if (entries.length === 0) return [<><span className={INK.mark}>{list ? '[]' : '{}'}</span>{mark}</>, null]
      // Folded: its preview gives way, so the count stays on its line.
      if (!opened(path)) {
        return [(
          <>
            <span onClick={() => toggle(path)} data-find-fold data-testid="sls-object-preview" className="min-w-0 cursor-pointer truncate rounded-tiny opacity-85 hover:bg-[var(--pg-ly-accent-soft)]">
              {previewOf(value).map((piece, i) => <span key={i} className={INK[piece.kind]}>{piece.text}</span>)}
            </span>
            {count(entries.length)}{mark}
          </>
        ), null]
      }
      return [<><span className={INK.mark}>{list ? '[' : '{'}</span>{count(entries.length)}{mark}</>, (
        <>
          <div className={cn('ml-[7px] border-l border-dashed border-[var(--pg-ly-line)] pl-2', fresh === path && 'pg-swap-in')} onAnimationEnd={(event) => { if (event.target === event.currentTarget) setFresh(null) }}>
            {entries.map(([key, child]) => {
              const at = childOf(path, key)
              const childSteps = [...steps, list ? Number(key) : key]
              const label = list ? `${title}[${key}]` : key
              const lead = isBox(child) && entriesOf(child).length > 0 ? twisty(at, label) : <span className="w-4 shrink-0" />
              const marked = !list && markedAt.has(at)
              const named = !list && <span className="shrink-0 whitespace-pre" data-mark={marked ? '' : undefined}><span className={cn(INK.key, marked && 'font-semibold')}>{key}</span><span className={INK.mark}>: </span></span>
              return <div key={key} data-testid={marked ? 'sls-object-marked' : undefined} className={marked ? MARKED : undefined} onContextMenu={(event) => copyMenu(event, child, childSteps, list ? undefined : key)}>{line(<>{lead}{named}</>, isBox(child) ? box(child, at, label, childSteps) : scalar(child, at))}</div>
            })}
          </div>
          <span className={INK.mark}>{list ? ']' : '}'}</span>
        </>
      )]
    }
    // The text before the JSON (a time, a process) leads the object's first line, as it leads the raw text.
    const label = json.label !== null && <span title={o('sls.object.label')} data-testid="sls-object-label" className="mr-2 min-w-0 text-muted-foreground">{json.label}</span>
    return <div data-testid="sls-object" onContextMenu={(event) => copyMenu(event, root, [])}>{line(<>{entriesOf(root).length > 0 && twisty(ROOT, name)}{label}</>, box(root, ROOT, name, []))}</div>
  }, [mode, root, json.label, name, wrap, onPick, shown, fresh, language, markedAt, colour])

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
