// Every Vault create or change ends here before it is saved: the version online on the left, the change on the right,
// compared value by value, as deep as the change goes. Saving checks the version it was made on (check-and-set): when
// someone saved in between, nothing is overwritten and the person compares again against the newer version. A new
// secret Rust says goes through
// the platform carries the 原因 typed in the title row, next to 创建 (direction A, owner 2026-12-26).
// A change is written and reviewed in a sheet centred over the page (VaultSheet), never in a panel from the side.
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type AnimationEvent, type FocusEvent, type ReactElement, type ReactNode, type RefObject } from 'react'
import { foldable, foldedRanges, foldEffect, unfoldEffect } from '@codemirror/language'
import { EditorSelection, type StateEffect } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

import { PRIMARY_BUTTON, SlideMark, TEXT_BUTTON, jsonHit, useModalFocus, useThumb } from '../components/page'
import { findAll } from '../components/page/codeEditorBase'
import { FillToggle, FindBar, useFillLook, useFind, useFindKey } from '../components/json/JsonParts'
import { itemNames, pathOf, type Json } from '../components/json/jsonLines'
import { cn } from '../features/workbench/cn'
import { getLanguage, t, tx } from '../lib/i18n'
import { flashLine, JsonView, type FoldChange } from './JsonView'
import { alignLines, fillersOf, hiddenLines, rowsByLine, syncScroll, type Side } from './sideBySide'
import { useEntrance, useLeave, useSettle } from './motion'
import { through } from './capabilities'
import { errorCode, vaultRead, vaultWrite, type Capabilities, type Place } from './opsApi'
import { o } from './ops.strings'
import { usePaneShown } from './paneState'
import { ArrivingProblem, DetailHeader, Leaving, Tick } from './parts'
import { ChangeAnswer, firstReason, reasonRefused, useReasonLine } from './ReasonField'
import { changedOnly, changes, clashes, diffMarks, fieldDiff, lineOf, onlyAt, placeOf, pretty, type Change, type Fields, type Marks } from './vaultJson'

const LONG_NAME = 48

/** What a popup holds, kept while it fades out: the page behind has already moved on, the popup shows what it showed. */
export function useHeld<T>(open: T | null): { held: T | null; leaving: boolean } {
  const { shown, leaving } = useLeave(open !== null)
  const last = useRef(open)
  if (open !== null) last.current = open
  return { held: shown ? open ?? last.current : null, leaving }
}

/** What appears where something else stood (a note, an empty state, the bar of what waits to be saved): it rises in
 *  once; shown again later (back to the module) it stands still. */
export function Arrives(props: { className?: string; testId?: string; children: ReactNode }): ReactElement {
  const arrived = useEntrance(null, true)
  return <div className={cn(props.className, arrived && 'pg-swap-in')} data-testid={props.testId}>{props.children}</div>
}

/** A choice between a few words; the chosen one's card slides to it. */
export function Toggle<V extends string>(props: { label?: string; value: V; options: ReadonlyArray<{ value: V; label: string }>; onChange(value: V): void; className?: string }): ReactElement {
  const row = useRef<HTMLDivElement>(null)
  const thumb = useThumb(row, '[aria-pressed="true"]', props.value)
  return (
    <div ref={row} className={cn('relative flex rounded-control bg-muted p-0.5', props.className)} role="group" aria-label={props.label}>
      <SlideMark thumb={thumb} className="pointer-events-none absolute bottom-0.5 left-0 top-0.5 rounded-control border border-solid border-border bg-[var(--pg-main)]" />
      {props.options.map((one) => (
        <button key={one.value} type="button" aria-pressed={props.value === one.value} onClick={() => props.onChange(one.value)}
          className={cn('relative z-[1] rounded-control px-2.5 py-1', props.value === one.value ? cn('font-medium', !thumb && 'bg-[var(--pg-main)]') : 'text-muted-foreground')}>{one.label}</button>
      ))}
    </div>
  )
}

