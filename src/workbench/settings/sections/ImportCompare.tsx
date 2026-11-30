// 导入全部设置, compared: each thing of the file next to the same thing here; the owner clicks the side to keep.
// Rust works out the items and builds the import from the picks (src-tauri/src/settings_compare.rs).
import { useState, type ReactElement } from 'react'

import { ROW_BUTTON, Segmented } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { tOr } from '../../lib/i18n'
import { s } from '../settings.strings'
import { defaultSide, EXPORT_AREAS, type CompareItem, type CompareLine, type CompareSide } from '../settingsTransfer'

type Filter = 'todo' | 'all' | 'same'
const SHOWN_LINES = 8

/** What the import will do with the picks, counted the way the page says it. */
export function pickSummary(items: readonly CompareItem[], picks: Readonly<Record<string, CompareSide>>): { change: number; add: number; remove: number; keep: number } {
  const sum = { change: 0, add: 0, remove: 0, keep: 0 }
  for (const item of items.filter((i) => i.state !== 'same')) {
    const side = picks[item.id] ?? defaultSide(item)
    if (side === 'here') sum.keep += 1
    else if (item.state === 'differs') sum.change += 1
    else if (item.state === 'onlyFile') sum.add += 1
    else sum.remove += 1
  }
  return sum
}

// A bot (`bot:<id>`) is named by its name (Rust's label); a message template says it is one.
const itemLabel = (item: CompareItem): string => (item.id.startsWith('botTemplate:') ? s('data.cmp.template', { name: item.label }) : tOr(`settingsPage.data.cmp.item.${item.id}`, item.label))
const fieldWord = (key: string): string => tOr(`settingsPage.data.cmp.field.${key}`, key)

function Side(props: { item: CompareItem; side: CompareSide; picked: boolean; other: CompareLine[] | null; open: boolean; onPick(): void }): ReactElement {
  const { item, side } = props
  const lines = item[side]
  const label = itemLabel(item)
  const aria = s(side === 'here' ? 'data.cmp.pick_here' : 'data.cmp.pick_file', { label })
  const base = 'relative flex min-h-[64px] flex-col gap-0.5 rounded-control border-[1.5px] px-3 py-2 text-left transition-[border-color,opacity,background-color] duration-150'
  const state = props.picked ? 'border-primary bg-[var(--pg-ly-accent-soft)]' : 'border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-sheet)] opacity-55 hover:opacity-90'
  const dot = <span aria-hidden="true" className={cn('absolute right-2.5 top-2.5 grid h-4 w-4 place-items-center rounded-round border-[1.5px]', props.picked ? 'border-primary' : 'border-[var(--pg-ly-line)]')}>{props.picked && <span className="h-2 w-2 rounded-round bg-primary" />}</span>
  if (!lines) {
    return (
      <button type="button" role="radio" aria-checked={props.picked} aria-label={aria} onClick={props.onPick} data-testid={`cmp-${side}-${item.id}`}
        className={cn(base, state, 'items-center justify-center border-dashed text-xs text-muted-foreground')}>
        {dot}{s(side === 'here' ? 'data.cmp.none_here' : 'data.cmp.none_file')}
      </button>
    )
  }
  const shown = props.open ? lines : lines.slice(0, SHOWN_LINES)
  const differs = (line: CompareLine): boolean => item.state === 'differs' && !props.other?.some((o) => o.key === line.key && o.text === line.text)
  return (
    <button type="button" role="radio" aria-checked={props.picked} aria-label={aria} onClick={props.onPick} data-testid={`cmp-${side}-${item.id}`} className={cn(base, state)}>
      {dot}
      <span className="flex items-center gap-1.5 pr-6 text-[13px] font-semibold">{label}<StateTag item={item} /></span>
      {shown.length === 0 && <span className="text-xs text-muted-foreground">{s('data.cmp.empty_side')}</span>}
      {shown.map((line, i) => (
        <span key={`${line.key}\u0000${i}`} className="flex min-w-0 gap-2 font-mono text-[11.5px] leading-[1.55]">
          <span className="shrink-0 text-muted-foreground">{fieldWord(line.key)}</span>
          <span className={cn('min-w-0 break-all', differs(line) && 'rounded-tiny bg-[var(--pg-ly-warn-soft)] px-1 text-foreground ring-1 ring-[var(--pg-ly-warn-ink)]/30')}>{line.text}</span>
        </span>
      ))}
    </button>
  )
}

