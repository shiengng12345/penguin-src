// A JSON text shown, not edited: the Client body editor's look (line numbers, colours, folding) read-only, with
// whole lines tinted for a side-by-side diff. Values show in full; nothing is masked.
import { useEffect, useRef, type AnimationEvent, type ReactElement } from 'react'
import { json } from '@codemirror/lang-json'
import { unfoldAll } from '@codemirror/language'
import { Compartment, EditorState, RangeSetBuilder } from '@codemirror/state'
import { Decoration, EditorView } from '@codemirror/view'

import { editorBase } from '../components/page/codeEditorBase'
import { cn } from '../features/workbench/cn'
import type { Mark } from './vaultJson'

const tint = {
  removed: Decoration.line({ attributes: { class: 'pg-ops-line-removed', 'data-mark': 'removed' } }),
  changed: Decoration.line({ attributes: { class: 'pg-ops-line-changed', 'data-mark': 'changed' } }),
  added: Decoration.line({ attributes: { class: 'pg-ops-line-added', 'data-mark': 'added' } }),
}

const found = Decoration.mark({ class: 'pg-ops-found' })
const foundHere = Decoration.mark({ class: 'pg-ops-found pg-ops-found-here' })

const theme = EditorView.theme({
  '.pg-ops-line-removed': { backgroundColor: 'color-mix(in oklab, var(--color-destructive) 12%, transparent)' },
  '.pg-ops-line-changed': { backgroundColor: 'color-mix(in oklab, var(--color-warning, #d97706) 14%, transparent)' },
  '.pg-ops-found': { backgroundColor: 'color-mix(in oklab, var(--color-warning, #d97706) 34%, transparent)', borderRadius: '3px' },
  '.pg-ops-found-here': { outline: '1.5px solid var(--color-warning, #d97706)' },
  '.pg-ops-line-added': { backgroundColor: 'color-mix(in oklab, var(--color-success) 14%, transparent)' },
})

function decorations(state: EditorState, marks: ReadonlyMap<number, Mark>) {
  const builder = new RangeSetBuilder<Decoration>()
  for (let line = 1; line <= state.doc.lines; line += 1) {
    const mark = marks.get(line)
    if (mark) builder.add(state.doc.line(line).from, state.doc.line(line).from, tint[mark])
  }
  return builder.finish()
}

export function JsonView(props: { text: string; label: string; marks?: ReadonlyMap<number, Mark>; /** Found places, `at` the one in view. */ find?: { matches: ReadonlyArray<{ from: number; to: number }>; at: number }; testId?: string
  /** On the card: how it sits in its place, or an action's look (motion.ts). */ className?: string }): ReactElement {
  const host = useRef<HTMLDivElement>(null)
  const shown = useRef<EditorView | null>(null)
  const places = useRef(new Compartment())
  // The text shown last: another one fades in (the card stays, what it holds changed); the first is simply there. The
  // fade comes off once it ran, so the card shown again later (back to the module) does not replay it.
  const last = useRef<string | null>(null)
  const fade = useRef(new Compartment())
  const { text, label, marks } = props
  useEffect(() => {
    const replaced = last.current !== null && last.current !== text
    last.current = text
    const state = EditorState.create({
      doc: text,
      extensions: [
        ...editorBase(label),
        json(),
        theme,
        places.current.of([]),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.decorations.of((view) => decorations(view.state, marks ?? new Map())),
        fade.current.of(replaced ? EditorView.editorAttributes.of({ class: 'pg-message-in' }) : []),
      ],
    })
    const view = new EditorView({ parent: host.current!, state })
    shown.current = view
    return () => { shown.current = null; view.destroy() }
  }, [text, label, marks])
  const { find } = props
  useEffect(() => {
    const view = shown.current
    if (!view || !find) return
    const builder = new RangeSetBuilder<Decoration>()
    find.matches.forEach((one, index) => builder.add(one.from, one.to, index === find.at ? foundHere : found))
    view.dispatch({ effects: places.current.reconfigure(EditorView.decorations.of(builder.finish())) })
    const here = find.matches[find.at]
    if (!here) return
    // A folded block may hide it.
    unfoldAll(view)
    view.dispatch({ effects: EditorView.scrollIntoView(here.from, { y: 'center' }) })
  }, [find, text, label, marks])
  const ended = (event: AnimationEvent<HTMLDivElement>): void => {
    const view = shown.current
    if (!view) return
    if (event.target === view.dom) view.dispatch({ effects: fade.current.reconfigure([]) })
    // Something on the card moved for a moment: an editor that measured itself meanwhile measures again after.
    view.requestMeasure()
  }
  return <div ref={host} data-testid={props.testId} onAnimationEnd={ended}
    className={cn('min-h-0 overflow-auto rounded-card border border-border bg-card [&>.cm-editor]:max-h-[70vh]', props.className)} />
}
