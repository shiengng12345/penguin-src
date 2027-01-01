// The 原因 a change through the platform carries (PLAN D11), as one quiet line (owner 2026-12-26, direction A): the
// label, the field with its count at the right edge, and a grey line that says it goes through the platform and how
// long it must be; a reason too short only adds an amber ending. Shown only where Rust's answer for the place says the
// change goes through the platform, which keeps the reason in its audit log. Rust checks the reason when it is sent
// (REASON_REQUIRED, REASON_HAS_SECRET) and nothing is sent without a good one; the count and the line only help while
// typing, with Rust's limits. Also the platform's answer per target, from Rust's list.
import { useEffect, useId, useLayoutEffect, useRef, type ReactElement } from 'react'

import { Beacon } from '../components/page'
import { cn } from '../features/workbench/cn'
import { getLanguage, tx } from '../lib/i18n'
import { useEntrance } from './motion'
import { errorCode, errorText, isOpsError, type Place } from './opsApi'
import { o } from './ops.strings'
import { ArrivingProblem } from './parts'

/** Rust's refusal of the reason itself: said at the field, not as a problem of the change. */
export const reasonRefused = (error: unknown): boolean => errorCode(error)?.startsWith('REASON_') === true

/** Rust's answer whose next press sends the change again as it was first sent (`details.resendsFirst`: the platform's
 *  answer is not known yet): the first reason, which is what goes (`details.reason`); null for any other answer. The
 *  page holds it in the field, read only, until an answer is known. */
export function firstReason(error: unknown): string | null {
  const details = isOpsError(error) ? (error.details as { resendsFirst?: unknown; reason?: unknown } | undefined) : undefined
  return details?.resendsFirst === true && typeof details.reason === 'string' ? details.reason : null
}

/** Rust's REASON_REQUIRED for a reason too short (`details: { min, length }`): its count and the least it needs; null
 *  for any other answer. */
function tooShort(error: unknown): { min: number; length: number } | null {
  const details = errorCode(error) === 'REASON_REQUIRED' ? (error as { details?: { min?: unknown; length?: unknown } }).details : undefined
  return typeof details?.min === 'number' && typeof details.length === 'number' && details.length < details.min ? { min: details.min, length: details.length } : null
}

/** Whether `next` is `before` with characters put in at one place (typed or pasted, nothing taken away): such words
 *  take no fewer lines. */
function added(before: string, next: string): boolean {
  if (next.length < before.length) return false
  let same = 0
  while (same < before.length && before[same] === next[same]) same += 1
  return next.endsWith(before.slice(same))
}

/** The field as tall as its words up to `cap` (its three lines, then it scrolls): measured from no height when `again`,
 *  else only grown, when its words no longer fit. One read of what they need; a write only when the height changes, so
 *  none while it scrolls at its cap. */
function fit(text: HTMLTextAreaElement, again: boolean, cap: number): void {
  if (again) text.style.height = 'auto'
  else if (text.scrollHeight <= text.clientHeight) return
  const height = `${Math.min(text.scrollHeight, cap)}px` // i18n-ignore: a CSS length
  if (text.style.height !== height) text.style.height = height
}

/**
 * The quiet line, in parts the page lays out as its frame wants (the page's box around label and input carries
 * `testId`): `label`, `input` (the field and its count at the right edge) and `say` (the grey line), or null where the change asks no reason (`limits` null). `limits`: Rust's (`ops_capabilities().reason`).
 * `refused`: Rust's answer to the reason last sent, kept until the reason is typed again: too short turns the field
 * amber and the line says it was not done (`change`: 还没重启 / 还没创建); any other refusal is Rust's sentence, in red.
 * `held`: the next press sends the first reason again (`firstReason`), so the field cannot be changed and the line
 * says why.
 */
