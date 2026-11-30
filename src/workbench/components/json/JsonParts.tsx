// The pieces every JSON view draws a line with: its text (key, value, the differing characters lit, a value being
// typed), the row-end copy and edit buttons, the right-click menu, and copying with its 「已复制」 note.
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Copy, Pencil } from 'lucide-react'

import { notify } from '../page'
import { cn } from '../../features/workbench/cn'
import { t } from '../../lib/i18n'
import { copyText, leafText, type CopyWhat, type Json, type Ln } from './jsonLines'
import './json.css'

export const ROW_TEXT = 'font-mono text-[12.5px] leading-[22px]'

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

const preview = (node: Json): string => (Array.isArray(node) ? t('json.preview_list', { n: node.length })
  : t('json.preview', { n: Object.keys(node as object).length, names: Object.keys(node as object).join(', ') }))

/** One line's text. `mark`: the differing part of a leaf's text; `folded`: the block shows as one line. */
export function Code(props: { ln: Ln; wrap: boolean; mark?: [number, number]; markCls?: string; folded?: boolean; onUnfold?(): void
  editing?: boolean; onCommit?(value: Json): void; onCancel?(): void; found?: string }): ReactElement {
  const { ln } = props
  const text = leafText(ln)
  const cls = typeof ln.node === 'string' ? 'vc-str' : 'vc-lit'
  const lit = (name: string): ReactNode => {
    const at = props.found ? name.toLowerCase().indexOf(props.found.toLowerCase()) : -1
    return at < 0 ? name : <>{name.slice(0, at)}<mark className="vc-found text-inherit">{name.slice(at, at + props.found!.length)}</mark>{name.slice(at + props.found!.length)}</>
  }
  return (
    <span className={cn('min-w-0 flex-1 py-[1px]', props.wrap ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'truncate whitespace-pre')} style={{ paddingLeft: `${ln.depth * 18}px` }}>
      {ln.key !== undefined && <><span className="vc-key">"{lit(ln.key)}"</span><span className="vc-p">: </span></>}
      {ln.open && <span className="vc-p">{ln.open}</span>}
      {ln.close && <span className="vc-p">{ln.close}</span>}
      {props.folded && ln.open && <><button type="button" className="vc-btn mx-1 rounded-tiny px-1.5 font-sans text-[11px] font-semibold" onClick={(event) => { event.stopPropagation(); props.onUnfold?.() }}>{preview(ln.node)}</button><span className="vc-p">{ln.open === '{' ? '}' : ']'}</span></>}
      {props.editing ? <ValueInput ln={ln} onCommit={props.onCommit!} onCancel={props.onCancel!} />
        : text !== '' && (props.mark
          ? <span className={cls}>{text.slice(0, props.mark[0])}<mark className={props.markCls ?? 'vc-mark-chg'}>{text.slice(props.mark[0], props.mark[1])}</mark>{text.slice(props.mark[1])}</span>
          : <span className={cls}>{text}</span>)}
      {ln.comma && <span className="vc-p">,</span>}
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
      className="vc-str w-[min(100%,420px)] rounded-tiny border border-dashed border-[var(--vc-add-bar)] bg-transparent px-1 font-mono text-[12.5px] outline-none" />
  )
}

export const Num = (props: { n: number | '' }): ReactElement => <span className="vc-num w-10 shrink-0 select-none pr-2 text-right text-[11.5px] tabular-nums" aria-hidden="true">{props.n}</span>

/** The fold arrow on a block's opening line. */
export function FoldMark(props: { ln: Ln; folded: boolean; onToggle?(): void }): ReactElement {
  if (!props.ln.open || !props.onToggle) return <span className="w-3.5 shrink-0" aria-hidden="true" />
  return (
    <button type="button" aria-label={t(props.folded ? 'json.unfold' : 'json.fold')} title={t(props.folded ? 'json.unfold' : 'json.fold')}
      onClick={(event) => { event.stopPropagation(); props.onToggle!() }} className="vc-num flex h-[22px] w-3.5 shrink-0 items-center">
      {props.folded ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
    </button>
  )
}

/** The row-end buttons: copy the value (and edit it, where editing is offered). Seen on hover and on the selected row. */
export function RowTools(props: { ln: Ln; onEdit?(): void }): ReactElement {
  const button = 'vc-tool vc-muted flex h-5 w-5 items-center justify-center rounded-tiny hover:bg-[var(--vc-head)]'
  return (
    <span className="flex shrink-0 items-start gap-0.5 pt-[1px]">
      <button type="button" className={button} title={t('json.copy_value_hint')} aria-label={t('json.copy_value')} onClick={(event) => { event.stopPropagation(); copyRow(props.ln, 'value') }}><Copy className="h-3.5 w-3.5" /></button>
      {props.onEdit && <button type="button" className={button} title={t('json.edit')} aria-label={t('json.edit')} onClick={(event) => { event.stopPropagation(); props.onEdit!() }}><Pencil className="h-3.5 w-3.5" /></button>}
    </span>
  )
}

export interface MenuItem { label: ReactNode; onClick(): void; hint?: string; testId?: string }
export type MenuAt = { ln: Ln; x: number; y: number; extra: MenuItem[] }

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
    { label: t('json.copy_value'), hint: '⌘C', onClick: () => copyRow(ln, 'value') },
    ...(ln.key !== undefined ? [{ label: t('json.copy_pair'), onClick: () => copyRow(ln, 'pair') }] : []),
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

/** The editor's bottom line: what it shows, the colours' meaning (a compare), and the keys. */
export function StatusBar(props: { children?: ReactNode; diff?: boolean }): ReactElement {
  const keys: Array<[string, string]> = [['↑↓', t('json.hint_select')], ['⌘C', t('json.hint_value')], ['⇧⌘C', t('json.hint_path')], ...(props.diff ? [['F7', t('json.hint_next')] as [string, string]] : []), [t('json.right_click'), t('json.hint_more')]]
  return (
    <div className="vc-head vc-bd vc-muted flex flex-wrap items-center gap-x-4 gap-y-1 border-t px-3 py-1.5 text-[11.5px]" data-testid="json-status">
      {props.children}
      <span className="ml-auto flex flex-wrap items-center gap-x-3">{keys.map(([k, what]) => <span key={k}><kbd className="font-sans font-semibold text-[var(--vc-ink)]">{k}</kbd> {what}</span>)}</span>
    </div>
  )
}
