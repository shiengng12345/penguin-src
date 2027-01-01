// A JSON text shown, not edited: the Client body editor's look (line numbers, colours, folding) read-only, with
// whole lines tinted for a side-by-side diff (in a changed one, the characters that differ too). Values show in full;
// nothing is masked. Side by side (VaultReview), a view takes filler rows where the other side has lines it lacks, so
// both stay level.
import { useEffect, useRef, type AnimationEvent, type ReactElement } from 'react'
import { json } from '@codemirror/lang-json'
import { foldedRanges, foldEffect, unfoldEffect } from '@codemirror/language'
import { Compartment, EditorSelection, EditorState, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, WidgetType } from '@codemirror/view'

import { editorBase, foundMarks, showFound, type Found } from '../components/page/codeEditorBase'
import { cn } from '../features/workbench/cn'
import type { Mark, Span } from './vaultJson'

const tint = {
  removed: Decoration.line({ attributes: { class: 'pg-ops-line-removed', 'data-mark': 'removed' } }),
  changed: Decoration.line({ attributes: { class: 'pg-ops-line-changed', 'data-mark': 'changed' } }),
  added: Decoration.line({ attributes: { class: 'pg-ops-line-added', 'data-mark': 'added' } }),
}
const differs = Decoration.mark({ class: 'pg-ops-line-char', attributes: { 'data-char': 'changed' } })

const theme = EditorView.theme({
  '.pg-ops-line-removed': { backgroundColor: 'color-mix(in oklab, var(--color-destructive) 12%, transparent)' },
  '.pg-ops-line-changed': { backgroundColor: 'color-mix(in oklab, var(--color-warning, #d97706) 14%, transparent)' },
  '.pg-ops-line-added': { backgroundColor: 'color-mix(in oklab, var(--color-success) 14%, transparent)' },
  '.pg-ops-line-char': { backgroundColor: 'color-mix(in oklab, var(--color-warning, #d97706) 42%, transparent)', borderRadius: '2px' },
  // A filler row: as tall as a line (its zero-width text takes the editor's line height), blank or striped. The stripes
  // are the approved mock's (vault-align B): 6 px bands of two close tones, not hairlines.
  '.pg-ops-line-fill': { backgroundColor: 'color-mix(in oklab, var(--color-muted-foreground) 6%, transparent)' },
  '.pg-ops-line-fill-hatch': { backgroundImage: 'repeating-linear-gradient(135deg, transparent 0 6px, color-mix(in oklab, var(--color-muted-foreground) 10%, transparent) 6px 12px)' },
  // Nothing is linted in a text shown, not edited: its gutter would only take width (!important: CodeMirror's own
  // gutter rule is display: flex !important).
  '.cm-gutter-lint': { display: 'none !important' },
})

class Filler extends WidgetType {
  constructor(readonly rows: number, readonly hatch: boolean) { super() }
  override eq(other: Filler): boolean { return other.rows === this.rows && other.hatch === this.hatch }
  toDOM(): HTMLElement {
    const box = document.createElement('div')
    box.className = this.hatch ? 'pg-ops-line-fill pg-ops-line-fill-hatch' : 'pg-ops-line-fill'
    box.dataset.fill = String(this.rows)
    box.setAttribute('aria-hidden', 'true')
    for (let i = 0; i < this.rows; i += 1) box.appendChild(document.createElement('div')).textContent = '​'
    return box
  }
  override get estimatedHeight(): number { return this.rows * 18 }
}

/** Filler rows as block widgets (given directly, as CodeMirror requires for anything that changes heights). */
function fillers(state: EditorState, fills: ReadonlyMap<number, number>, hatch: boolean) {
  const builder = new RangeSetBuilder<Decoration>()
  const { doc } = state
  for (const [line, rows] of [...fills].sort(([a], [b]) => a - b)) {
    const widget = new Filler(rows, hatch)
    if (line <= doc.lines) builder.add(doc.line(line).from, doc.line(line).from, Decoration.widget({ widget, block: true, side: -1 }))
    else builder.add(doc.length, doc.length, Decoration.widget({ widget, block: true, side: 1 }))
  }
  return builder.finish()
}