function StateTag(props: { item: CompareItem }): ReactElement {
  const tone = { same: 'bg-[var(--pg-ly-ok-soft)] text-[var(--pg-ly-ok-ink)]', differs: 'bg-[var(--pg-ly-warn-soft)] text-[var(--pg-ly-warn-ink)]', onlyHere: 'bg-[var(--pg-ly-bad-soft)] text-destructive', onlyFile: 'bg-[var(--pg-ly-info-soft)] text-[var(--pg-ly-info)]' }[props.item.state]
  return <span className={cn('rounded-tiny px-1.5 text-[10.5px] font-semibold', tone)}>{s(`data.cmp.state_${props.item.state}`)}</span>
}

export function ImportCompare(props: { items: readonly CompareItem[]; picks: Readonly<Record<string, CompareSide>>; onPick(id: string, side: CompareSide): void; onPickAll(side: CompareSide): void }): ReactElement {
  const todo = props.items.filter((item) => item.state !== 'same')
  const [filter, setFilter] = useState<Filter>(todo.length > 0 ? 'todo' : 'all')
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const shown = props.items.filter((item) => filter === 'all' || (filter === 'same') === (item.state === 'same'))
  const areas = [...EXPORT_AREAS, 'other'].filter((area) => shown.some((item) => (EXPORT_AREAS.includes(item.area as never) ? item.area : 'other') === area))
  const sideOf = (item: CompareItem): CompareSide => props.picks[item.id] ?? defaultSide(item)
  return (
    <div className="flex flex-col gap-3" data-testid="settings-import-compare">
      <p className="text-xs text-muted-foreground">{s('data.cmp.sub')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Segmented<Filter> label={s('data.cmp.title')} value={filter} onChange={setFilter} testId="settings-import-compare-filter" options={[
          { value: 'todo', label: s('data.cmp.filter_todo', { count: todo.length }) },
          { value: 'all', label: s('data.cmp.filter_all', { count: props.items.length }) },
          { value: 'same', label: s('data.cmp.filter_same', { count: props.items.length - todo.length }) },
        ]} />
        {todo.length > 0 && (
          <span className="ml-auto flex gap-1.5">
            <button type="button" className={ROW_BUTTON} onClick={() => props.onPickAll('here')} data-testid="settings-import-all-here">{s('data.cmp.all_here')}</button>
            <button type="button" className={ROW_BUTTON} onClick={() => props.onPickAll('file')} data-testid="settings-import-all-file">{s('data.cmp.all_file')}</button>
          </span>
        )}
      </div>
      {shown.some((item) => item.state !== 'same') && (
        <div className="grid grid-cols-2 gap-2.5 px-0.5 text-xs font-semibold text-muted-foreground"><span>{s('data.cmp.col_here')}</span><span>{s('data.cmp.col_file')}</span></div>
      )}
      {areas.map((area) => (
        <section key={area} className="flex flex-col gap-2" aria-label={tOr(`settingsPage.data.choice.${area}`, area)}>
          <h4 className="text-[12.5px] font-bold">{tOr(`settingsPage.data.choice.${area}`, area)}</h4>
          {shown.filter((item) => (EXPORT_AREAS.includes(item.area as never) ? item.area : 'other') === area).map((item) => {
            if (item.state === 'same') {
              return <div key={item.id} className="flex items-center gap-2 rounded-control border border-dashed border-[var(--pg-ly-line-soft)] px-3 py-1.5 text-xs text-muted-foreground" data-testid={`cmp-same-${item.id}`}><StateTag item={item} />{s('data.cmp.same_row', { label: itemLabel(item) })}</div>
            }
            const longest = Math.max(item.here?.length ?? 0, item.file?.length ?? 0)
            const isOpen = open.has(item.id)
            return (
              <div key={item.id} className="flex flex-col gap-1">
                <div role="radiogroup" aria-label={itemLabel(item)} className="grid grid-cols-2 items-stretch gap-2.5">
                  {(['here', 'file'] as const).map((side) => (
                    <Side key={side} item={item} side={side} picked={sideOf(item) === side} other={item[side === 'here' ? 'file' : 'here']} open={isOpen} onPick={() => props.onPick(item.id, side)} />
                  ))}
                </div>
                {longest > SHOWN_LINES && (
                  <button type="button" className="self-start text-xs text-muted-foreground underline-offset-2 hover:underline" onClick={() => setOpen((now) => {
                    const next = new Set(now)
                    if (next.has(item.id)) next.delete(item.id); else next.add(item.id)
                    return next
                  })}>{isOpen ? s('data.cmp.less') : s('data.cmp.more', { count: longest - SHOWN_LINES })}</button>
                )}
              </div>
            )
          })}
        </section>
      ))}
    </div>
  )
}
