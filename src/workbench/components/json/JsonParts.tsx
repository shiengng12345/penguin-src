// The pieces every JSON view draws a line with: its text (key, value, the differing characters lit, a value being
// typed), the row-end copy and edit buttons, the right-click menu, and copying with its 「已复制」 note.
import { Fragment, useEffect, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode, type RefObject } from 'react'
import { ChevronDown, ChevronRight, ChevronUp, Copy, Pencil, Search } from 'lucide-react'

import { getPersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { blockText, notify, useFindDrop, type FindHit } from '../page'
import { cn } from '../../features/workbench/cn'
import { t, tn } from '../../lib/i18n'
import { copyText, leafText, type CopyWhat, type Json, type Ln } from './jsonLines'
import { findAll } from '../page/codeEditorBase'
import './json.css'

export const ROW_TEXT = 'font-mono text-[13px] leading-[23px]'

/** Brings line `i` into view inside its own scroll box only: the page around it does not move. */
export function scrollToLine(box: HTMLElement | null, i: number, centre: boolean): void {
  const row = box?.querySelector<HTMLElement>(`[data-i="${i}"]`)
  if (!box || !row) return
  const top = row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop
  if (centre) box.scrollTop = top - box.clientHeight / 2 + row.offsetHeight / 2
  else if (top < box.scrollTop) box.scrollTop = top
  else if (top + row.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = top + row.offsetHeight - box.clientHeight
}

/** Copies what a row holds and says so. */
export function copyRow(ln: Ln, what: CopyWhat): void {
  const text = copyText(ln, what)
  const said = what === 'key' ? t('json.copied_key', { key: text }) : what === 'path' ? t('json.copied_path', { path: ln.path })
    : what === 'pair' ? t('json.copied_pair', { path: ln.path || '{}' }) : t('json.copied_value', { path: ln.path || '{}' })
  void navigator.clipboard?.writeText(text).then(() => notify('success', said), () => notify('error', t('json.copy_failed')))
}

/** A typed value read back: a string stays a string; anything else is read as JSON when it is JSON. */
export function typedValue(before: Json, text: string): Json {
  if (typeof before === 'string') return text
  try { return JSON.parse(text) as Json } catch { return text }
}

const preview = (node: Json): string => (Array.isArray(node) ? tn('json.preview_list', node.length)
  : tn('json.preview', Object.keys(node as object).length, { names: Object.keys(node as object).join(', ') }))

type CodeMatch = { from: number; to: number }
export type CodeMatches = CodeMatch[]

/** A line as drawn, past its indent: the quoted key, the colon, the value and the comma (the text Edit and Review search). */
const drawnText = (ln: Ln): string => `${ln.key !== undefined ? `"${ln.key}": ` : ''}${ln.open ?? ''}${ln.close ?? ''}${leafText(ln)}${ln.comma ? ',' : ''}`

/** A line in a find's list: the keys it is under and its value. */
export function lnHit(ln: Ln): FindHit {
  const held = ln.node !== null && typeof ln.node === 'object' ? Object.keys(ln.node).length : 0
  return { path: ln.at.map((step) => (typeof step === 'number' ? `[${step}]` : step)), text: ln.open ? blockText(ln.open, held) : ln.close ?? leafText(ln), unlit: ln.open !== undefined }
}

export function findCode(ln: Ln, query: string): CodeMatches {
  return findAll(drawnText(ln), query)
}

function highlightCode(text: string, matches: ReadonlyArray<CodeMatch & { current: boolean }>, diff?: [number, number], diffClass = 'vc-mark-chg'): ReactNode {
  const span = (from: number, to: number): ReactNode => {
    if (to <= from) return null
    if (!diff || from >= diff[1] || to <= diff[0]) return text.slice(from, to)
    const start = Math.max(from, diff[0])
    const end = Math.min(to, diff[1])
    return <>{text.slice(from, start)}<mark className={diffClass}>{text.slice(start, end)}</mark>{text.slice(end, to)}</>
  }
  if (matches.length === 0) return span(0, text.length)
  return <>{matches.map(({ from, to, current }, i) => (
    <Fragment key={from}>
      {span(matches[i - 1]?.to ?? 0, from)}
      <mark data-diff-match={current ? 'current' : ''} className={cn('vc-found text-inherit', current && 'vc-found-current')}>{span(from, to)}</mark>
    </Fragment>
  ))}{span(matches.at(-1)!.to, text.length)}</>
}

/** One line's text, with diff and search highlights layered over the same characters. */
export function Code(props: { ln: Ln; wrap: boolean; mark?: [number, number]; markCls?: string; folded?: boolean; onUnfold?(): void
  editing?: boolean; onCommit?(value: Json): void; onCancel?(): void; found?: string
  matches?: CodeMatches; activeMatch?: number; scrollCode?: boolean }): ReactElement {
  const { ln } = props
  const text = leafText(ln)
  const cls = typeof ln.node === 'string' ? 'vc-str' : 'vc-lit'
  const lit = (name: string): ReactNode => {
    const at = props.found ? name.toLowerCase().indexOf(props.found.toLowerCase()) : -1
    return at < 0 ? name : <>{name.slice(0, at)}<mark className="vc-found text-inherit">{name.slice(at, at + props.found!.length)}</mark>{name.slice(at + props.found!.length)}</>
  }
  // The compare's search lights the line as drawn: a match may run over the quotes, the colon, the value and the comma.
  const pieces: Array<{ part: string; cls: string; value?: boolean }> = [
    ...(ln.key !== undefined ? [{ part: `"${ln.key}"`, cls: 'vc-key' }, { part: ': ', cls: 'vc-p' }] : []),
    ...(ln.open ? [{ part: ln.open, cls: 'vc-p' }] : []),
    ...(ln.close ? [{ part: ln.close, cls: 'vc-p' }] : []),
    { part: text, cls, value: true },
    ...(ln.comma ? [{ part: ',', cls: 'vc-p' }] : []),
  ]
  let end = 0
  const body = props.matches ? pieces.map((piece, k) => {
    const from = end
    end += piece.part.length
    if (piece.value && props.editing) return <ValueInput key={k} ln={ln} onCommit={props.onCommit!} onCancel={props.onCancel!} />
    const here = props.matches!.flatMap((one, i) => (one.to > from && one.from < end ? [{ from: Math.max(one.from, from) - from, to: Math.min(one.to, end) - from, current: i === props.activeMatch }] : []))
    return piece.part !== '' && <span key={k} className={piece.cls}>{highlightCode(piece.part, here, piece.value ? props.mark : undefined, props.markCls)}</span>
  }) : <>
    {ln.key !== undefined && <><span className="vc-key">"{lit(ln.key)}"</span><span className="vc-p">: </span></>}
    {ln.open && <span className="vc-p">{ln.open}</span>}
    {ln.close && <span className="vc-p">{ln.close}</span>}
    {props.folded && ln.open && <><button type="button" className="vc-btn mx-1 rounded-tiny px-1.5 font-sans text-[11px] font-semibold" onClick={(event) => { event.stopPropagation(); props.onUnfold?.() }}>{preview(ln.node)}</button><span className="vc-p">{ln.open === '{' ? '}' : ']'}</span></>}
    {props.editing ? <ValueInput ln={ln} onCommit={props.onCommit!} onCancel={props.onCancel!} />
      : text !== '' && <span className={cls}>{highlightCode(text, [], props.mark, props.markCls)}</span>}
    {ln.comma && <span className="vc-p">,</span>}
  </>
  // Scrolled sideways (the compare): every row's text moves by the same amount (`--vc-x` on the list, json.css).
  const scroll = props.scrollCode && !props.wrap
  const indent = { paddingLeft: ln.depth * 18 }
  return (
    <span data-code="" data-scroll-code={scroll ? '' : undefined}
      className={cn('min-w-0 flex-1 py-[1px]', props.wrap ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : scroll ? 'overflow-hidden whitespace-pre' : 'truncate whitespace-pre')} style={scroll && !props.editing ? undefined : indent}>
      {scroll && !props.editing ? <span className="vc-x block w-max" style={indent}>{body}</span> : body}
    </span>
  )
}

function ValueInput(props: { ln: Ln; onCommit(value: Json): void; onCancel(): void }): ReactElement {
  const start = typeof props.ln.node === 'string' ? props.ln.node : JSON.stringify(props.ln.node)
  const [text, setText] = useState(start)
  const box = useRef<HTMLInputElement>(null)
  useEffect(() => { box.current?.focus(); box.current?.select() }, [])
  return (
    <input ref={box} aria-label={t('json.value_of', { path: props.ln.path })} value={text} spellCheck={false}
      onChange={(event) => setText(event.target.value)} onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Enter') props.onCommit(typedValue(props.ln.node, text))
        if (event.key === 'Escape') props.onCancel()
      }}
      onBlur={() => props.onCancel()}
      className="vc-str w-[min(100%,420px)] rounded-tiny border border-dashed border-[var(--vc-add-bar)] bg-transparent px-1 font-mono text-[13px] outline-none" />
  )
}