function decorations(state: EditorState, marks: ReadonlyMap<number, Mark>, spans: ReadonlyMap<number, Span> | undefined) {
  const builder = new RangeSetBuilder<Decoration>()
  for (let n = 1; n <= state.doc.lines; n += 1) {
    const mark = marks.get(n)
    if (!mark) continue
    const line = state.doc.line(n)
    builder.add(line.from, line.from, tint[mark])
    const span = spans?.get(n)
    if (span && span[0] < span[1] && line.from + span[1] <= line.to) builder.add(line.from + span[0], line.from + span[1], differs)
  }
  return builder.finish()
}

export type FoldChange = { fold: boolean; from: number; to: number }

/** How long a line gone to stays outlined (the approved mock review-keypath; its fade is motion.css's pg-row-flash). */
export const FLASH_MS = 1400
type Flash = { line: number; n: number }
const setFlash = StateEffect.define<Flash | null>()
// Two names for one outline: a second flash restarts its fade (motion.css), the line keeping its element.
const flashLook = [0, 1].map((odd) => Decoration.line({ attributes: { class: odd ? 'pg-row-flash pg-row-flash-again' : 'pg-row-flash', 'data-flash': '' } }))
const flashed = StateField.define<Flash | null>({
  create: () => null,
  update: (now, tr) => tr.effects.reduce<Flash | null>((last, effect) => (effect.is(setFlash) ? effect.value : last), now),
  provide: (field) => EditorView.decorations.compute([field], (state) => {
    const one = state.field(field)
    return one && one.line <= state.doc.lines ? Decoration.set([flashLook[one.n % 2]!.range(state.doc.line(one.line).from)]) : Decoration.none
  }),
})
let flashes = 0
/** Per view, how to end the flash shown now (its timer, its scroll listener and its insets): a new jump ends it first. */
const ending = new WeakMap<EditorView, () => void>()

/** Line `n` of a view brought into view and outlined for a moment, the whole row (VaultReview's key path, mock
 *  review-keypath): out of any fold, centred, sideways to `span` (its differing characters) when given. What the search
 *  lit stays lit. */
export function flashLine(view: EditorView, n: number, span?: Span): void {
  const line = view.state.doc.line(n)
  const mine = { line: n, n: (flashes += 1) }
  const effects: StateEffect<unknown>[] = [setFlash.of(mine)]
  foldedRanges(view.state).between(line.from, line.to, (from, to) => { effects.push(unfoldEffect.of({ from, to })) })
  const range = span ? EditorSelection.range(line.from + span[1], line.from + span[0]) : EditorSelection.cursor(line.from)
  effects.push(EditorView.scrollIntoView(range, { y: 'center', x: 'nearest', xMargin: 48 }))
  // The box is drawn round the part of the row in sight (the mock's four sides), not the width scrolled past: kept so
  // while it shows, through the scroll this starts too (motion.css reads the two insets).
  const fit = (): void => {
    const content = view.contentDOM.getBoundingClientRect()
    const scroller = view.scrollDOM.getBoundingClientRect()
    const from = Math.max(scroller.left, view.dom.querySelector('.cm-gutters')?.getBoundingClientRect().right ?? scroller.left)
    view.dom.style.setProperty('--pg-flash-left', String(Math.max(0, from - content.left)))
    view.dom.style.setProperty('--pg-flash-right', String(Math.max(0, content.right - scroller.left - view.scrollDOM.clientWidth)))
  }
  ending.get(view)?.()
  view.dispatch({ effects })
  fit()
  view.scrollDOM.addEventListener('scroll', fit, { passive: true })
  // Nothing of it left behind once it is over (RECHECK-KP2 N4).
  const end = (): void => {
    clearTimeout(timer)
    view.scrollDOM.removeEventListener('scroll', fit)
    view.dom.style.removeProperty('--pg-flash-left')
    view.dom.style.removeProperty('--pg-flash-right')
    ending.delete(view)
  }
  const timer = setTimeout(() => {
    end()
    if (view.dom.isConnected && view.state.field(flashed, false) === mine) view.dispatch({ effects: setFlash.of(null) })
  }, FLASH_MS)
  ending.set(view, end)
}