/**
 * Vault's sheet, centred over the page: a change is written in it, then reviewed (`step`: one replaces the other in
 * the same sheet). It rises in and, `leaving`, fades out. `onDismiss` is what Escape and a click outside do. `fit`: as
 * tall as its content up to the usual height (no editor in it needs a fixed one).
 */
export function VaultSheet(props: { label: string; step?: string; leaving: boolean; onDismiss(): void; children: ReactNode; testId?: string; fit?: boolean }): ReactElement {
  const panel = useRef<HTMLElement>(null)
  // On a page kept out of sight the sheet stays (nothing typed is lost; the page around it is unseen and inert) but is
  // no modal: keys reach only a live one (the kit's focus listens to the topmost aria-modal one).
  const shown = usePaneShown()
  const live = shown && !props.leaving
  useModalFocus(panel, props.onDismiss)
  // It rises in once, and a step that replaces another crossfades in; shown again later (back to the module) neither
  // replays. The first step arrived with the sheet.
  const arrived = useEntrance(null, true)
  const stepped = useEntrance(props.step)
  const remember = useFocusBack(panel, shown)
  // The sheet scales as it rises, and an editor that measured itself meanwhile measures again once it stands.
  const settled = (event: AnimationEvent<HTMLElement>): void => {
    if (event.target !== event.currentTarget) return
    for (const editor of event.currentTarget.querySelectorAll<HTMLElement>('.cm-editor')) EditorView.findFromDOM(editor)?.requestMeasure()
  }
  return (
    <div className="fixed inset-0 z-40 grid place-items-center p-6 max-md:p-3" inert={props.leaving} data-testid={props.testId ?? 'vault-sheet'}>
      <div className={cn('absolute inset-0 bg-[var(--pg-scrim)]', arrived && 'pg-scrim-in', props.leaving && 'pg-leave')} onClick={props.onDismiss} aria-hidden="true" />
      <section ref={panel} role="dialog" aria-modal={live ? 'true' : undefined} aria-label={props.label} onAnimationEnd={settled} onFocus={remember}
        className={cn(arrived && 'pg-sheet-in', 'relative flex w-[min(1040px,100%)]', props.fit ? 'max-h-[min(720px,88vh)]' : 'h-[min(720px,88vh)]', 'flex-col overflow-hidden rounded-popup border border-[var(--pg-ly-line)] bg-card shadow-[var(--pg-shadow-popup)]', props.leaving && 'pg-leave')}>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-7 py-6 max-md:px-4">
          {/* Each step is another form, mounted anew either way: the key only lets its crossfade start again. */}
          {/* A full-height sheet is as tall as its step: an editor in it scrolls inside, under a toolbar that stays put. */}
          <div key={props.step ?? ''} className={cn('flex flex-col', props.fit ? 'min-h-full' : 'h-full', stepped && 'pg-swap-in')}>{props.children}</div>
        </div>
      </section>
    </div>
  )
}

/** Back in sight, the focus goes back to where it was in `box` (the page was left from there), else to its close button.
 *  The handler it gives goes on the box's onFocus. */
function useFocusBack(box: RefObject<HTMLElement | null>, shown: boolean): (event: FocusEvent<HTMLElement>) => void {
  const focused = useRef<HTMLElement | null>(null)
  const wasShown = useRef(shown)
  useEffect(() => {
    const back = shown && !wasShown.current
    wasShown.current = shown
    if (back && !box.current?.contains(document.activeElement)) (focused.current?.isConnected ? focused.current : box.current?.querySelector<HTMLElement>('[data-pg-close]'))?.focus()
  }, [shown, box])
  return (event) => { focused.current = event.target as HTMLElement }
}

/**
 * A kit dialog (its aria-modal is fixed) asked on a page that can be kept out of sight. Meanwhile it stays, so the way
 * back neither asks again nor plays its entrance again, but it is no modal: the kit's focus listens to the topmost
 * aria-modal one and would answer the keys of the page shown. Back in sight the focus is where it was in it.
 * `leaving`: it fades out.
 */
