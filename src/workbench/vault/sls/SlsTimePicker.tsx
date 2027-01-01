// The time picker: a button in the bar opens a small dialog in the middle of the page (the owner's choice over the
// console's drop-down). On top the start and the end, each typed as `2026-11-26 10:28:05`; then
// the presets in two groups (counted back from now, and calendar days) beside a small calendar; at the bottom the
// times used last, 整点对齐, 取消 and 确定. A preset applies at once; 确定 applies a typed or calendar range or a changed
// 整点对齐. Any length, as the console.
import { useRef, useState, type ReactElement } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, Clock, X } from 'lucide-react'

import { useModalFocus } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { useLeave } from '../motion'
import type { SlsTime } from '../opsLocal'
import { o } from '../ops.strings'
import type { OpsKey } from '../ops.strings'
import { BAR, useArrive } from './slsParts'
import { MYT, PRESETS, isRelative, parseStamp, resolveTime, sameTime, wall } from './slsState'

const pad = (n: number): string => String(n).padStart(2, '0')
/** `2026-11-26 00:30:01`, MYT (as every time the page shows, `wall`). */
export const stamp = (seconds: number): string => wall(seconds).toISOString().slice(0, 19).replace('T', ' ')
/** A range as the time button's tooltip says it: `11-28 21:45 – 22:00 MYT (UTC+8)`, the end's date only on another day. */
export function mytRange(from: number, to: number): string {
  const [a, b] = [stamp(from), stamp(to)]
  return `${a.slice(5, 16)} – ${b.slice(a.slice(0, 10) === b.slice(0, 10) ? 11 : 5, 16)} MYT (UTC+8)`
}

/** A choice's name: its preset (`最近 15 分钟`), or its two ends. */
export function timeLabel(time: SlsTime): string {
  if ('from' in time) return `${stamp(time.from)} ~ ${stamp(time.to)}`
  const name = o(`sls.time.p_${time.preset.replace(/-/g, '_')}` as OpsKey)
  return (isRelative(time.preset) ? o('sls.time.last', { what: name }) : name) + (time.align ? ` · ${o('sls.time.align')}` : '')
}
/** The short mark in front of a relative preset (`15min`). */
const mark = (time: SlsTime): string | null => ('from' in time ? null : isRelative(time.preset) ? o(`sls.time.m_${time.preset}` as OpsKey) : null)

const CHIP = 'h-8 rounded-control bg-[var(--pg-ly-well)] px-1 text-[13px] text-foreground transition-colors hover:bg-[var(--pg-ly-accent-soft)] outline-none focus-visible:ring-2 focus-visible:ring-ring/40'
const CHIP_ON = 'bg-primary font-semibold text-primary-foreground hover:bg-primary'

function Calendar(props: { from: Date; to: Date; onPick(from: Date, to: Date): void }): ReactElement {
  const [month, setMonth] = useState(() => new Date(Date.UTC(props.to.getUTCFullYear(), props.to.getUTCMonth(), 1)))
  // Each step to another month fades its days in (two names for one fade: switching restarts it).
  const [steps, setSteps] = useState(0)
  const go = (by: number): void => { setMonth(new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + by, 1))); setSteps((n) => n + 1) }
  // The first click starts a new range, the second ends it.
  const [anchor, setAnchor] = useState<Date | null>(null)
  const first = (month.getUTCDay() + 6) % 7
  const days = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 0)).getUTCDate()
  const day = (n: number): Date => new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), n))
  const key = (d: Date): number => d.getUTCFullYear() * 10_000 + d.getUTCMonth() * 100 + d.getUTCDate()
  const lo = key(props.from)
  const hi = key(props.to)
  const pick = (d: Date): void => {
    if (anchor === null) { setAnchor(d); props.onPick(d, d); return }
    const [a, b] = key(d) < key(anchor) ? [d, anchor] : [anchor, d]
    setAnchor(null)
    props.onPick(a, b)
  }
  const step = 'grid h-7 w-7 place-items-center rounded-control text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground'
  return (
    <div data-testid="sls-time-calendar">
      <div className="mb-1 flex items-center">
        <button type="button" className={step} aria-label={o('sls.time.prev_month')} onClick={() => go(-1)}><ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" /></button>
        <b className="flex-1 text-center text-[13.5px]" data-testid="sls-time-month">{`${month.getUTCFullYear()}-${pad(month.getUTCMonth() + 1)}`}</b>
        <button type="button" className={step} aria-label={o('sls.time.next_month')} onClick={() => go(1)}><ChevronRight className="h-3.5 w-3.5" aria-hidden="true" /></button>
      </div>
      <div className={cn('grid grid-cols-7 gap-1 text-center text-[13px]', steps > 0 && (steps % 2 ? 'pg-route-a' : 'pg-route-b'))} data-testid="sls-time-days">
        {[1, 2, 3, 4, 5, 6, 7].map((n) => <span key={`w${n}`} aria-hidden="true" className="h-6 text-[11.5px] leading-6 text-muted-foreground">{o(`sls.time.wd_${n}` as OpsKey)}</span>)}
        {Array.from({ length: first }, (_, i) => <span key={`b${i}`} />)}
        {Array.from({ length: days }, (_, i) => {
          const d = day(i + 1)
          const k = key(d)
          const inside = k >= lo && k <= hi
          const end = k === lo || k === hi
          return (
            <button key={k} type="button" onClick={() => pick(d)} aria-pressed={inside} aria-label={`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`}
              className={cn('h-8 rounded-control tabular-nums hover:bg-[var(--pg-ly-well)]', inside && 'bg-[var(--pg-ly-accent-soft)]', end && 'bg-primary font-bold text-primary-foreground hover:bg-primary')}>{i + 1}</button>
          )
        })}
      </div>
    </div>
  )
}