export function JsonView(props: { text: string; label: string; marks?: ReadonlyMap<number, Mark>
  /** On a marked line: the characters that differ, [from, to) in it. */ spans?: ReadonlyMap<number, Span>; /** Found places, `at` the one to bring into view. */ find?: Found; testId?: string
  /** Filler rows: line -> how many go before it (past the last line: after it). */ fills?: ReadonlyMap<number, number>; hatch?: boolean
  /** The editor made (null: gone), for scrolling and folding together with another. */ onView?(view: EditorView | null): void
  /** Folds opened or closed in it. */ onFolds?(view: EditorView, changes: FoldChange[]): void
  /** On the card: how it sits in its place, or an action's look (motion.ts). */ className?: string }): ReactElement {
  const host = useRef<HTMLDivElement>(null)
  const shown = useRef<EditorView | null>(null)
  const filled = useRef(new Compartment())
  const told = useRef({ onView: props.onView, onFolds: props.onFolds })
  told.current = { onView: props.onView, onFolds: props.onFolds }
  // The text shown last: another one fades in (the card stays, what it holds changed); the first is simply there. The
  // fade comes off once it ran, so the card shown again later (back to the module) does not replay it.
  const last = useRef<string | null>(null)
  const fade = useRef(new Compartment())
  const { text, label, marks, spans } = props
  useEffect(() => {
    const replaced = last.current !== null && last.current !== text
    last.current = text
    const state = EditorState.create({
      doc: text,
      extensions: [
        ...editorBase(label),
        json(),
        theme,
        foundMarks,
        flashed,
        filled.current.of([]),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.decorations.of((view) => decorations(view.state, marks ?? new Map(), spans)),
        fade.current.of(replaced ? EditorView.editorAttributes.of({ class: 'pg-message-in' }) : []),
        EditorView.updateListener.of((update) => {
          const changes = update.transactions.flatMap((tr) => tr.effects.flatMap((effect): FoldChange[] =>
            effect.is(foldEffect) ? [{ fold: true, ...effect.value }] : effect.is(unfoldEffect) ? [{ fold: false, ...effect.value }] : []))
          if (changes.length > 0) told.current.onFolds?.(update.view, changes)
        }),
      ],
    })
    const view = new EditorView({ parent: host.current!, state })
    shown.current = view
    told.current.onView?.(view)
    return () => { shown.current = null; told.current.onView?.(null); view.destroy() }
  }, [text, label, marks, spans])
  const { fills, hatch = false } = props
  useEffect(() => {
    const view = shown.current
    if (view) view.dispatch({ effects: filled.current.reconfigure(fills && fills.size > 0 ? EditorView.decorations.of(fillers(view.state, fills, hatch)) : []) })
  }, [fills, hatch, text, label, marks, spans])
  const { find } = props
  useEffect(() => {
    const view = shown.current
    if (view && find) showFound(view, find, true)
  }, [find, text, label, marks, spans])
  const ended = (event: AnimationEvent<HTMLDivElement>): void => {
    const view = shown.current
    if (!view) return
    if (event.target === view.dom) view.dispatch({ effects: fade.current.reconfigure([]) })
    // Something on the card moved for a moment: an editor that measured itself meanwhile measures again after.
    view.requestMeasure()
  }
  // pg-json-view: nothing is typed here, so the 16 px phone text (page.css) does not apply. The line numbers are painted
  // with the card: text scrolled sideways passes behind them.
  return <div ref={host} data-testid={props.testId} onAnimationEnd={ended}
    className={cn('pg-json-view min-h-0 overflow-auto rounded-card border border-border bg-card [&>.cm-editor]:max-h-[70vh] [&_.cm-gutters]:bg-card!', props.className)} />
}