/** A line's number; `wide`: the viewer's 52 px gutter (RULES.md), else the compare's narrower two. */
export const Num = (props: { n: number | ''; wide?: boolean }): ReactElement => <span className={cn('vc-num shrink-0 select-none text-right tabular-nums', props.wide ? 'w-[52px] pr-1.5 text-[12px]' : 'w-10 pr-2 text-[11.5px]')} aria-hidden="true">{props.n}</span>

/** The fold arrow on a block's opening line. */
export function FoldMark(props: { ln: Ln; folded: boolean; onToggle?(): void }): ReactElement {
  if (!props.ln.open || !props.onToggle) return <span className="w-[18px] shrink-0" aria-hidden="true" />
  return (
    <button type="button" aria-label={t(props.folded ? 'json.unfold' : 'json.fold')} title={t(props.folded ? 'json.unfold' : 'json.fold')}
      onClick={(event) => { event.stopPropagation(); props.onToggle!() }} className="vc-num flex h-[23px] w-[18px] shrink-0 items-center justify-center">
      {props.folded ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
    </button>
  )
}

/** The row-end buttons: copy the value (and edit it, where editing is offered). Seen on hover and on the selected row.
 *  `masked`: the value shown is not the real one, so there is none to copy. */
export function RowTools(props: { ln: Ln; onEdit?(): void; masked?: boolean }): ReactElement {
  const button = 'vc-tool vc-muted flex h-5 w-5 items-center justify-center rounded-tiny hover:bg-[var(--vc-head)]'
  return (
    <span className="flex shrink-0 items-start gap-0.5 pt-[1px]">
      {!props.masked && <button type="button" className={button} title={t('json.copy_value_hint')} aria-label={t('json.copy_value')} onClick={(event) => { event.stopPropagation(); copyRow(props.ln, 'value') }}><Copy className="h-3.5 w-3.5" /></button>}
      {props.onEdit && <button type="button" className={button} title={t('json.edit')} aria-label={t('json.edit')} onClick={(event) => { event.stopPropagation(); props.onEdit!() }}><Pencil className="h-3.5 w-3.5" /></button>}
    </span>
  )
}

export interface MenuItem { label: ReactNode; onClick(): void; hint?: string; testId?: string }
/** `masked`: the line's value is not the real one: its key and path are copied, never the value. */
export type MenuAt = { ln: Ln; x: number; y: number; extra: MenuItem[]; masked?: boolean }

/** The right-click menu on a line: every copy, then what this view adds (copy to the other side, edit). */
export function LineMenu(props: { at: MenuAt; onClose(): void }): ReactElement {
  const box = useRef<HTMLDivElement>(null)
  const { onClose } = props
  useEffect(() => {
    const away = (event: MouseEvent): void => { if (!box.current?.contains(event.target as Node)) onClose() }
    const key = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      // The arrows walk the menu's items.
      event.preventDefault()
      const items = [...(box.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]
      const at = items.indexOf(document.activeElement as HTMLElement)
      items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
    }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key) }
  }, [onClose])
  useEffect(() => { box.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus() }, [props.at])
  const { ln } = props.at
  const item = (one: MenuItem, i: number): ReactElement => (
    <button key={i} type="button" role="menuitem" data-testid={one.testId} onClick={() => { one.onClick(); props.onClose() }}
      className="flex w-full items-center gap-3 rounded-tip px-2.5 py-1.5 text-left text-[13px] hover:bg-[var(--pg-ly-accent-soft)] focus:bg-[var(--pg-ly-accent-soft)] focus:outline-none">
      <span className="min-w-0 flex-1 truncate">{one.label}</span>{one.hint && <kbd className="shrink-0 font-sans text-[11px] text-muted-foreground">{one.hint}</kbd>}
    </button>
  )
  const copies: MenuItem[] = [
    ...(ln.key !== undefined ? [{ label: <>{t('json.copy_key')} <code className="ml-1 text-muted-foreground">{ln.key}</code></>, onClick: () => copyRow(ln, 'key') }] : []),
    ...(props.at.masked ? [] : [{ label: t('json.copy_value'), hint: '⌘C', onClick: () => copyRow(ln, 'value') }]),
    ...(ln.key !== undefined && !props.at.masked ? [{ label: t('json.copy_pair'), onClick: () => copyRow(ln, 'pair') }] : []),
    ...(ln.path ? [{ label: <>{t('json.copy_path')} <code className="ml-1 text-muted-foreground">{ln.path}</code></>, hint: '⇧⌘C', onClick: () => copyRow(ln, 'path') }] : []),
  ]
  // Kept inside the window: a menu near the right or bottom edge opens towards the middle.
  const left = Math.max(8, Math.min(props.at.x, window.innerWidth - 316))
  const top = Math.max(8, Math.min(props.at.y, window.innerHeight - 40 * (copies.length + props.at.extra.length) - 24))
  return (
    <div ref={box} role="menu" aria-label={t('json.menu', { path: ln.path || '{}' })} data-testid="json-row-menu" style={{ left: `${left}px`, top: `${top}px` }}
      className="pg-scrim-in fixed z-50 w-[300px] rounded-card border border-border bg-card p-1 font-sans text-foreground shadow-[var(--pg-ly-shadow-pop)]">
      {copies.map(item)}
      {props.at.extra.length > 0 && <div className="my-1 h-px bg-border" />}
      {props.at.extra.map((one, i) => item(one, copies.length + i))}
    </div>
  )
}