/** One end of the range, typed. */
function End(props: { label: string; value: string; bad: boolean; focus?: boolean; testId: string; onChange(text: string): void; onEnter(): void }): ReactElement {
  return (
    <label className={cn('flex h-10 min-w-0 flex-1 items-center gap-2 rounded-control border bg-card px-3 focus-within:border-primary focus-within:ring-2 focus-within:ring-ring/25', props.bad ? 'border-destructive' : 'border-[var(--pg-ly-line)]')}>
      <span className="shrink-0 text-[12px] text-muted-foreground">{props.label}</span>
      <input value={props.value} autoFocus={props.focus} spellCheck={false} aria-invalid={props.bad} data-testid={props.testId} className="min-w-0 flex-1 bg-transparent font-mono text-[14px] font-semibold outline-none"
        onFocus={(event) => event.currentTarget.select()} onChange={(event) => props.onChange(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); props.onEnter() } }} />
    </label>
  )
}

function TimeDialog(props: { time: SlsTime; recent: readonly SlsTime[]; onApply(time: SlsTime): void; onClose(): void; /** Closed, fading out. */ leaving?: boolean }): ReactElement {
  const panel = useRef<HTMLDivElement>(null)
  useModalFocus(panel, props.onClose)
  const now = resolveTime(props.time)
  const [text, setText] = useState({ from: stamp(now.from), to: stamp(now.to) })
  // Typed or picked on the calendar: 确定 applies that range.
  const [edited, setEdited] = useState(false)
  const [align, setAlign] = useState('preset' in props.time && !!props.time.align)
  const from = parseStamp(text.from)
  const to = parseStamp(text.to)
  const badFrom = from === null
  const badTo = to === null || (from !== null && to <= from)
  const range = !badFrom && !badTo ? { from: from!, to: to! } : null
  const badArrive = useArrive(edited && !range)
  const type = (end: 'from' | 'to') => (value: string): void => { setText((current) => ({ ...current, [end]: value })); setEdited(true) }
  const pickDays = (a: Date, b: Date): void => {
    const keep = (day: Date, typed: string, fallback: number): string => {
      const t = wall(parseStamp(typed) ?? fallback)
      return stamp(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), t.getUTCHours(), t.getUTCMinutes(), t.getUTCSeconds()) / 1000 - MYT)
    }
    setText({ from: keep(a, text.from, now.from), to: keep(b, text.to, now.to) })
    setEdited(true)
  }
  const preset = 'preset' in props.time ? props.time.preset : null
  const changedAlign = 'preset' in props.time && isRelative(props.time.preset) && align !== !!props.time.align
  const apply = (): void => {
    if (edited) { if (range) props.onApply(range); return }
    if (changedAlign) props.onApply({ preset: preset!, ...(align ? { align: true } : {}) })
    else props.onClose()
  }
  const at = (seconds: number | null, fallback: number): Date => wall(seconds ?? fallback)
  const chip = (one: (typeof PRESETS)[number]): ReactElement => (
    <button key={one} type="button" className={cn(CHIP, preset === one && !edited && CHIP_ON)} aria-pressed={preset === one && !edited}
      onClick={() => props.onApply({ preset: one, ...(align && isRelative(one) ? { align: true } : {}) })} data-testid={`sls-time-preset-${one}`}>
      {o(`sls.time.p_${one.replace(/-/g, '_')}` as OpsKey)}
    </button>
  )
  return (
    // Leaving: not clicked, focused or typed into (a second Enter must not apply a time again).
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" data-testid="sls-time-panel" inert={props.leaving}>
      <div className={cn('pg-scrim-in fixed inset-0 bg-[var(--pg-scrim)]', props.leaving && 'pg-leave')} onClick={props.onClose} />
      {/* A sheet in the middle of the page: it rises a little and settles, as every centred sheet of Ops; what scrolls
          (on a small window) is inside it, not the sheet that moves. */}
      <div ref={panel} role="dialog" aria-modal="true" aria-label={o('sls.time.title')} className={cn(props.leaving && 'pg-leave', 'pg-ly-sheet pg-sheet-in relative flex max-h-[calc(100vh-32px)] w-[min(760px,calc(100vw-32px))] flex-col overflow-hidden rounded-popup shadow-[var(--pg-shadow-popup)]')}>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-6">
          <div className="flex items-center">
            <b className="text-[17px]">{o('sls.time.title')}</b>
            <button type="button" className="ml-auto grid h-8 w-8 place-items-center rounded-control text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground" aria-label={o('common.cancel')} onClick={props.onClose}><X className="h-5 w-5" aria-hidden="true" /></button>
          </div>
          <div className="flex items-center gap-3">
            <End label={o('sls.time.start')} value={text.from} bad={edited && badFrom} focus testId="sls-time-from" onChange={type('from')} onEnter={apply} />
            <span aria-hidden="true" className="text-[15px] text-muted-foreground">→</span>
            <End label={o('sls.time.end')} value={text.to} bad={edited && badTo} testId="sls-time-to" onChange={type('to')} onEnter={apply} />
          </div>
          {edited && !range && <p role="alert" className={cn('-mt-1.5 text-xs text-destructive', badArrive)} data-testid="sls-time-typed-bad">{o('sls.time.typed_bad')}</p>}
          <div className="grid grid-cols-[minmax(0,1fr)_300px] gap-6 max-sm:grid-cols-1">
            <div className="flex flex-col gap-1.5" role="group" aria-label={o('sls.time.presets')}>
              <span className="text-[12px] font-semibold text-muted-foreground">{o('sls.time.group_last')}</span>
              <div className="grid grid-cols-3 gap-1.5">{PRESETS.filter(isRelative).map(chip)}</div>
              <span className="mt-2 text-[12px] font-semibold text-muted-foreground">{o('sls.time.group_days')}</span>
              <div className="grid grid-cols-3 gap-1.5">{PRESETS.filter((one) => !isRelative(one)).map(chip)}</div>
            </div>
            <Calendar from={at(from, now.from)} to={at(to, now.to)} onPick={pickDays} />
          </div>
          <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--pg-ly-line-soft)] pt-3 text-[12.5px] text-muted-foreground">
            {o('sls.time.recent')}
            {props.recent.length === 0 && <span>{o('sls.time.recent_none')}</span>}
            {props.recent.slice(0, 3).map((one, i) => (
              <button key={i} type="button" className={cn('max-w-[200px] truncate rounded-control bg-[var(--pg-ly-well)] px-2 py-1 text-foreground hover:bg-[var(--pg-ly-accent-soft)]', sameTime(one, props.time) && 'font-semibold')} onClick={() => props.onApply(one)} data-testid="sls-time-recent">{timeLabel(one)}</button>
            ))}
            <label className="ml-2 flex items-center gap-1">
              <input type="checkbox" checked={align} onChange={(event) => setAlign(event.target.checked)} data-testid="sls-time-align" className="h-3.5 w-3.5 accent-[var(--color-primary)]" />{o('sls.time.align')}
            </label>
            <span className="flex-1" />
            <button type="button" className={cn(BAR, 'h-9 px-4 text-[13px]')} onClick={props.onClose}>{o('common.cancel')}</button>
            <button type="button" className={cn(BAR, 'h-9 border-primary bg-primary px-5 text-[13px] text-primary-foreground hover:bg-primary/85')} disabled={edited && !range} onClick={apply} data-testid="sls-time-apply">{o('sls.time.apply')}</button>
          </div>
        </div>
      </div>
    </div>
  )
}

export function SlsTimePicker(props: { time: SlsTime; /** The range last read, exact and in MYT: the button's tooltip. */ range?: string; recent: readonly SlsTime[]; onChange(time: SlsTime): void }): ReactElement {
  const [open, setOpen] = useState(false)
  const { shown, leaving } = useLeave(open)
  const label = mark(props.time)
  return (
    <>
      <button type="button" aria-haspopup="dialog" aria-expanded={open} title={props.range} aria-label={`${o('sls.time.title')} ${timeLabel(props.time)}`} className={cn(BAR, 'h-[28px] max-w-[340px] text-[12px]')} onClick={() => setOpen(true)} data-testid="sls-time">
        <Clock aria-hidden="true" />{label && <span className="rounded-tiny bg-[var(--pg-ly-well)] px-1.5 text-[11px] font-semibold text-muted-foreground">{label}</span>}<span className="truncate" data-testid="sls-time-label">{timeLabel(props.time)}</span><ChevronDown aria-hidden="true" />
      </button>
      {shown && <TimeDialog leaving={leaving} time={props.time} recent={props.recent} onClose={() => setOpen(false)} onApply={(time) => { props.onChange(time); setOpen(false) }} />}
    </>
  )
}
