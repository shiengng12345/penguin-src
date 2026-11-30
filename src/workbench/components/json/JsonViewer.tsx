// Penguin's JSON viewer: one value as an editor's lines (line numbers, folding with a preview, one line per row by
// default, a click opens a long row). Every row copies (row-end button, right-click: key / value / "key": value /
// path; ↑↓ select, ⌘C value, ⇧⌘C path); where the page offers editing, a value is changed in place and handed to
// `onEdit` (the page saves through its own confirmation). Used by Vault's secret and REST response bodies; SLS's
// object view keeps its own drawing (unpacked strings, exact numbers, ⌘F into folds) and takes the copy menu.
import { useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { ChevronsDownUp, ChevronsUpDown, Search, WrapText } from 'lucide-react'

import { cn } from '../../features/workbench/cn'
import { t } from '../../lib/i18n'
import { Code, copyRow, FoldMark, Num, ROW_TEXT, LineMenu, RowTools, scrollToLine, StatusBar, type MenuAt } from './JsonParts'
import { jsonLines, type Json, type Ln, type Step } from './jsonLines'

export const TOOL = 'inline-flex h-8 items-center gap-1.5 rounded-control px-2.5 text-[13px] font-medium transition-colors hover:bg-[var(--pg-ly-well)]'
export const TOOL_ON = 'bg-[var(--pg-ly-accent-soft)] text-[var(--pg-ly-accent-ink)]'

/** The rows shown: every line, less what sits inside a folded block. */
function visible(lines: readonly Ln[], folded: ReadonlySet<number>): number[] {
  const out: number[] = []
  for (let i = 0; i < lines.length; i += 1) {
    out.push(i)
    if (folded.has(i) && lines[i]!.size !== undefined) i += lines[i]!.size! + 1
  }
  return out
}

export function JsonViewer(props: { value: Json; label: string; onEdit?(at: Step[], value: Json): void
  /** Paths changed and not saved yet: their rows are marked. */ edited?: ReadonlySet<string>
  /** Above the lines, inside the editor (where the value comes from). */ head?: ReactNode; /** In the status line. */ status?: ReactNode
  testId?: string; className?: string
  /** Fills the height it is given (a response panel) instead of growing to 70% of the window. */ fill?: boolean }): ReactElement {
  const lines = useMemo(() => jsonLines(props.value), [props.value])
  const [wrap, setWrap] = useState(false)
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set())
  const [folded, setFolded] = useState<ReadonlySet<number>>(new Set())
  const [selected, setSelected] = useState<number | null>(null)
  const [editing, setEditing] = useState<number | null>(null)
  const [menu, setMenu] = useState<MenuAt | null>(null)
  const [find, setFind] = useState('')
  // Another value (a save's new version) fades in, unfolded, nothing selected; the first is simply there.
  const [shownFor, setShownFor] = useState(props.value)
  const [replaced, setReplaced] = useState(false)
  if (shownFor !== props.value) { setShownFor(props.value); setFolded(new Set()); setOpened(new Set()); setSelected(null); setEditing(null); setReplaced(true) }
  const box = useRef<HTMLDivElement>(null)
  const rows = useMemo(() => visible(lines, folded), [lines, folded])
  const query = find.trim()
  const found = useMemo(() => (query === '' ? [] : lines.flatMap((ln, i) => (ln.key?.toLowerCase().includes(query.toLowerCase()) && !ln.close ? [i] : []))), [lines, query])

  const toggleFold = (i: number): void => setFolded((now) => { const next = new Set(now); if (!next.delete(i)) next.add(i); return next })
  const reveal = (i: number): void => {
    // A row inside a folded block opens it.
    setFolded((now) => new Set([...now].filter((f) => !(f < i && i <= f + (lines[f]!.size ?? 0) + 1))))
    setSelected(i)
    requestAnimationFrame(() => scrollToLine(box.current, i, false))
  }
  const editable = (ln: Ln): boolean => props.onEdit !== undefined && !ln.open && !ln.close && ln.path !== ''
  const keys = (event: KeyboardEvent<HTMLDivElement>): void => {
    // A key on a row's own button (copy, edit, fold) is that button's.
    if (event.target !== event.currentTarget && (event.target as Element).closest('button, input')) return
    const at = selected === null ? -1 : rows.indexOf(selected)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const next = rows[Math.max(0, Math.min(rows.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))]
      if (next !== undefined) reveal(next)
    } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c' && selected !== null && !window.getSelection()?.toString()) {
      event.preventDefault()
      copyRow(lines[selected]!, event.shiftKey ? 'path' : 'value')
    } else if (event.key === 'Enter' && selected !== null && editable(lines[selected]!)) {
      setEditing(selected)
    }
  }
  const allFolded = folded.size > 0

  return (
    <div className={cn('flex min-h-0 flex-col gap-2.5', props.className)} data-testid={props.testId}>
      <div className="flex flex-wrap items-center gap-1.5">
        <label className="flex h-8 w-[240px] items-center gap-2 rounded-control border border-input bg-background px-2.5 text-sm focus-within:border-primary max-md:w-[160px]">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input aria-label={t('json.find')} value={find} spellCheck={false} className="min-w-0 flex-1 bg-transparent outline-none"
            onChange={(event) => setFind(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.key !== 'Enter' || found.length === 0) return
              const after = found.find((i) => selected === null || i > selected) ?? found[0]!
              reveal(after)
            }} />
          {query !== '' && <span className="shrink-0 text-[11.5px] tabular-nums text-muted-foreground">{found.length}</span>}
        </label>
        <button type="button" aria-pressed={wrap} className={cn(TOOL, wrap && TOOL_ON)} onClick={() => setWrap(!wrap)}><WrapText className="h-4 w-4" aria-hidden="true" />{t('json.wrap')}</button>
        <button type="button" className={TOOL} onClick={() => setFolded(allFolded ? new Set() : new Set(lines.flatMap((ln, i) => (ln.open && ln.depth === 1 ? [i] : []))))}>
          {allFolded ? <ChevronsUpDown className="h-4 w-4" aria-hidden="true" /> : <ChevronsDownUp className="h-4 w-4" aria-hidden="true" />}{t(allFolded ? 'json.unfold_all' : 'json.fold_all')}
        </button>
      </div>
      <div className={cn('vc-ed flex flex-col overflow-hidden rounded-card border shadow-[var(--pg-ly-shadow)]', props.fill ? 'min-h-0 flex-1' : 'min-h-[320px]')}>
        {props.head && <div className="vc-head vc-bd border-b">{props.head}</div>}
        <div ref={box} role="listbox" aria-label={props.label} tabIndex={0} onKeyDown={keys} data-testid="json-lines" onAnimationEnd={(event) => { if (event.target === event.currentTarget) setReplaced(false) }}
          className={cn(!props.fill && 'max-h-[70vh]', 'min-h-0 flex-1 overflow-y-auto overflow-x-hidden py-1 outline-none', ROW_TEXT, replaced && 'pg-message-in')}>
          {rows.map((i) => {
            const ln = lines[i]!
            const isFolded = folded.has(i) && ln.open !== undefined
            const shown = isFolded ? { ...ln, comma: lines[i + ln.size! + 1]!.comma } : ln
            const rowWrap = wrap || opened.has(i)
            return (
              <div key={i} data-i={i} role="option" aria-selected={selected === i} data-testid="json-row" data-path={ln.path} data-close={ln.close ? 'true' : undefined}
                data-wrap={rowWrap ? 'on' : 'off'} data-found={found.includes(i) ? 'true' : undefined}
                className={cn('vc-row relative flex min-h-[24px] cursor-default items-start gap-1 pr-2', selected === i && 'vc-sel', props.edited?.has(ln.path) && 'vc-chg')}
                onClick={() => { setSelected(i); if (!wrap) setOpened((now) => { const next = new Set(now); if (!next.delete(i)) next.add(i); return next }) }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  setSelected(i)
                  setMenu({ ln, x: event.clientX, y: event.clientY, extra: editable(ln) ? [{ label: t('json.edit'), hint: '↩', onClick: () => setEditing(i) }] : [] })
                }}>
                <Num n={i + 1} /><FoldMark ln={ln} folded={isFolded} onToggle={ln.open ? () => toggleFold(i) : undefined} />
                <Code ln={shown} wrap={rowWrap} folded={isFolded} onUnfold={() => toggleFold(i)} found={query || undefined}
                  editing={editing === i} onCommit={(value) => { setEditing(null); props.onEdit?.(ln.at, value); box.current?.focus() }} onCancel={() => setEditing(null)} />
                {!ln.close && <RowTools ln={ln} onEdit={editable(ln) ? () => setEditing(i) : undefined} />}
              </div>
            )
          })}
        </div>
        <StatusBar>{props.status}</StatusBar>
      </div>
      {menu && <LineMenu at={menu} onClose={() => setMenu(null)} />}
    </div>
  )
}