export function KeptDialog(props: { leaving: boolean; children: ReactNode }): ReactElement {
  const shown = usePaneShown()
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const dialog = box.current?.querySelector('[role="dialog"]')
    if (shown) dialog?.setAttribute('aria-modal', 'true')
    else dialog?.removeAttribute('aria-modal')
  }, [shown])
  const remember = useFocusBack(box, shown)
  return <div ref={box} onFocus={remember}><Leaving leaving={props.leaving}>{props.children}</Leaving></div>
}

export interface ReviewProps {
  place: Place
  /** Rust's answer for `place` (null: a review shown by itself, outside the module). */
  caps: Capabilities | null
  mount: string
  path: string
  /** What is online now (null: the secret does not exist yet). */
  before: Fields | null
  after: Fields
  /** The version the change was made on (0: a new secret). */
  baseVersion: number
  onSaved(version: number): void
  onBack(): void
  onDiscard(): void
}

const NOTHING: Fields = {}

export function VaultReview(props: ReviewProps): ReactElement {
  const [mode, setMode] = useState<'side' | 'changes'>('side')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<unknown>(null)
  // After a conflict: compared again against the newer version, the person's change kept.
  const [base, setBase] = useState({ before: props.before, version: props.baseVersion })
  // The newer version (its number) is one the platform only lets be viewed: nothing to compare against, so nothing is
  // shown on its side and nothing is saved over it.
  const [masked, setMasked] = useState<number | null>(null)
  // A new secret through the platform needs its 原因; a save over a version goes direct and needs none.
  const caps = props.caps
  const reasoned = caps !== null && masked === null && base.version === 0 && through(caps, 'vault_write', 'new')
  const [reason, setReason] = useState('')
  // Rust sends the first reason again until an answer is known (also after the review was opened again): the field
  // shows it, read only, through the next save too.
  const [held, setHeld] = useState(false)
  const line = useReasonLine({ value: reason, onChange: (next) => { setReason(next); if (reasonRefused(error)) setError(null) }, limits: reasoned ? caps.reason : null, refused: reasonRefused(error) ? error : null, held, change: 'create', testId: 'vault-review-reason' })
  // A masked version's side shows nothing: the change is laid against nothing.
  const before = masked === null ? base.before ?? NOTHING : NOTHING
  // Kept while only the 原因 is typed: a big secret's compare is not redone per key.
  const list = useMemo(() => changes(before, props.after), [before, props.after])
  const diff = useMemo(() => fieldDiff(before, props.after, list), [before, props.after, list])
  // A removed item and an added one at one place are named each by its side, as the changes-only view writes them.
  const clash = useMemo(() => clashes(list), [list])
  // The same texts and marks as long as nothing in them changed: the two views are not rebuilt by a press of Save.
  // Over a masked version there is nothing to show changes against: the change whole.
  const shown = useMemo(() => (mode === 'side' || masked !== null ? { before, after: props.after } : changedOnly(before, props.after)), [mode, masked, before, props.after])
  // Over a version the platform only lets be viewed nothing is compared: no marks.
  const marks = useMemo(() => (masked === null ? diffMarks(shown.before, shown.after) : null), [shown, masked])
  const texts = useMemo(() => ({ L: pretty(shown.before), R: pretty(shown.after) }), [shown])
  // A list's items stand across from each other as the diff paired them (recheck K2).
  const names = useMemo(() => itemNames(shown.before as Json, shown.after as Json), [shown])
  const sides = useSideBySide(texts.L, texts.R, marks, names)
  // One change brought into view on both sides, where the view shown has it (only the changes writes a list's items as keys).
  const goTo = (one: Change): void => {
    const named = onlyAt(one, clash)
    sides.jump({ L: one.mark === 'added' ? undefined : lineOf(shown.before, mode === 'side' ? one.at : named), R: one.mark === 'removed' ? undefined : lineOf(shown.after, mode === 'side' ? one.there ?? one.at : named) })
  }
  // Save carries a moving light while Vault answers, and shakes when the change did not go through.
  const saveLook = useSettle(saving, error !== null)
  const save = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    try {
      const saved = await vaultWrite(props.place, props.mount, props.path, props.after, base.version, reasoned ? reason : undefined)
      props.onSaved(saved.version)
    } catch (failure) {
      const first = firstReason(failure)
      setHeld(first !== null)
      if (first !== null) setReason(first)
      setError(failure)
    } finally {
      setSaving(false)
    }
  }
  // The conflict stays said while the newer version is read; gives whether it was.
  const compareAgain = async (): Promise<boolean> => {
    try {
      const latest = await vaultRead(props.place, props.mount, props.path)
      if (latest?.masked) setMasked(latest.version)
      else setBase({ before: latest?.data ?? null, version: latest?.version ?? 0 })
      setError(null)
      return true
    } catch (failure) {
      setError(failure)
      return false
    }
  }
  const next = base.version + 1
  // A long path breaks after a "/", a name moving whole to the next line. A name up to LONG_NAME characters never
  // breaks, so it still sets the title column's width (RECHECK-2 S1); only a longer one may break inside itself, else it
  // would push 放弃 past the row (RECHECK N1). The "/" stays with the name before it, glued to its last character, so a
  // line never starts with "/" and a "/" never stands alone (RECHECK-2 N2).
  // shortcut: LONG_NAME is the longest name measured to fit whole at 1024 px in English, re-measure if the row changes.
  const sep = o('vault.where_sep')
  const parts = `${props.mount}/${props.path}`.split('/')
  const where = <>{props.place.site}{sep}{props.place.env}{sep}{parts.map((part, index) => {
    const slash = index < parts.length - 1 ? '/' : ''
    return <Fragment key={index}>{index > 0 && <wbr />}{part.length <= LONG_NAME
      ? <span className="whitespace-nowrap">{part}{slash}</span>
      : <span className="inline-block max-w-full [overflow-wrap:anywhere]">{part.slice(0, -1)}<span className="whitespace-nowrap">{part.slice(-1)}{slash}</span></span>}</Fragment>
  })}</>
  const keep = <button type="button" className={TEXT_BUTTON} onClick={props.onBack} data-pg-close="">{o('vault.keep_editing')}</button>
  const discard = <button type="button" className={TEXT_BUTTON} onClick={props.onDiscard}>{o('vault.discard')}</button>
  const saveButton = (
    <button type="button" className={cn(PRIMARY_BUTTON, saveLook)} disabled={saving || (base.before !== null && diff.changed.length + diff.added.length + diff.removed.length === 0)} onClick={() => void save()} data-testid="vault-save">
      {base.version === 0 ? o('vault.save_new') : tx('ops.vault.save_as', { n: <Tick value={next} /> })}
    </button>
  )
  return (
    <section className="flex min-h-0 flex-1 flex-col gap-4" data-testid="vault-review" data-find-scope="">
      {line ? (
        // Through the platform, wide: title | 原因 [field] 创建 | 继续编辑 放弃, the grey line under the field; a long path
        // wraps and the field keeps 280 to 500 px, the room shared from the title's longest name up (so no min-w-0 there);
        // a name wider than the title column breaks inside itself, so a long name cannot push the row wider either.
        // Narrow: the title with 继续编辑 放弃, then the field with 创建. The wide row needs about 900 px of sheet in
        // English, so the narrow one holds up to lg. Measured (phaseR/fix2 shots): nothing past the row or the sheet
        // from 728 to 1440 px, ordinary paths and single names of 64 and 100 characters.
        <header className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-start gap-x-2 gap-y-3 lg:grid-cols-[fit-content(440px)_minmax(0,1fr)_minmax(280px,500px)_repeat(4,auto)]" data-testid="vault-review-head">
          <div className="col-start-1 row-start-1 max-lg:min-w-0 lg:pr-4">
            <h1 className="pg-ly-display whitespace-nowrap text-[22px] font-bold leading-[30px]">{o('vault.review_title')}</h1>
            <p className="mt-0.5 break-words text-[13px] leading-[18px] text-muted-foreground">{where}</p>
          </div>
          <div className="col-span-2 col-start-1 row-start-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-1.5 lg:col-span-1 lg:col-start-3 lg:row-start-1" data-testid="vault-review-reason">
            {line.label}{line.input}
            <div className="col-span-2 lg:col-span-1 lg:col-start-2">{line.say}</div>
          </div>
          <span className="col-start-3 row-start-2 flex lg:col-start-4 lg:row-start-1">{saveButton}</span>
          <span aria-hidden="true" className="mx-1 mt-[7px] hidden h-5 w-px bg-[var(--pg-ly-line)] lg:col-start-5 lg:row-start-1 lg:block" />
          <span className="col-start-2 row-start-1 flex lg:col-start-6">{keep}</span>
          <span className="col-start-3 row-start-1 flex lg:col-start-7">{discard}</span>
        </header>
      ) : (
        <DetailHeader title={o('vault.review_title')} where={where} actions={<>{keep}{discard}{masked === null && saveButton}</>} />
      )}
      {/* Over a version the platform only lets be viewed nothing is compared or saved: no counts, no grey strip, only
          the search. */}
      {masked === null ? (
        <div className="flex flex-wrap items-center gap-4 rounded-card bg-muted px-3 py-2 text-sm" data-testid="vault-diff-counts">
          <span>{tx('ops.vault.n_changed', { n: <Tick value={diff.changed.length} /> })}</span>
          <span>{tx('ops.vault.n_added', { n: <Tick value={diff.added.length} /> })}</span>
          <span>{tx('ops.vault.n_removed', { n: <Tick value={diff.removed.length} /> })}</span>
          <span className="ml-auto flex flex-wrap items-center gap-2">
            {sides.findBar}
            <FillToggle hatch={sides.hatch} onChange={sides.setHatch} />
            <Toggle<'side' | 'changes'> className="bg-background text-xs" value={mode} onChange={setMode}
              options={[{ value: 'side', label: o('vault.side_by_side') }, { value: 'changes', label: o('vault.changes_only') }]} />
          </span>
        </div>
      ) : <div className="flex justify-end" data-testid="vault-review-find">{sides.findBar}</div>}
      {error !== null && !(reasoned && reasonRefused(error)) && (errorCode(error) === 'CONFLICT'
        ? <ArrivingProblem error={error} place={props.place} onRetry={compareAgain} testId="vault-conflict" />
        : <ChangeAnswer error={error} place={props.place} />)}
      {sides.inOrder && <p className="text-xs text-muted-foreground" data-testid="vault-align-in-order">{o('vault.align_in_order')}</p>}
      {/* Which keys changed, under the toolbar (owner, 2026-12-24, mock review-keypath): the first two in full, each pressed
          to bring it into view on both sides, then how many more. A narrow sheet cuts the names (each the steps before
          its last, so neither goes missing and the two still read apart), never the count. */}
      {masked === null && list.length > 0 && (
        <p className="-mb-1 -mt-1.5 flex min-w-0 whitespace-pre text-xs text-muted-foreground" data-testid="vault-review-keypath">
          {/* Every change an addition (a new secret): 新增, not 改了 (final shot review). */}
          <span className="shrink-0">{`${o(list.every((one) => one.mark === 'added') ? 'vault.keypath_added' : 'vault.keypath')} `}</span>
          <span className="flex min-w-0">
            {list.slice(0, 2).map((one, k) => (
              <Fragment key={k}>
                {k > 0 && <span className="shrink-0">{o('compare.part_join')}</span>}
                <button type="button" title={o('vault.keypath_go', { path: pathOf(placeOf(one)) })} onClick={() => goTo(one)}
                  className="-mx-px flex h-[calc(1lh+2px)] min-w-0 cursor-pointer flex-row-reverse flex-wrap justify-end gap-y-1 overflow-hidden rounded-tiny px-[3px] py-px font-mono text-xs text-foreground underline decoration-muted-foreground decoration-dotted underline-offset-3 hover:bg-foreground/8 hover:decoration-solid">
                  <KeyName steps={onlyAt(one, clash)} />
                </button>
              </Fragment>
            ))}
          </span>
          {/* Chinese counts them all (「等 4 处」), English those not named ("and 2 more"), as the mock says each. */}
          {list.length > 2 && <span className="shrink-0" data-testid="vault-review-keypath-more">{` ${o('vault.keypath_more', { n: getLanguage() === 'en' ? list.length - 2 : list.length })}`}</span>}
        </p>
      )}
      {/* The two sides fill the sheet; another text in one of them (the other view, a newer version) fades in there. */}
      <div className="grid min-h-[260px] flex-1 grid-cols-2 grid-rows-[auto_minmax(0,1fr)] items-end gap-x-4 gap-y-1.5 max-lg:gap-x-2" data-testid="vault-review-panes">
        <p className="text-sm" data-testid="vault-review-left-head"><strong>{masked !== null ? tx('ops.vault.version_n', { n: <Tick value={masked} /> }) : base.before === null ? o('vault.nothing_yet') : tx('ops.vault.version_n', { n: <Tick value={base.version} /> })}</strong> <span className="text-muted-foreground">{o('vault.online_now')}</span></p>
        <p className="text-sm"><strong>{o('vault.after_change')}</strong> <span className="text-muted-foreground">{o('vault.not_saved')}</span></p>
        {/* Both reserve the sideways bar, so one pane's long line does not let it scroll further down than the other. */}
        {/* A masked version's side says why it shows nothing, where its values would stand. */}
        {masked === null
          ? <JsonView className="self-stretch [&_.cm-scroller]:overflow-x-scroll!" text={sides.text.L} label={o('vault.online_now')} testId="vault-review-left" {...sides.view('L')} />
          : <p role="note" className="self-start rounded-card bg-[var(--pg-ly-info-soft)] px-3 py-2 text-sm text-[var(--pg-ly-info)]" data-testid="vault-review-masked">{o('vault.review_masked')}</p>}
        <JsonView className="self-stretch [&_.cm-scroller]:overflow-x-scroll!" text={sides.text.R} label={o('vault.after_change')} testId="vault-review-right" {...sides.view('R')} />
      </div>
      {masked === null && <p className="text-xs text-muted-foreground" data-testid="vault-cas-note">{base.version === 0 ? o('vault.cas_note_new') : o('vault.cas_note', { n: base.version })}</p>}
    </section>
  )
}