export function useReasonLine(props: { value: string; onChange(value: string): void; limits: { min: number; max: number } | null; refused?: unknown; held?: boolean; change: 'restart' | 'create'; testId: string }): { label: ReactElement; input: ReactElement; say: ReactElement } | null {
  const id = useId()
  const box = useRef<HTMLTextAreaElement>(null)
  const count = useRef<HTMLSpanElement>(null)
  const typed = useRef('')
  const cap = useRef(Infinity)
  const refused = props.refused ?? null
  const shown = props.limits !== null
  // One line up to three, then it scrolls. While words are only put in, one read says whether a line was added; some
  // taken away or replaced, it is measured again from no height.
  useLayoutEffect(() => {
    const before = typed.current
    typed.current = props.value
    if (box.current !== null) fit(box.current, !added(before, props.value), cap.current)
  }, [props.value])
  // The room for the words, measured again whenever it changes and never per key: the field's width (a window resized)
  // and the count's (one more digit, or its weight when short, can move a word to the next line, as the approved frames
  // show). The words keep 10 px off the count, the scroll bar's lane counted; words read to their end stay so.
  useLayoutEffect(() => {
    const [text, end] = [box.current, count.current]
    if (text === null || end === null || typeof ResizeObserver === 'undefined') return
    let room = ''
    const watch = new ResizeObserver(() => {
      const [width, counted] = [text.offsetWidth, end.offsetWidth]
      if (`${width} ${counted}` === room) return // only its height changed: the words fitted
      room = `${width} ${counted}`
      cap.current = parseFloat(getComputedStyle(text).maxHeight) || Infinity
      const atEnd = text.scrollTop + text.clientHeight >= text.scrollHeight - 1
      text.style.paddingRight = `${counted + 20 - (width - text.clientWidth)}px` // i18n-ignore: a CSS length
      fit(text, true, cap.current)
      if (atEnd) text.scrollTop = text.scrollHeight
    })
    watch.observe(text)
    watch.observe(end)
    return () => watch.disconnect()
  }, [shown])
  // Refused, the focus goes back to the field: the next thing to do is to type.
  useEffect(() => { if (refused !== null) box.current?.focus() }, [refused])
  if (props.limits === null) return null
  const { min, max } = props.limits
  // About as Rust counts: Unicode characters, spaces around left out. Rust also leaves out hidden characters (a
  // zero-width space, a direction mark) that nobody types; it judges the reason, so this only helps while typing, and
  // while its refusal of a reason too short is shown the count is Rust's.
  const pressed = tooShort(refused)
  const length = pressed?.length ?? [...props.value.trim()].length
  const red = refused !== null && pressed === null
  const missing = pressed !== null ? pressed.min - pressed.length : length > 0 && length < min ? min - length : null
  const more = missing !== null && <b className="whitespace-nowrap font-semibold text-[var(--pg-ly-amber)]" data-testid={`${props.testId}-missing`}>{o(pressed === null ? 'reason.more' : props.change === 'restart' ? 'reason.more_restart' : 'reason.more_create', { n: missing })}</b>
  // Short while typing, the rule and its amber ending wrap as one (as the approved frame); pressed, its longer ending
  // may take a line of its own.
  const rule = <span className="whitespace-nowrap">{more && pressed === null ? tx('ops.reason.rule_short', { rule: o('reason.rule', { min }), more }) : o('reason.rule', { min })}</span>
  return {
    label: <label htmlFor={id} className="shrink-0 pt-2 text-[13px] font-medium leading-[18px] max-md:pt-3 max-md:text-sm max-md:leading-[22px]">{o('reason.label')}</label>,
    input: (
      // The box draws the field and its padding, so the words scroll inside it in whole lines (no part of a line peeks
      // in at the top) and the scroll bar runs at the field's right edge; a click on its padding types in it too.
      <div className={cn('relative min-w-0 flex-1 rounded-control border border-input py-[7px] focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30 max-md:py-[10px]',
        props.held && 'bg-muted', pressed !== null && 'border-[var(--pg-ly-amber)] ring-[3px] ring-[color-mix(in_srgb,var(--pg-ly-amber)_20%,transparent)] focus-within:border-[var(--pg-ly-amber)] focus-within:ring-[3px] focus-within:ring-[color-mix(in_srgb,var(--pg-ly-amber)_20%,transparent)]',
        red && 'border-destructive focus-within:border-destructive')} onClick={() => box.current?.focus()}>
        {/* No hint text inside: the grey line says what goes in. At most Rust's max (shortcut: maxLength counts UTF-16
            units, so a reason of emoji stops before max characters; count by code point if anyone writes such). The
            narrow screen's 44 px minimum is the box's, not the words'. Held, its well says it cannot be changed. It keeps the
            scroll bar's lane, so its words wrap alike with the bar or without it. */}
        <textarea ref={box} id={id} rows={1} maxLength={max} value={props.value} readOnly={props.held} aria-invalid={red || undefined} aria-describedby={`${id}-say`}
          onChange={(event) => props.onChange(event.target.value)} data-testid={`${props.testId}-input`} style={{ minHeight: 0 }}
          className="block max-h-[54px] w-full resize-none bg-transparent px-2.5 text-[13px] leading-[18px] text-foreground outline-none [scrollbar-gutter:stable] max-md:max-h-[66px] max-md:leading-[22px] [&::-webkit-scrollbar-thumb]:bg-[var(--pg-ly-thumb)]" />
        <span ref={count} data-testid={`${props.testId}-count`}
          className={cn('pointer-events-none absolute right-2.5 top-[7px] text-[11.5px] leading-[18px] tabular-nums max-md:top-[10px] max-md:leading-[22px]', missing !== null ? 'font-semibold text-[var(--pg-ly-amber)]' : 'text-muted-foreground')}>{`${length}/${max}`}</span>
      </div>
    ),
    say: (
      // Chinese wraps evenly (至少 5 个字 moves down with its sentence); English wraps plainly, so its first sentence ends a line.
      <span id={`${id}-say`} className={cn('block min-w-0 text-xs leading-4', getLanguage() !== 'en' && 'text-pretty', red ? 'text-[var(--pg-ly-bad-ink)]' : 'text-muted-foreground')} data-testid={`${props.testId}-say`}>
        {props.held ? o('reason.held') : red ? errorText(refused) : more && pressed !== null ? tx('ops.reason.say_short', { rule, more }) : tx('ops.reason.say', { rule })}
      </span>
    ),
  }
}

