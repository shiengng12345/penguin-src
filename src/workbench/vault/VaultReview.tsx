// Every Vault create or change ends here before it is saved: the version online on the left, the change on the right,
// compared field by field. Saving checks the version it was made on (check-and-set): when someone saved in between,
// nothing is overwritten and the person compares again against the newer version.
// A change is written and reviewed in a sheet centred over the page (VaultSheet), never in a panel from the side.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type AnimationEvent, type FocusEvent, type ReactElement, type ReactNode, type RefObject } from 'react'
import { EditorView } from '@codemirror/view'

import { PRIMARY_BUTTON, SlideMark, TEXT_BUTTON, useModalFocus, useThumb } from '../components/page'
import { cn } from '../features/workbench/cn'
import { tx } from '../lib/i18n'
import { JsonView } from './JsonView'
import { useEntrance, useLeave, useSettle } from './motion'
import { errorCode, vaultRead, vaultWrite, type Place } from './opsApi'
import { o } from './ops.strings'
import { usePaneShown } from './paneState'
import { ArrivingProblem, DetailHeader, Leaving, Tick } from './parts'
import { changedOnly, diffMarks, fieldDiff, pretty, type Fields } from './vaultJson'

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
      <SlideMark thumb={thumb} className="absolute bottom-0.5 left-0 top-0.5 rounded-control bg-card shadow-sm" />
      {props.options.map((one) => (
        <button key={one.value} type="button" aria-pressed={props.value === one.value} onClick={() => props.onChange(one.value)}
          className={cn('relative z-[1] rounded-control px-2.5 py-1', props.value === one.value ? cn('font-medium', !thumb && 'bg-card shadow-sm') : 'text-muted-foreground')}>{one.label}</button>
      ))}
    </div>
  )
}

/**
 * Vault's sheet, centred over the page: a change is written in it, then reviewed (`step`: one replaces the other in
 * the same sheet). It rises in and, `leaving`, fades out. `onDismiss` is what Escape and a click outside do.
 */
export function VaultSheet(props: { label: string; step?: string; leaving: boolean; onDismiss(): void; children: ReactNode; testId?: string }): ReactElement {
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
      <div className={cn('absolute inset-0 bg-black/30', arrived && 'pg-scrim-in', props.leaving && 'pg-leave')} onClick={props.onDismiss} aria-hidden="true" />
      <section ref={panel} role="dialog" aria-modal={live ? 'true' : undefined} aria-label={props.label} onAnimationEnd={settled} onFocus={remember}
        className={cn(arrived && 'pg-sheet-in', 'relative flex h-[min(720px,88vh)] w-[min(1040px,100%)] flex-col overflow-hidden rounded-card border border-[var(--pg-ly-line)] bg-card shadow-[0_30px_70px_-24px_rgb(0_0_0_/_60%)]', props.leaving && 'pg-leave')}>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-7 py-6 max-md:px-4">
          {/* Each step is another form, mounted anew either way: the key only lets its crossfade start again. */}
          <div key={props.step ?? ''} className={cn('flex min-h-full flex-col', stepped && 'pg-swap-in')}>{props.children}</div>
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
  const before = base.before ?? NOTHING
  const diff = fieldDiff(before, props.after)
  // The same texts and marks as long as nothing in them changed: the two views are not rebuilt by a press of Save.
  const shown = useMemo(() => (mode === 'side' ? { before, after: props.after } : changedOnly(before, props.after)), [mode, before, props.after])
  const marks = useMemo(() => diffMarks(shown.before, shown.after), [shown])
  // Save carries a moving light while Vault answers, and shakes when the change did not go through.
  const saveLook = useSettle(saving, error !== null)
  const save = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    try {
      const saved = await vaultWrite(props.place, props.mount, props.path, props.after, base.version)
      props.onSaved(saved.version)
    } catch (failure) {
      setError(failure)
    } finally {
      setSaving(false)
    }
  }
  // The conflict stays said while the newer version is read; gives whether it was.
  const compareAgain = async (): Promise<boolean> => {
    try {
      const latest = await vaultRead(props.place, props.mount, props.path)
      setBase({ before: latest?.data ?? null, version: latest?.version ?? 0 })
      setError(null)
      return true
    } catch (failure) {
      setError(failure)
      return false
    }
  }
  const next = base.version + 1
  return (
    <section className="flex flex-1 flex-col gap-4" data-testid="vault-review">
      <DetailHeader
        title={o('vault.review_title')}
        where={`${props.place.site}，${props.place.env}，${props.mount}/${props.path}`}
        actions={<>
          <button type="button" className={TEXT_BUTTON} onClick={props.onBack} data-pg-close="">{o('vault.keep_editing')}</button>
          <button type="button" className={TEXT_BUTTON} onClick={props.onDiscard}>{o('vault.discard')}</button>
          <button type="button" className={cn(PRIMARY_BUTTON, saveLook)} disabled={saving || (base.before !== null && diff.changed.length + diff.added.length + diff.removed.length === 0)} onClick={() => void save()} data-testid="vault-save">
            {base.version === 0 ? o('vault.save_new') : tx('ops.vault.save_as', { n: <Tick value={next} /> })}
          </button>
        </>}
      />
      <div className="flex flex-wrap items-center gap-4 rounded-card bg-muted px-3 py-2 text-sm" data-testid="vault-diff-counts">
        <span>{tx('ops.vault.n_changed', { n: <Tick value={diff.changed.length} /> })}</span>
        <span>{tx('ops.vault.n_added', { n: <Tick value={diff.added.length} /> })}</span>
        <span>{tx('ops.vault.n_removed', { n: <Tick value={diff.removed.length} /> })}</span>
        <Toggle<'side' | 'changes'> className="ml-auto bg-background text-xs" value={mode} onChange={setMode}
          options={[{ value: 'side', label: o('vault.side_by_side') }, { value: 'changes', label: o('vault.changes_only') }]} />
      </div>
      {error !== null && (errorCode(error) === 'CONFLICT'
        ? <ArrivingProblem error={error} place={props.place} onRetry={compareAgain} testId="vault-conflict" />
        : <ArrivingProblem error={error} place={props.place} />)}
      {/* The two sides fill the sheet; another text in one of them (the other view, a newer version) fades in there. */}
      <div className="grid min-h-[260px] flex-1 grid-cols-2 gap-4 max-lg:min-h-[480px] max-lg:grid-cols-1">
        <div className="flex min-h-0 min-w-0 flex-col gap-1.5">
          <p className="text-sm"><strong>{base.before === null ? o('vault.nothing_yet') : tx('ops.vault.version_n', { n: <Tick value={base.version} /> })}</strong> <span className="text-muted-foreground">{o('vault.online_now')}</span></p>
          <JsonView className="flex-1" text={pretty(shown.before)} label={o('vault.online_now')} marks={marks.left} testId="vault-review-left" />
        </div>
        <div className="flex min-h-0 min-w-0 flex-col gap-1.5">
          <p className="text-sm"><strong>{o('vault.after_change')}</strong> <span className="text-muted-foreground">{o('vault.not_saved')}</span></p>
          <JsonView className="flex-1" text={pretty(shown.after)} label={o('vault.after_change')} marks={marks.right} testId="vault-review-right" />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{base.version === 0 ? o('vault.cas_note_new') : o('vault.cas_note', { n: base.version })}</p>
    </section>
  )
}