/** A change's name in the key path line. The last step is the key that changed: kept whole, the steps before it cut, each
 *  its own (RECHECK-KP2 S2). Longer than the button, the steps before go and it keeps its end, where such keys differ,
 *  behind a "…" (RECHECK-KP3 n1). The button lays the last step out first (right to left, wrapping, one line high, the
 *  second line a gap below its padding): the steps before it wrap out of sight, separators and all, once they cannot keep
 *  a "›" and a first letter with its "…" each (RECHECK-KP4 n1: a bare 「›」 was left; RECHECK-KP5 n2: narrower, a step
 *  drew a bare first letter, as a text cut keeps its first letter before any "…"), however long each is. shortcut: room
 *  is counted in `ch`, so a step of wide letters (Chinese, about 1em each) can still show its first letter bare; count it
 *  in `em` for such steps if they appear. */
function KeyName({ steps }: { steps: readonly string[] }): ReactElement {
  return (
    <>
      {steps.length > 1 && <span className="flex min-w-0 max-w-max grow overflow-hidden" style={{ flexBasis: `calc(${steps.length - 1} * (2ch + 1em))` }}>
        {steps.slice(0, -1).map((step, i) => <Fragment key={i}>
          <span className="truncate" style={{ minWidth: `${Math.min(2, step.length)}ch` }}>{step}</span>
          <span className="shrink-0 px-1 font-sans text-muted-foreground">›</span>
        </Fragment>)}
      </span>}
      <span className="order-first max-w-full shrink-0 truncate [direction:rtl]"><bdi dir="ltr">{steps.at(-1)}</bdi></span>
    </>
  )
}

