// `{{` completion in the request body (CodeMirror): the same rows, ranking, editing rules and list as the plain inputs
// (variableCompletion.ts, VariableMenu). This extension decides when the list is open and which keys it takes; the
// page (BodyEditor) shows it through the `MenuBridge`.
import { Prec, type Extension } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'

import { autoClose, emptyTagAt, secondBrace, stepOver, tagAt } from './variableCompletion'
import { inMenu } from './VariableMenu'

/** The open tag at the caret, in document positions. */
export interface BodyTag { from: number; to: number; query: string }

/** The page side of the list: shown for a tag or closed (null), and the list keys while it is open. */
export interface MenuBridge {
  show(view: EditorView, tag: BodyTag | null): void
  /** ArrowUp/ArrowDown/Enter/Tab: true when the list took it (Enter and Tab only with a row highlighted). */
  key(key: string): boolean
  /** Filled in by the extension: a range that follows the editor's changes until the next `track`. */
  track?: (from: number, to: number) => () => { from: number; to: number } | null
  /** Filled in by the extension: the list closed from the page (its own state follows), or opened again at the caret. */
  reset?: (view: EditorView, reopen: boolean) => void
}

/**
 * Whether the list is open after an update: it opens when a name is typed in a tag (the generated `{{` too) or the caret
 * is moved into one, unless Escape shut it in that tag; it follows the tag while open and closes outside one.
 */
export function listState(args: { open: boolean; tagStart: number | null; typed: boolean; moved: boolean; suppressed: number | null }): boolean {
  if (args.tagStart === null) return false
  if (args.open) return true
  if (args.typed) return true
  return args.moved && args.suppressed !== args.tagStart
}

function tagAtCaret(view: EditorView): BodyTag | null {
  const { main } = view.state.selection
  if (!main.empty || view.state.selection.ranges.length > 1) return null
  const line = view.state.doc.lineAt(main.head)
  const tag = tagAt(line.text, main.head - line.from)
  return tag && { from: line.from + tag.from, to: line.from + tag.to, query: tag.query }
}

/** Typing `{{` closes the tag and opens the list; moving into a tag opens it; Escape keeps it shut in that tag; `}`
 * steps over the generated closer and Backspace removes an empty generated tag; Tab and Enter take a highlighted row. */