/** The keys a JSON view answers, with what each does (a compare adds F7). `masked`: no value to copy. */
export function jsonKeys(masked?: boolean, diff?: boolean): Array<[string, string]> {
  return [['↑↓', t('json.hint_select')], ...(masked ? [] : [['⌘C', t('json.hint_value')] as [string, string]]), ['⇧⌘C', t('json.hint_path')], ...(diff ? [['F7', t('json.hint_next')] as [string, string]] : []), [t('json.right_click'), t('json.hint_more')]]
}

/** The editor's bottom line: what it shows, the colours' meaning (a compare), and the keys. `masked`: no value to copy. */
export function StatusBar(props: { children?: ReactNode; diff?: boolean; masked?: boolean }): ReactElement {
  const keys = jsonKeys(props.masked, props.diff)
  return (
    <div className="vc-head vc-bd vc-muted flex flex-wrap items-center gap-x-4 gap-y-1 border-t px-3 py-1.5 text-[11.5px]" data-testid="json-status">
      {props.children}
      <span className="ml-auto flex flex-wrap items-center gap-x-3">{keys.map(([k, what]) => <span key={k}><kbd className="font-sans font-semibold text-[var(--vc-ink)]">{k}</kbd> {what}</span>)}</span>
    </div>
  )
}

// --- search and filler rows, shared by the side-by-side views and the Vault editor ---