/**
 * Two JsonViews side by side, kept level (owner, 2026-12-06): a line one side lacks is a filler row there (blank or
 * striped, remembered), a fold closed or opened on one side is on the other too (the rows hidden are counted on both),
 * the two scroll as one, and one search (⌘F) finds on both sides in row order, the current match brought into view.
 */
function useSideBySide(left: string, right: string, fieldMarks: Marks | null, names: Record<Side, ReadonlyMap<number, string>>) {
  const text = useMemo(() => ({ L: left, R: right }), [left, right])
  const rows = useMemo(() => alignLines(text.L, text.R, names), [text, names])
  const rowOf = useMemo(() => rowsByLine(rows), [rows])
  // A stretch too long to line up was paired in order: said above the panes.
  const inOrder = useMemo(() => rows.some((row) => row.inOrder), [rows])
  // The fields' colours, and over them what the rows know: a line only the right has is added (a line put into a
  // changed block too), one only the left has removed. No field marks: nothing is compared, nothing marked.
  const marks = useMemo(() => {
    const out = { L: new Map(fieldMarks?.left), R: new Map(fieldMarks?.right) }
    if (fieldMarks === null) return out
    for (const row of rows) {
      if (row.l === undefined) out.R.set(row.r!, 'added')
      else if (row.r === undefined) out.L.set(row.l, 'removed')
    }
    return out
  }, [fieldMarks, rows])
  const [hatch, setHatch] = useFillLook()
  const [views, setViews] = useState<Record<Side, EditorView | null>>({ L: null, R: null })
  const viewsNow = useRef(views)
  viewsNow.current = views
  const [foldTick, setFoldTick] = useState(0)
  const hidden = useMemo(() => ({ L: hiddenLines(views.L), R: hiddenLines(views.R) }), [views, foldTick]) // eslint-disable-line react-hooks/exhaustive-deps -- read again when a fold moved
  const fills = useMemo(() => fillersOf(rows, hidden), [rows, hidden])
  useEffect(() => (views.L && views.R ? syncScroll(views.L.scrollDOM, views.R.scrollDOM) : undefined), [views])
  // Opened, or another text shown: the first change is brought into view, sideways too, so a long line's differing part
  // is not left past the pane's edge (owner, 2026-12-24). Moved on one side; the other follows (syncScroll). A real
  // change only: not a key the rows show across a filler because it only moved (Vault keeps no order).
  useEffect(() => {
    if (!views.L || !views.R || fieldMarks === null) return
    const row = rows.find((one) => (one.r !== undefined && fieldMarks.right.has(one.r)) || (one.l !== undefined && fieldMarks.left.has(one.l)))
    if (!row) return
    const side: Side = row.r !== undefined && fieldMarks.right.has(row.r) ? 'R' : 'L'
    const view = views[side]!
    const n = (side === 'R' ? row.r : row.l)!
    const line = view.state.doc.line(n)
    const span = fieldMarks.spans[side === 'R' ? 'right' : 'left'].get(n)
    const range = span ? EditorSelection.range(line.from + span[1], line.from + span[0]) : EditorSelection.cursor(line.from)
    view.dispatch({ effects: EditorView.scrollIntoView(range, { y: 'nearest', x: 'nearest', yMargin: 48, xMargin: 48 }) })
  }, [views]) // eslint-disable-line react-hooks/exhaustive-deps -- once per text shown: the views are new for each

  // A fold on one side is made on the other at the line across from it, when that line opens a block too.
  const mirroring = useRef(false)
  const folded = (side: Side) => (view: EditorView, changes: FoldChange[]): void => {
    setFoldTick((n) => n + 1)
    const other = viewsNow.current[side === 'L' ? 'R' : 'L']
    if (mirroring.current || !other) return
    const effects: StateEffect<unknown>[] = []
    for (const change of changes) {
      const row = rowOf[side].get(view.state.doc.lineAt(change.from).number)
      const across = row === undefined ? undefined : side === 'L' ? rows[row]!.r : rows[row]!.l
      if (across === undefined) continue
      const line = other.state.doc.line(across)
      const now: Array<{ from: number; to: number }> = []
      foldedRanges(other.state).between(line.from, line.to, (from, to) => { if (other.state.doc.lineAt(from).number === across) now.push({ from, to }) })
      const range = foldable(other.state, line.from, line.to)
      if (change.fold && now.length === 0 && range) effects.push(foldEffect.of(range))
      if (!change.fold) effects.push(...now.map((one) => unfoldEffect.of(one)))
    }
    if (effects.length === 0) return
    mirroring.current = true
    try { other.dispatch({ effects }) } finally { mirroring.current = false }
  }

  const find = useFind()
  const input = useRef<HTMLInputElement>(null)
  useFindKey(input)
  const found = useMemo(() => ({ L: findAll(text.L, find.query), R: findAll(text.R, find.query) }), [text, find.query])
  // Both sides' matches in the order a reader meets them: row by row, the left before the right.
  const order = useMemo(() => (['L', 'R'] as const).flatMap((side) => found[side].map((one, k) => ({ side, k, row: rowOf[side].get(one.line) ?? 0 })))
    .sort((a, b) => a.row - b.row || (a.side === b.side ? a.k - b.k : a.side === 'L' ? -1 : 1)), [found, rowOf])
  const at = Math.min(find.at, Math.max(0, order.length - 1))
  const lines = useMemo(() => ({ L: text.L.split('\n'), R: text.R.split('\n') }), [text])
  const here = order[at]
  // A new object only when the search moved: the view brings the current one into view each time it gets one.
  const finds = useMemo(() => ({ L: { matches: found.L, at: here?.side === 'L' ? here.k : -1 }, R: { matches: found.R, at: here?.side === 'R' ? here.k : -1 } }), [found, here?.side, here?.k, find.n]) // eslint-disable-line react-hooks/exhaustive-deps
  // A change pressed above the panes (VaultReview's key path): brought into view on each side that has it, sideways to
  // its differing characters, its whole row outlined for a moment (mock review-keypath); the search keeps its marks.
  const jump = (lines: Partial<Record<Side, number>>): void => {
    for (const side of ['L', 'R'] as const) {
      const view = viewsNow.current[side]
      const n = lines[side]
      if (view && n !== undefined) flashLine(view, n, fieldMarks?.spans[side === 'L' ? 'left' : 'right'].get(n))
    }
  }

  return {
    text,
    inOrder,
    hatch,
    setHatch,
    jump,
    findBar: <FindBar query={find.query} at={at} total={order.length} onType={find.type} onStep={(by) => find.step(by, order.length)} inputRef={input}
      hit={(i) => { const { side, k } = order[i]!; return { ...jsonHit(lines[side], found[side][k]!.line - 1), lead: t(side === 'L' ? 'find.left' : 'find.right') } }} />,
    view: (side: Side) => ({ marks: marks[side], spans: fieldMarks?.spans[side === 'L' ? 'left' : 'right'], fills: fills[side], hatch, find: finds[side], onFolds: folded(side), onView: (view: EditorView | null) => setViews((now) => (now[side] === view ? now : { ...now, [side]: view })) }),
  }
}