/** One target of a change through the platform, as Rust lists the platform's answer (`details.targets`, ops/platform/
 *  write.rs `PerTarget`). */
export interface PerTarget { name: string; kind: string | null; outcome: 'done' | 'refused' | 'unknown'; code: string | null; zh: string; en: string }

/** Rust's list of the change's targets in its answer (PARTIAL, FAILED, UNKNOWN_RESULT); null when the answer has none. */
export function targetsOf(error: unknown): PerTarget[] | null {
  const targets = isOpsError(error) ? (error.details as { targets?: unknown } | undefined)?.targets : undefined
  return Array.isArray(targets) ? targets as PerTarget[] : null
}

const DOT = { done: 'text-success', refused: 'text-destructive', unknown: 'text-warning' } as const

/** The answer to a change through the platform: Rust's sentence over one row per target (its name and kind; done in grey
 *  at the right, a refusal's why in red under it, not known in grey under it, each a sentence of its own, so it starts
 *  with a capital in English); any other answer as every problem is said. It arrives once. */
export function ChangeAnswer(props: { error: unknown; place: Place; testId?: string }): ReactElement {
  const targets = targetsOf(props.error)
  const arrived = useEntrance(null, true)
  if (targets === null) return <ArrivingProblem error={props.error} place={props.place} testId={props.testId} />
  const en = getLanguage() === 'en'
  return (
    <div role="alert" className={cn('flex flex-col gap-1.5', arrived && 'pg-swap-in')} data-testid={props.testId ?? 'ops-problem'} data-code={errorCode(props.error) ?? undefined}>
      <p className="text-xs font-semibold">{errorText(props.error)}</p>
      <ul className="rounded-control border border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)]">
        {targets.map((one, index) => (
          <li key={index} data-outcome={one.outcome} className="grid grid-cols-[8px_minmax(0,1fr)_auto] items-baseline gap-x-2 border-[var(--pg-ly-line-soft)] px-2.5 py-1.5 text-[12.5px] leading-[17px] [&+&]:border-t">
            <Beacon className={cn('self-center', DOT[one.outcome])} />
            <span className="min-w-0 break-words font-medium">{one.name}{one.kind !== null && <span className="ml-1.5 text-[11.5px] font-normal text-muted-foreground">{one.kind}</span>}</span>
            <span className={cn('text-xs', one.outcome === 'done' ? 'whitespace-nowrap text-muted-foreground' : cn('col-span-2 col-start-2 mt-px leading-[17px] first-letter:uppercase', one.outcome === 'refused' ? 'text-[var(--pg-ly-bad-ink)]' : 'text-muted-foreground'))}>{en ? one.en : one.zh}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
