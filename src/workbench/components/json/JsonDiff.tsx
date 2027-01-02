// Two JSON values compared in one editor, aligned by key (jsonLines.alignJson), after the owner's references:
// 并排 (SemanticDiff: a block only one side has is deep red / green, the other side a hatched gap of the same height
// with a copy chip; a changed value amber with only its differing characters lit) or 合并 (JSONLint: one JSON, − and
// +). Unchanged stretches fold; 上一处 / 下一处 (F7) and the minimap go from one difference to the next; the breadcrumb
// says where the selected (else the top) line sits. One line per row by default, a click opens a long one.
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, ChevronDown, ChevronRight, ChevronUp, WrapText } from 'lucide-react'

import { getPersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { cn } from '../../features/workbench/cn'
import { t, tn } from '../../lib/i18n'
import { Code, copyRow, FillToggle, findCode, FindBar, FoldMark, Num, ROW_TEXT, LineMenu, lnHit, RowTools, scrollToLine, StatusBar, useFillLook, useFind, useFindKey, type MenuAt, type MenuItem } from './JsonParts'
import { alignJson, changedMark, foldSame, hunkStarts, jsonLines, onlyRuns, pathOf, type Json, type Ln, type Pair, type Side, type Step } from './jsonLines'
import { TOOL, TOOL_ON } from './JsonViewer'

export const MERGED_KEY = 'penguin.json.diff.merged'
/** Narrower than this, two panes are too thin to read: the compare opens merged (the switch still offers 并排). */
const NARROW = 900
const CONTEXT = 3
export type Copied = Array<{ at: Step[]; value: Json }>
const other = (side: Side): Side => (side === 'L' ? 'R' : 'L')
const lineKey = (line: Ln): string => JSON.stringify([line.at, !!line.close])
const lineNumbers = (value: Json): Map<string, number> => new Map(jsonLines(value).map((line, i) => [lineKey(line), i + 1]))

export function JsonDiff(props: { left: Json; right: Json; heads: [ReactNode, ReactNode]; title: ReactNode
  pending?: Partial<Record<Side, ReadonlySet<string>>>
  /** Copy to `to` (the change waits there to be saved). */ onCopyAcross?(to: Side, items: Copied): void
  /** Sides nothing is copied to: they cannot be written where they come from. */ locked?: Partial<Record<Side, boolean>>
  /** A value waiting to be saved, typed again. */ onEdit?(side: Side, at: Step[], value: Json): void
  toolbarEnd?: ReactNode; status?: ReactNode; footer?: ReactNode; /** Bumped: every opened stretch folds again. */ foldAll?: number }): ReactElement {
  const pairs = useMemo(() => alignJson(props.left, props.right, props.pending), [props.left, props.right, props.pending])
  const hunks = useMemo(() => hunkStarts(pairs), [pairs])
  const [merged, setMerged] = useState(() => window.innerWidth < NARROW || getPersistedValue(MERGED_KEY) === 'true')
  const [onlyDiff, setOnlyDiff] = useState(false)
  const [wrap, setWrap] = useState(false)
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set())
  const [openRows, setOpenRows] = useState<ReadonlySet<number>>(new Set())
  const [selected, setSelected] = useState<{ i: number; side: Side } | null>(null)
  const [hunk, setHunk] = useState(-1)
  const [editing, setEditing] = useState<{ i: number; side: Side } | null>(null)
  const [menu, setMenu] = useState<MenuAt | null>(null)
  const [frame, setFrame] = useState({ top: 0, height: 100 })
  const box = useRef<HTMLDivElement>(null)
  const horizontal = useRef<HTMLDivElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(0)
  useEffect(() => { setOpened(new Set()) }, [props.foldAll, onlyDiff])
  // Another set of differences (a copy made, a new read): the counter starts over.
  useEffect(() => { setHunk(-1) }, [hunks.length])
  const stretches = useMemo(() => foldSame(pairs, onlyDiff ? 0 : CONTEXT, opened), [pairs, onlyDiff, opened])
  const find = useFind()
  const findInput = useRef<HTMLInputElement>(null)
  useFindKey(findInput)
  const { query } = find
  const matches = useMemo(() => pairs.map((pair) => ({
    L: query !== '' && pair.L ? findCode(pair.L, query) : undefined,
    R: query !== '' && pair.R && (!merged || pair.kind !== 'same') ? findCode(pair.R, query) : undefined,
  })), [merged, pairs, query])
  const found = useMemo(() => matches.flatMap((pair, i) => (['L', 'R'] as const).flatMap((side) => {
    const one = pair[side]
    return one ? one.map((_, occurrence) => ({ i, side, occurrence })) : []
  })), [matches])
  const foundAt = Math.min(find.at, Math.max(0, found.length - 1))
  const current = found[foundAt]
  const segs = useMemo(() => {
    if (found.length === 0) return stretches
    const matchingRows = new Set(found.map(({ i }) => i))
    const visible = new Set(opened)
    for (const stretch of stretches) {
      if (!('gap' in stretch)) continue
      for (let i = stretch.from; i < stretch.from + stretch.gap; i += 1) {
        if (matchingRows.has(i)) { visible.add(stretch.from); break }
      }
    }
    return foldSame(pairs, onlyDiff ? 0 : CONTEXT, visible)
  }, [found, stretches, opened, pairs, onlyDiff])
  // The semantic diff may display keys in a different order from the source on one side.
  const nums = useMemo(() => {
    const left = lineNumbers(props.left)
    const right = lineNumbers(props.right)
    return pairs.map((p) => ({
      ln: p.L ? left.get(lineKey(p.L)) ?? '' as const : '' as const,
      rn: p.R ? right.get(lineKey(p.R)) ?? '' as const : '' as const,
    }))
  }, [pairs, props.left, props.right])

  // One vertical grid keeps each pair level. One horizontal position moves every unwrapped row by the same amount (the
  // list's --vc-x, json.css), so neighbouring rows stay lined up whatever their length.
  useEffect(() => {
    const viewport = box.current
    const bar = horizontal.current
    if (!viewport || !bar || merged) return
    const cells = [...viewport.querySelectorAll<HTMLElement>('[data-scroll-code]')]
    const sync = (): void => { viewport.style.setProperty('--vc-x', String(bar.scrollLeft)) }
    const measure = (): void => {
      // The widest row's text (its inner span is as wide as the text; a value being typed has none).
      const extra = cells.reduce((max, cell) => Math.max(max, (cell.querySelector<HTMLElement>(':scope > .vc-x')?.offsetWidth ?? cell.scrollWidth) - cell.clientWidth), 0)
      if (track.current) track.current.style.width = `calc(100% + ${extra}px)`
      setOverflow(extra)
      sync()
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    bar.addEventListener('scroll', sync)
    return () => { observer.disconnect(); bar.removeEventListener('scroll', sync) }
  }, [merged, segs, wrap, openRows, editing])

  const show = (i: number, side?: Side): void => {
    const gap = segs.find((s) => 'gap' in s && s.from <= i && i < s.from + s.gap)
    if (gap && 'gap' in gap) setOpened((now) => new Set([...now, gap.from]))
    const p = pairs[i]!
    setSelected({ i, side: side && p[side] ? side : p.L ? 'L' : 'R' })
    requestAnimationFrame(() => scrollToLine(box.current, i, true))
  }
  const goHunk = (n: number): void => {
    if (hunks.length === 0) return
    const next = Math.max(0, Math.min(hunks.length - 1, n))
    setHunk(next)
    show(hunks[next]!)
  }
  const chooseMerged = (on: boolean): void => { setMerged(on); setPersistedValue(MERGED_KEY, String(on)) }
  const [hatch, setHatch] = useFillLook()
  // The current match to the list's middle when it is out of sight (the list only: the page does not move). Merged, a
  // changed pair is two rows and an opened one is several lines tall: the match, not its row's top, is what is shown.
  const centreMatch = (): void => {
    const list = box.current
    const mark = list?.querySelector<HTMLElement>('[data-diff-match="current"]')
    if (!list || !mark) return
    const m = mark.getBoundingClientRect()
    const b = list.getBoundingClientRect()
    if (m.top < b.top || m.bottom > b.bottom) list.scrollTop += m.top - b.top - list.clientHeight / 2 + m.height / 2
  }
  const opening = useRef(false)
  useEffect(() => {
    if (!current) return
    // The search moved: its row is the selected one (the breadcrumb, ⌘C and the arrows go on from there).
    setSelected({ i: current.i, side: current.side })
    scrollToLine(box.current, current.i, true)
    centreMatch()
    const mark = box.current?.querySelector<HTMLElement>('[data-diff-match="current"]')
    const code = mark?.closest<HTMLElement>('[data-code]')
    if (!mark || !code) return
    const rect = mark.getBoundingClientRect()
    const line = code.getBoundingClientRect()
    // Merged, a long line is cut short: its row opens, as a click opens it, so the match is seen.
    if (!code.hasAttribute('data-scroll-code')) {
      if (rect.right > line.right) { opening.current = true; setOpenRows((now) => new Set(now).add(current.i)) }
      return
    }
    const bar = horizontal.current
    if (bar && (rect.left < line.left || rect.right > line.right)) bar.scrollLeft += rect.left - line.left - code.clientWidth / 3
  }, [current, find.n])
  // The row the search opened wraps now: its match may have moved down out of sight.
  useEffect(() => { if (opening.current) { opening.current = false; centreMatch() } }, [openRows])

  // The rows the arrows walk: one per pair side by side, one per drawn line merged.
  const slots = useMemo(() => segs.flatMap((s) => {
    if (!('pair' in s)) return []
    const p = s.pair
    if (!merged) return [{ i: s.index, side: (p.L ? 'L' : 'R') as Side }]
    return p.kind === 'diff' ? [{ i: s.index, side: 'L' as Side }, { i: s.index, side: 'R' as Side }] : [{ i: s.index, side: (p.kind === 'right' ? 'R' : 'L') as Side }]
  }), [segs, merged])
  const lineOf = (sel: { i: number; side: Side } | null): Ln | undefined => (sel ? pairs[sel.i]![sel.side] ?? pairs[sel.i]![other(sel.side)] : undefined)
  const keys = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'F7') { event.preventDefault(); goHunk(hunk + (event.shiftKey ? -1 : 1)); return }
    if (event.target !== event.currentTarget && (event.target as Element).closest('button, input')) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const at = selected ? slots.findIndex((s) => s.i === selected.i && (!merged || s.side === selected.side)) : -1
      const next = slots[Math.max(0, Math.min(slots.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))]
      if (next) show(next.i, merged ? next.side : selected?.side)
      return
    }
    const ln = lineOf(selected)
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c' && ln && !window.getSelection()?.toString()) {
      event.preventDefault()
      copyRow(ln, event.shiftKey ? 'path' : 'value')
    }
  }
  const scrolled = (): void => {
    const el = box.current
    if (!el || el.scrollHeight === 0) return
    setFrame({ top: (el.scrollTop / el.scrollHeight) * 100, height: Math.min(100, (el.clientHeight / el.scrollHeight) * 100) })
  }

  // ── what a line offers ──
  const copies = (to: Side): boolean => props.onCopyAcross !== undefined && props.locked?.[to] !== true
  const editable = (p: Pair, side: Side): boolean => !!props.onEdit && p.pending === side && !!p[side] && !p[side]!.open && !p[side]!.close
  const menuFor = (p: Pair, side: Side, i: number, x: number, y: number): void => {
    const ln = p[side]
    if (!ln) return
    const extra: MenuItem[] = []
    const to = other(side)
    if (copies(to) && p.kind !== 'same' && !ln.close) {
      extra.push({ label: t(to === 'R' ? 'json.copy_to_right' : 'json.copy_to_left'), onClick: () => props.onCopyAcross!(to, [{ at: ln.at, value: ln.node }]) })
    }
    if (editable(p, side)) extra.push({ label: t('json.edit'), hint: '↩', onClick: () => setEditing({ i, side }) })
    setSelected({ i, side })
    setMenu({ ln, x, y, extra })
  }
  const runs = useMemo(() => new Map([...onlyRuns(pairs, 'L'), ...onlyRuns(pairs, 'R')].map((run) => [run.start, run])), [pairs])
  const tone = (p: Pair, side: Side): string | undefined => (p.pending === side ? 'vc-pend' : p.kind === 'left' && side === 'L' ? 'vc-del' : p.kind === 'right' && side === 'R' ? 'vc-add' : p.kind === 'diff' ? 'vc-chg' : undefined)
  const isFirstPending = (i: number, side: Side): boolean => pairs[i]!.pending === side && pairs[i - 1]?.pending !== side

  const line = (p: Pair, i: number, side: Side, cls: string | undefined, testId: string, extra?: ReactNode, markCls?: string, tail?: ReactNode): ReactElement => {
    const ln = p[side]!
    const rowWrap = wrap || openRows.has(i)
    const activeMatch = current?.i === i && current.side === side ? current.occurrence : -1
    const on = selected?.i === i && selected.side === side
    return (
      <div data-i={i} data-testid={testId} data-path={ln.path} data-close={ln.close ? 'true' : undefined} data-wrap={rowWrap ? 'on' : 'off'} role="option" aria-selected={on}
        className={cn('vc-row relative flex min-h-[24px] min-w-0 cursor-default items-start gap-1 pr-1.5', cls, on && 'vc-sel')}
        onClick={() => { setSelected({ i, side }); if (!wrap) setOpenRows((now) => { const next = new Set(now); if (!next.delete(i)) next.add(i); return next }) }}
        onContextMenu={(event) => { event.preventDefault(); menuFor(p, side, i, event.clientX, event.clientY) }}>
        {extra}
        <FoldMark ln={ln} folded={false} />
        <Code ln={ln} wrap={rowWrap} mark={changedMark(p, side)} markCls={markCls}
          matches={matches[i]?.[side]} activeMatch={activeMatch} scrollCode={!merged}
          editing={editing?.i === i && editing.side === side} onCommit={(value) => { setEditing(null); props.onEdit?.(side, ln.at, value); box.current?.focus() }} onCancel={() => setEditing(null)} />
        {isFirstPending(i, side) && <span className="shrink-0 rounded-tiny bg-[var(--vc-add-bar)] px-1.5 font-sans text-[11px] font-semibold leading-5 text-white">{t('json.unsaved')}</span>}
        {tail}
        {!ln.close && <RowTools ln={ln} onEdit={editable(p, side) ? () => setEditing({ i, side }) : undefined} />}
      </div>
    )
  }
  const chip = (missing: Side, run: { length: number; items: Copied }, place: string): ReactElement => (
    <button type="button" onClick={(event) => { event.stopPropagation(); props.onCopyAcross!(missing, run.items) }}
      className={cn(place, 'inline-flex h-[22px] shrink-0 items-center gap-1.5 rounded-control bg-primary px-2.5 font-sans text-xs font-medium text-primary-foreground shadow-[var(--pg-ly-shadow-pop)]')}>
      {missing === 'R' ? <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" /> : <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />}
      {t(missing === 'R' ? 'json.copy_right' : 'json.copy_left')}<span className="opacity-75">{tn('json.lines', run.length)}</span>
    </button>
  )
  const gapCell = (i: number, missing: Side): ReactElement => {
    const run = copies(missing) ? runs.get(i) : undefined
    return (
      <div className={cn(hatch ? 'vc-hatch' : 'vc-blank', 'relative h-full min-h-[24px]')} data-testid={`diff-gap-${missing}`} data-i={i}>
        {run && chip(missing, run, 'absolute left-3 top-px z-10')}
      </div>
    )
  }
  const gapLine = (s: { gap: number; from: number }, key: string): ReactElement => (
    <button key={key} type="button" onClick={() => setOpened((now) => new Set([...now, s.from]))}
      className={cn('vc-head vc-bd vc-muted flex h-7 w-full items-center justify-center gap-1.5 border-y font-sans text-[12px] hover:text-[var(--vc-ink)]', !merged && 'col-span-2')}>
      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />{t('json.expand_same', { n: s.gap })}
    </button>
  )

  // ── breadcrumb: where the selected line sits, else the top one ──
  const crumb = (side: Side): ReactElement => {
    const at = selected?.i ?? 0
    let ln: Ln | undefined
    for (let i = at; i >= 0 && !ln; i -= 1) ln = pairs[i]?.[side]
    const steps = ln?.at ?? []
    const start = [...hunks].reverse().find((h) => h <= at)
    const inHunk = start !== undefined && pairs.slice(start, at + 1).every((p) => p.kind === pairs[start]!.kind && p.kind !== 'same')
    let count = 0
    if (inHunk) for (let i = start; i < pairs.length && pairs[i]!.kind === pairs[start]!.kind; i += 1) if (pairs[i]![side]) count += 1
    const sign = side === 'L' ? '-' : '+'
    // A side with no line where the difference starts gives its line before it, as a diff does (-47,0: none, after 47).
    let from = 0
    for (let i = inHunk ? start : -1; i >= 0 && from === 0; i -= 1) from = (side === 'L' ? nums[i]!.ln : nums[i]!.rn) || 0
    const jump = (k: number): void => {
      const path = pathOf(steps.slice(0, k + 1))
      const i = pairs.findIndex((p) => p[side]?.path === path && !p[side]!.close)
      if (i >= 0) show(i, side)
    }
    return (
      <span className="flex min-h-[26px] min-w-0 flex-wrap items-center gap-x-0.5 px-2.5 py-1 font-mono text-[12px]" data-testid={`diff-crumb-${side}`}>
        {inHunk && <strong className={cn('mr-1.5 tabular-nums', side === 'L' ? 'vc-legend-del' : 'vc-legend-add')}>{sign}{from},{count}</strong>}
        {steps.map((step, k) => (
          <Fragment key={k}>{k > 0 && <ChevronRight className="vc-muted h-3 w-3" aria-hidden="true" />}
            <button type="button" onClick={() => jump(k)} className={cn('rounded-tiny px-1 hover:bg-[var(--vc-head)]', k === steps.length - 1 ? 'font-semibold' : 'vc-muted')}>{typeof step === 'number' ? `[${step}]` : step}</button>
          </Fragment>
        ))}
      </span>
    )
  }

  const mergedRow = (p: Pair, i: number, sign: ' ' | '−' | '+', key: string): ReactElement => {
    const side: Side = sign === '+' ? 'R' : 'L'
    const cls = sign === '−' ? 'vc-del vc-red' : sign === '+' ? 'vc-add vc-green' : p.pending ? 'vc-pend' : undefined
    const n = nums[i]!
    const run = sign !== ' ' && p.kind !== 'diff' && copies(other(side)) ? runs.get(i) : undefined
    const tail = run ? chip(other(side), run, '') : undefined
    return (
      <div key={key} data-testid="diff-merged" data-path={p.path} data-sign={sign}>
        {line(p, i, p[side] ? side : other(side), cls, `diff-${side}`, <><Num n={sign === '+' ? '' : n.ln} /><Num n={sign === '−' ? '' : n.rn} /><span className="w-4 shrink-0 select-none text-center font-bold" aria-hidden="true">{sign}</span></>, sign === '−' ? 'vc-mark-del' : 'vc-mark-add', tail)}
      </div>
    )
  }
  const color = (p: Pair): string => (p.kind === 'left' ? 'var(--vc-del-bar)' : p.kind === 'right' || p.pending ? 'var(--vc-add-bar)' : 'var(--vc-chg-mark)')
  const seg = (items: Array<[boolean, string]>): ReactElement => (
    <span role="radiogroup" aria-label={t('json.view')} className="mr-1 inline-flex h-8 items-center rounded-control bg-[var(--pg-ly-well)] p-[3px]">
      {items.map(([on, text], i) => <button key={i} type="button" role="radio" aria-checked={on} onClick={() => chooseMerged(i === 1)}
        className={cn('h-full whitespace-nowrap rounded-control px-3 text-[13px] font-medium', on ? 'bg-card text-foreground shadow-[var(--pg-ly-shadow)]' : 'text-muted-foreground')}>{text}</button>)}
    </span>
  )

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col gap-3" data-testid="json-diff" data-mode={merged ? 'merged' : 'side'} data-find-scope="">
      {/* Not pinned: the compare below fills the page, so the page does not scroll and the toolbar stays in view. In a
          window too short even for that, it scrolls with the page instead of covering the compare's headings. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="text-[16px] font-semibold">{props.title}</h2>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5" data-testid="compare-toolbar">
          {seg([[!merged, t('json.side')], [merged, t('json.merged')]])}
          {!merged && <FillToggle hatch={hatch} onChange={setHatch} className="h-8 text-[13px]" />}
          <button type="button" aria-pressed={onlyDiff} className={cn(TOOL, onlyDiff && TOOL_ON)} onClick={() => setOnlyDiff(!onlyDiff)}>{t('json.only_diff')}</button>
          <button type="button" aria-pressed={wrap} className={cn(TOOL, wrap && TOOL_ON)} onClick={() => setWrap(!wrap)}><WrapText className="h-4 w-4" aria-hidden="true" />{t('json.wrap')}</button>
          <span className="ml-1 flex items-center gap-0.5 text-[13px] text-muted-foreground">
            <button type="button" title={t('json.prev')} aria-label={t('json.prev')} disabled={hunks.length === 0} className={cn(TOOL, 'px-1.5')} onClick={() => goHunk(hunk - 1)}><ChevronUp className="h-4 w-4" /></button>
            <span className="whitespace-nowrap tabular-nums" data-testid="diff-counter">{hunks.length === 0 ? t('json.none') : t('json.nth', { n: hunk + 1, total: hunks.length })}</span>
            <button type="button" title={t('json.next')} aria-label={t('json.next')} disabled={hunks.length === 0} className={cn(TOOL, 'px-1.5')} onClick={() => goHunk(hunk + 1)}><ChevronDown className="h-4 w-4" /></button>
          </span>
          <FindBar className="ml-auto" query={query} at={foundAt} total={found.length} onStep={(by) => find.step(by, found.length)}
            hit={(at) => { const { i, side } = found[at]!; return { ...lnHit(pairs[i]![side]!), at: side === 'L' ? nums[i]!.ln : nums[i]!.rn, lead: t(side === 'L' ? 'find.left' : 'find.right') } }}
            inputRef={findInput} onType={find.type} />
          <span className="relative flex items-center gap-1">{props.toolbarEnd}</span>
        </div>
      </div>
      {/* As tall as the page leaves it (the toolbar may take two or three rows), at least 300 px: the page does not
          scroll in any window the app allows (900 x 600 and up), nor at 728 x 600. */}
      <div className="vc-ed flex min-h-[300px] flex-1 flex-col overflow-hidden rounded-card border shadow-[var(--pg-ly-shadow)]" data-testid="compare-card">
        <div className={cn('vc-head vc-bd border-b pr-4', merged ? 'flex flex-col divide-y divide-[var(--vc-line)]' : 'grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] divide-x divide-[var(--vc-line)]')}>{props.heads[0]}{props.heads[1]}</div>
        <div className={cn('vc-bd grid border-b pr-4', merged ? 'grid-cols-1' : 'grid-cols-[minmax(0,1fr)_minmax(0,1fr)] divide-x divide-[var(--vc-line)]')} data-testid="sticky-crumbs">
          {merged ? crumb(selected?.side ?? 'L') : <>{crumb('L')}{crumb('R')}</>}
        </div>
        <div className="flex min-h-0 flex-1">
          <div ref={box} role="listbox" aria-label={t('json.lines_label')} tabIndex={0} onKeyDown={keys} onScroll={scrolled} data-testid="diff-lines"
            onWheel={(event) => { if (horizontal.current && event.deltaX) horizontal.current.scrollLeft += event.deltaX }}
            className={cn('relative min-w-0 flex-1 overflow-y-auto overflow-x-hidden outline-none', ROW_TEXT)}>
            {merged ? (
              <div className="py-1">
                {segs.map((s, k) => {
                  if (!('pair' in s)) return gapLine(s, `g${k}`)
                  const p = s.pair
                  if (p.kind === 'same') return mergedRow(p, s.index, ' ', `${k}`)
                  if (p.kind === 'left') return mergedRow(p, s.index, '−', `${k}`)
                  if (p.kind === 'right') return mergedRow(p, s.index, '+', `${k}`)
                  return <Fragment key={k}>{mergedRow(p, s.index, '−', `${k}l`)}{mergedRow(p, s.index, '+', `${k}r`)}</Fragment>
                })}
              </div>
            ) : (
              <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] py-1">
                {segs.map((s, k) => {
                  if (!('pair' in s)) return gapLine(s, `g${k}`)
                  const p = s.pair
                  const n = nums[s.index]!
                  const cell = (side: Side): ReactElement => (p[side] ? line(p, s.index, side, tone(p, side), `diff-${side}`, <Num n={side === 'L' ? n.ln : n.rn} />) : gapCell(s.index, side))
                  return <Fragment key={k}><div className="vc-bd min-w-0 border-r">{cell('L')}</div><div className="min-w-0">{cell('R')}</div></Fragment>
                })}
              </div>
            )}
          </div>
          <div className="vc-head vc-bd relative w-4 shrink-0 border-l" title={t('json.minimap')} data-testid="minimap">
            {hunks.map((start, n) => {
              let end = start
              while (end + 1 < pairs.length && pairs[end + 1]!.kind === pairs[start]!.kind && pairs[end + 1]!.pending === pairs[start]!.pending && !hunks.includes(end + 1)) end += 1
              return <button key={start} type="button" aria-label={t('json.jump', { n: n + 1 })} onClick={() => goHunk(n)} className="absolute inset-x-[3px] min-h-[3px]"
                style={{ top: `${(start / pairs.length) * 100}%`, height: `${((end - start + 1) / pairs.length) * 100}%`, background: color(pairs[start]!) }} />
            })}
            <div className="pointer-events-none absolute inset-x-0 border-y border-[var(--vc-num)] bg-[color-mix(in_oklab,var(--vc-ink)_10%,transparent)]" style={{ top: `${frame.top}%`, height: `${frame.height}%` }} />
          </div>
        </div>
        {!merged && <div ref={horizontal} className={cn('vc-head', overflow === 0 ? 'h-0 overflow-hidden' : 'overflow-x-scroll')}
          role="region" aria-label={t('json.horizontal_scroll')} tabIndex={overflow ? 0 : -1} data-testid="compare-horizontal-scroll">
          <div ref={track} className={overflow ? 'h-px' : 'h-0'} />
        </div>}
        {props.footer}
        <StatusBar diff>
          {props.status && <span>{props.status}</span>}
          <span className="vc-legend-del">■ {t('json.legend_left')}</span><span className="vc-legend-add">■ {t('json.legend_right')}</span><span className="vc-legend-chg">■ {t('json.legend_changed')}</span>
        </StatusBar>
      </div>
      {menu && <LineMenu at={menu} onClose={() => setMenu(null)} />}
    </div>
  )
}