export function bodyVariableCompletion(bridge: MenuBridge): Extension[] {
  let open = false
  let suppressed: number | null = null
  // The end of the `}}` this editor generated, kept in place through every change.
  let closerEnd: number | null = null
  // Where the last step-over left the caret: a `}` typed right there is the second brace, taken in.
  let steppedAt: number | null = null
  // The `}` the bracket closing inserted with the last typed `{`, while nothing else has changed.
  let pairedBrace: number | null = null
  // The tag an open add form will write into, kept in place through every change.
  let pending: { from: number; to: number } | null = null
  bridge.track = (from, to) => {
    const range = { from, to }
    pending = range
    return () => (pending === range ? range : null)
  }
  const close = (view: EditorView): void => {
    if (!open) return
    open = false
    bridge.show(view, null)
  }
  bridge.reset = (view, reopen) => {
    open = false
    const tag = reopen ? tagAtCaret(view) : null
    if (!tag) return
    open = true
    bridge.show(view, tag)
  }
  const listKey = (key: string) => ({ key, run: () => open && bridge.key(key) })
  return [
    // The list's state on the editor, as CodeMirror's own completion gave it (BodyEditor sets the rest). shortcut: the role
    // stays CodeMirror's textbox (every Penguin spec finds the body by it); a combobox role is a separate a11y change.
    EditorView.contentAttributes.of({ 'aria-autocomplete': 'list' }),
    Prec.high(EditorView.inputHandler.of((view, from, to, text) => {
      if (view.state.selection.ranges.length > 1) return false
      const stepped = steppedAt
      steppedAt = null
      if (text === '}' && from === to) {
        const doc = view.state.doc.toString()
        if (secondBrace(doc, from, stepped)) return true
        const over = stepOver(doc, from, closerEnd === null ? null : { from: 0, to: closerEnd })
        if (over === null) return false
        closerEnd = null
        steppedAt = over
        view.dispatch({ selection: { anchor: over }, userEvent: 'select' })
        return true
      }
      if (text !== '{') return false
      // Only the `}` CodeMirror just paired with the first brace is taken in: on one line (`"key": {}}`) the next two
      // characters are `}}` either way, so the text alone cannot tell.
      const close = autoClose(view.state.doc.sliceString(Math.max(0, from - 2), from), pairedBrace === to ? '}' : '')
      if (!close) return false
      view.dispatch({ changes: { from, to: to + close.replaceAfter, insert: close.insert }, selection: { anchor: from + close.caret }, userEvent: 'input.type' })
      closerEnd = from + close.insert.length
      return true
    })),
    Prec.highest(keymap.of([
      // i18n-ignore: key names
      listKey('ArrowDown'), listKey('ArrowUp'), listKey('Enter'),
      // Tab takes the highlighted variable; without one it indents as before. i18n-ignore: a key name
      listKey('Tab'),
      { key: 'Backspace', run: (view) => {
        const { head, empty } = view.state.selection.main
        const tag = empty && closerEnd !== null ? emptyTagAt(view.state.doc.toString(), head) : null
        if (!tag || tag.to !== closerEnd) return false
        view.dispatch({ changes: { from: tag.from, to: tag.to }, userEvent: 'delete' })
        closerEnd = null
        return true
      } },
    ])),
    Prec.high(EditorView.domEventHandlers({
      // Escape: shut in this tag, then left to CodeMirror (the next Tab may leave the editor).
      // Only a `}` typed straight after a step-over is its second brace: any other key, a click or IME ends that.
      mousedown: () => { steppedAt = null; return false },
      compositionstart: () => { steppedAt = null; return false },
      // Into the list's popover (its add form): it stays open.
      blur: (event, view) => { steppedAt = null; if (!inMenu(event.relatedTarget)) close(view); return false },
      keydown: (event, view) => {
        if (event.key !== '}' && event.key !== 'Shift') steppedAt = null
        if (event.key !== 'Escape' || !open) return false
        suppressed = tagAtCaret(view)?.from ?? null
        close(view)
        // Only the list's: the page's Escape (cancel a call, close a dialog) is not for this one.
        event.stopPropagation()
        return false
      },
    })),
    EditorView.updateListener.of((update) => {
      if (pending && update.docChanged) {
        pending.from = update.changes.mapPos(pending.from, -1)
        pending.to = update.changes.mapPos(pending.to, 1)
      }
      if (update.docChanged) {
        let paired: number | null = null
        for (const tr of update.transactions) {
          tr.changes.iterChanges((_fromA, _toA, fromB, _toB, inserted) => { paired = tr.isUserEvent('input.type') && inserted.toString() === '{}' ? fromB + 1 : null })
        }
        pairedBrace = paired
      }
      if (closerEnd !== null && update.docChanged) closerEnd = update.changes.mapPos(closerEnd)
      // Anything that moves the caret away ends the chance of a second brace.
      if (steppedAt !== null && (update.docChanged || update.state.selection.main.head !== steppedAt)) steppedAt = null
      const typed = update.docChanged && update.transactions.some((tr) => tr.isUserEvent('input.type'))
      if (typed) suppressed = null
      if (!update.docChanged && !update.selectionSet) return
      const tag = update.view.hasFocus || open ? tagAtCaret(update.view) : null
      if (!tag) suppressed = null
      const moved = !update.docChanged && update.transactions.some((tr) => tr.isUserEvent('select'))
      if (!listState({ open, tagStart: tag?.from ?? null, typed, moved, suppressed })) { close(update.view); return }
      open = true
      bridge.show(update.view, tag)
    }),
  ]
}