/** What is typed in a FindBar and which match is current; `n` counts every step and new query (scroll on change). */
export function useFind(): { query: string; at: number; n: number; type(query: string): void; step(by: number, total: number): void } {
  const [state, setState] = useState({ query: '', at: 0, n: 0 })
  return {
    ...state,
    type: (query) => setState((now) => ({ query, at: 0, n: now.n + 1 })),
    step: (by, total) => setState((now) => ({ ...now, at: total === 0 ? 0 : (Math.min(now.at, total - 1) + by + total) % total, n: now.n + 1 })),
  }
}

/** ⌘F (Ctrl+F) goes to this search field wherever the keyboard is, while its view is the one on screen: not on a page
 *  kept out of sight, and not under a popup (the topmost shown modal holds the field, or none is open). The rule the
 *  other ⌘F keys and useModalFocus use. A ⌘F already prevented still counts: App prevents it in every module (the
 *  browser's own find), and its listener may come first. */
export function useFindKey(input: RefObject<HTMLInputElement | null>): void {
  useEffect(() => {
    const key = (event: KeyboardEvent): void => {
      const field = input.current
      if (!field || !(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== 'f') return
      const hidden = '[inert], [hidden], .hidden, [data-shown="false"]'
      if (field.closest(hidden)) return
      const modals = [...document.querySelectorAll('[aria-modal="true"]')].filter((one) => !one.closest(hidden))
      if (modals.length > 0 && !modals[modals.length - 1]!.contains(field)) return
      event.preventDefault()
      field.focus()
      field.select()
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [input])
}

/** The search box of a toolbar, outside what it searches (scrolling the text never moves it): every match is lit
 *  there, the current one of all said, ↩ / ⇧↩ and the arrows step. An icon and a label, no hint text inside. */
export function FindBar(props: { query: string; at: number; total: number; onType(query: string): void; onStep(by: number): void
  /** What its list says of match `index`. */ hit(index: number): FindHit
  inputRef?: RefObject<HTMLInputElement | null>; className?: string }): ReactElement {
  const arrow = 'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-tiny text-muted-foreground hover:bg-[var(--pg-ly-well)] disabled:opacity-40'
  const current = Math.min(props.at, props.total - 1)
  const drop = useFindDrop({ query: props.query, total: props.total, current, onMove: (i) => props.onStep(i - current), hit: props.hit })
  return (
    <div ref={drop.anchor} role="search" data-testid="find-bar"
      className={cn('flex h-8 shrink-0 items-center gap-1 rounded-control border border-input bg-background pl-2 pr-1 text-[13px] focus-within:border-primary', props.className)}>
      <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <input ref={props.inputRef} {...drop.input} aria-label={t('json.find_text')} value={props.query} spellCheck={false} data-testid="find-input"
        className="w-[140px] min-w-0 bg-transparent px-1 outline-none max-md:w-[92px]"
        onChange={(event) => props.onType(event.target.value)}
        onKeyDown={(event) => {
          // An IME's Enter only picks its candidate (WebKit's keydown for it says 229, not isComposing).
          if (event.nativeEvent.isComposing || event.keyCode === 229 || drop.key(event)) return
          if (event.key === 'Enter') { event.preventDefault(); props.onStep(event.shiftKey ? -1 : 1) }
          // Escape clears the search first (the sheet around it stays); in an empty box it does what it did before.
          if (event.key === 'Escape' && props.query !== '') { event.stopPropagation(); props.onType('') }
        }} />
      <span className="min-w-[38px] shrink-0 text-right text-[11.5px] tabular-nums text-muted-foreground" aria-live="polite" data-testid="find-count">
        {props.query === '' ? '' : t('json.find_nth', { n: props.total === 0 ? 0 : Math.min(props.at, props.total - 1) + 1, total: props.total })}
      </span>
      <button type="button" className={arrow} title={t('json.find_prev')} aria-label={t('json.find_prev')} disabled={props.total === 0} onClick={() => props.onStep(-1)}><ChevronUp className="h-4 w-4" aria-hidden="true" /></button>
      <button type="button" className={arrow} title={t('json.find_next')} aria-label={t('json.find_next')} disabled={props.total === 0} onClick={() => props.onStep(1)}><ChevronDown className="h-4 w-4" aria-hidden="true" /></button>
      {drop.drop}
    </div>
  )
}

/** How a side shows the rows only the other side has: striped (the default, as the compare drew them) or blank. */
export const FILL_KEY = 'penguin.json.diff.fill'
const fillWatchers = new Set<() => void>()
const watchFill = (watch: () => void): (() => void) => { fillWatchers.add(watch); return () => { fillWatchers.delete(watch) } }
const readFill = (): boolean => getPersistedValue(FILL_KEY) !== 'blank'
/** One value for every view on screen (the review opened over the compare switches both). */
export function useFillLook(): [boolean, (hatch: boolean) => void] {
  const hatch = useSyncExternalStore(watchFill, readFill)
  return [hatch, (next) => { setPersistedValue(FILL_KEY, next ? 'hatch' : 'blank'); for (const watch of fillWatchers) watch() }]
}

/** The switch between the two filler looks, next to a view's side-by-side control. */
export function FillToggle(props: { hatch: boolean; onChange(hatch: boolean): void; className?: string }): ReactElement {
  return (
    <button type="button" aria-pressed={props.hatch} title={t('json.fill_hint')} onClick={() => props.onChange(!props.hatch)} data-testid="fill-toggle"
      className={cn('inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-control px-2 text-xs font-medium hover:bg-[var(--pg-ly-well)]', props.hatch ? 'bg-[var(--pg-ly-accent-soft)] text-[var(--pg-ly-accent-ink)]' : 'text-muted-foreground', props.className)}>
      <span aria-hidden="true" className={cn('h-3 w-3 rounded-tiny border border-current', props.hatch && 'bg-[repeating-linear-gradient(135deg,currentColor_0_1px,transparent_1px_4px)]')} />
      {t('json.fill_stripes')}
    </button>
  )
}
