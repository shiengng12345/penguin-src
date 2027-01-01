import { useContext, useEffect, useRef, useState, type ReactElement } from 'react'
import { isolateHistory } from '@codemirror/commands'
import { json, jsonParseLinter } from '@codemirror/lang-json'
import { linter } from '@codemirror/lint'
import { EditorState, StateEffect, StateField, type Extension } from '@codemirror/state'
import { Decoration, EditorView, hoverTooltip, MatchDecorator, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view'

import { editorBase, foundMarks, showFound, useEditorValue, type Found } from '../../components/page/codeEditorBase'
import { bodyVariableCompletion, type BodyTag, type MenuBridge } from './bodyVariableCompletion'
import { useComboList } from './useComboList'
import { offersAdd, rankRows } from './variableCompletion'
import { placeAt, VariableMenu } from './VariableMenu'
import { EMPTY_BODY } from './emptyBody'
import { VariableCompletionContext } from './VariableSuggest'
import { variableColor, variableTagChanges } from './variableFormat'
import { formatExact } from '../../lib/exactJson'

// Penguin's JSON body editor (src/components/ui/json-editor.tsx), for the workbench:
// CodeMirror 6 with the same gutters, keys, colours and lint. Not ported: the
// field autocompletion, the search keys, and the re-format on every Enter
// (it rewrote the user's own layout); Enter here is CodeMirror's
// newline-and-indent, which splits `{}` the same way.

/** Penguin's format button: two-space JSON. Throws on invalid JSON. */
export const formatJson = formatExact

/** Formats only where a variable tag sits; the caret and everything else follow CodeMirror's own mapping. */
/** A `{{ NAME }}` at this place in a line: its name and where it starts and ends; `null` elsewhere. */
export function variableAt(line: string, offset: number): { name: string; from: number; to: number } | null {
  for (const match of line.matchAll(/\{\{\s*([^{}\s][^{}]*?)\s*\}\}/g)) {
    const from = match.index
    const to = from + match[0].length
    if (offset >= from && offset <= to) return { name: match[1]!, from, to }
  }
  return null
}

/**
 * The body with every `{{ NAME }}` (or empty `{{  }}`) masked as JSON of the same length, for the linter: a send
 * fills tags before it parses, so `"key": {{ N }}` is valid. Outside a string a
 * tag becomes `0` and spaces (a run of tags one value), inside one `x`s; every other character stays where it was.
 */
export function maskVariableTags(text: string): string {
  const tag = /\{\{\s*\w*\s*\}\}/y
  let out = ''
  let inString = false
  let afterTag = false
  for (let at = 0; at < text.length;) {
    tag.lastIndex = at
    const found = text[at] === '{' && text[at - 1] !== '{' ? tag.exec(text) : null
    if (found) {
      const length = found[0].length
      out += inString ? 'x'.repeat(length) : (afterTag ? '' : '0').padEnd(length, ' ')
      afterTag = !inString
      at += length
      continue
    }
    const char = text[at]!
    if (inString && char === '\\') {
      out += text.slice(at, at + 2)
      at += 2
      continue
    }
    if (char === '"') inString = !inString
    if (!/\s/.test(char)) afterTag = false
    out += char
    at += 1
  }
  return out
}

/** Penguin's JSON lint over the masked body: positions are the body's own, real errors still show. */
export const variableJsonLinter = (view: EditorView) => jsonParseLinter()({ state: EditorState.create({ doc: maskVariableTags(view.state.doc.toString()) }) } as EditorView)

/** Hovering a `{{ NAME }}` shows its value, as the URL bar does. */
function variableHover(valueOf: (name: string) => string | undefined): Extension {
  return hoverTooltip((view, pos) => {
    const line = view.state.doc.lineAt(pos)
    const found = variableAt(line.text, pos - line.from)
    const value = found && valueOf(found.name)
    if (!found || !value) return null
    return {
      pos: line.from + found.from,
      end: line.from + found.to,
      above: true,
      create: () => {
        const dom = document.createElement('div')
        dom.className = 'pg-body-variable-tip'
        dom.textContent = value
        return { dom }
      },
    }
  })
}

/** Dispatched when the environment changes: the marks are coloured again without a text change. */
export const variablesChanged = StateEffect.define<null>()

/** Every visible `{{ NAME }}` coloured by state, the same rule as the URL bar's chips. */
function variableMarks(isEmpty: (name: string) => boolean): Extension {
  const decorator = new MatchDecorator({
    regexp: /(?<!\{)\{\{\s*(\w+)\s*\}\}/g,
    decoration: (match) => {
      const empty = isEmpty(match[1]!)
      return Decoration.mark({ class: variableColor(empty), attributes: { 'data-pg-variable': empty ? 'empty' : 'filled' } })
    },
  })
  return ViewPlugin.fromClass(class {
    marks: DecorationSet
    constructor(view: EditorView) { this.marks = decorator.createDeco(view) }
    update(update: ViewUpdate): void {
      if (update.docChanged || update.viewportChanged || update.transactions.some((tr) => tr.effects.some((effect) => effect.is(variablesChanged)))) this.marks = decorator.createDeco(update.view)
    }
  }, { decorations: (plugin) => plugin.marks })
}

/** A place in the text a check found something at: red for what stops a send, amber for a warning. */
/** `current`: the one a person just went to from its row, outlined. */
export interface BodyMark { from: number; to: number; level: 'block' | 'warn'; current?: boolean }

const marksSet = StateEffect.define<readonly BodyMark[]>()

/** The marks the page hands over, wavy underlined. Any edit takes them off: the text is no longer what was checked. */
const checkMarks = StateField.define({
  create: () => Decoration.none,
  update(marks, tr) {
    for (const effect of tr.effects) {
      if (!effect.is(marksSet)) continue
      const fits = effect.value.filter((one) => one.from < one.to && one.to <= tr.state.doc.length)
      return Decoration.set([...fits].sort((a, b) => a.from - b.from).map((one) => Decoration.mark({
        class: `${one.level === 'block' ? 'pg-check-block' : 'pg-check-warn'}${one.current ? ' pg-check-current' : ''}`,
        attributes: { 'data-pg-problem': one.level },
      }).range(one.from, one.to)))
    }
    return tr.docChanged ? Decoration.none : marks
  },
  provide: (field) => EditorView.decorations.from(field),
})

const checkMarkTheme = EditorView.baseTheme({
  '.pg-check-block': { textDecoration: 'underline wavy var(--color-destructive)', textDecorationThickness: '1.5px', textUnderlineOffset: '3px', backgroundColor: 'color-mix(in oklch, var(--color-destructive) 12%, transparent)' },
  '.pg-check-warn': { textDecoration: 'underline wavy var(--color-warning)', textDecorationThickness: '1.5px', textUnderlineOffset: '3px', backgroundColor: 'color-mix(in oklch, var(--color-warning) 14%, transparent)' },
  '.pg-check-block.pg-check-current': { outline: '2px solid var(--color-destructive)', outlineOffset: '1px' },
  '.pg-check-warn.pg-check-current': { outline: '2px solid var(--color-warning)', outlineOffset: '1px' },
})

function formatTags(view: EditorView): void {
  const changes = variableTagChanges(view.state.doc.toString())
  if (changes.length > 0) view.dispatch({ changes })
}

export function bodyEditorExtensions(label: string, onChange: (value: string) => void, valueOf: (name: string) => string | undefined = () => undefined, isEmpty: (name: string) => boolean = () => false, menu?: MenuBridge): Extension[] {
  let edited = false
  let pressed = false
  return [
    ...editorBase(label),
    json(),
    linter(variableJsonLinter),
    variableHover(valueOf),
    variableMarks(isEmpty),
    checkMarks,
    checkMarkTheme,
    foundMarks,
    ...(menu ? bodyVariableCompletion(menu) : []),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) onChange(update.state.doc.toString())
      // A typed or pasted change only: format, reset and imports carry no user event.
      if (update.transactions.some((tr) => tr.docChanged && tr.isUserEvent('input') || tr.isUserEvent('delete'))) edited = true
      if (update.transactions.some((tr) => tr.isUserEvent('input.paste'))) formatTags(update.view)
    }),
    EditorView.domEventHandlers({
      // A click places its caret when the button comes up: move it after that.
      // pointerdown: CodeMirror's own mousedown may already have focused the editor.
      pointerdown: () => {
        pressed = true
        window.addEventListener('mouseup', () => { pressed = false }, { once: true })
      },
      focus: (_event, view) => {
        const toMiddleLine = (): void => {
          if (view.dom.isConnected && view.state.doc.toString() === EMPTY_BODY) view.dispatch({ selection: { anchor: EMPTY_BODY.indexOf('\n') + 3 } })
        }
        if (pressed) window.addEventListener('mouseup', toMiddleLine, { once: true })
        else toMiddleLine()
      },
      blur: (_event, view) => {
        if (edited) formatTags(view)
        edited = false
      },
    }),
  ]
}

// Format, reset and imports change the value from outside: replace the text as its own undo step.
const replaceAsItsOwnStep = (view: EditorView, text: string): void => {
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, annotations: isolateHistory.of('full') })
}

/** The request body editor; mount one per tab (`key`) so undo stays per tab. */
export function BodyEditor(props: {
  value: string
  onChange: (value: string) => void
  label: string
  valueOf?: (name: string) => string
  isEmpty?: (name: string) => boolean
  variablesKey?: string
  /** Places a check found something at, in this text. */
  marks?: readonly BodyMark[]
  /** Puts the caret inside this place and scrolls to it, once per `n`. */
  focus?: { from: number; to: number; n: number } | null
  /** A search's matches lit; the current one is brought into view once per `n` (typing in the text never scrolls). */
  find?: Found & { n: number }
}): ReactElement {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const onChange = useRef(props.onChange)
  onChange.current = props.onChange
  const valueOf = useRef(props.valueOf)
  valueOf.current = props.valueOf
  const isEmpty = useRef(props.isEmpty)
  isEmpty.current = props.isEmpty
  const value = useRef(props.value)
  value.current = props.value
  // `{{` completion over the page's variables: the same list as the plain inputs (VariableMenu).
  const completion = useContext(VariableCompletionContext)
  const completes = completion !== null
  const [tag, setTag] = useState<BodyTag | null>(null)
  // "Add NAME": the form in its centred popup, and where its tag is (it follows the blur's formatting).
  const [adding, setAdding] = useState<{ name: string; where: () => { from: number; to: number } | null } | null>(null)
  const addingNow = useRef(adding)
  addingNow.current = adding
  const query = adding?.name ?? tag?.query ?? ''
  const rows = completion ? rankRows(completion.rows, query) : []
  const adds = completion?.add && offersAdd(rows, query) ? 1 : 0
  /** Writes `{{ NAME }}` over `range` (a tag) and puts the caret after it. */
  const write = (name: string, range: { from: number; to: number }): void => {
    const editor = view.current
    if (!editor) return
    const insert = `{{ ${name} }}`
    editor.dispatch({ changes: { ...range, insert }, selection: { anchor: range.from + insert.length }, userEvent: 'input.complete' })
  }
  const bridge = useRef<MenuBridge>({ show: () => undefined, key: () => false })
  const choose = (index: number): void => {
    if (!tag) return
    if (index < rows.length) { write(rows[index]!.name, tag); return }
    const where = bridge.current.track?.(tag.from, tag.to)
    if (where) setAdding({ name: tag.query, where })
  }
  const combo = useComboList({ count: rows.length + adds, resetKey: `${tag?.from}:${tag?.query}`, first: tag?.query ? 0 : -1, onPick: choose, onEscape: () => setTag(null) })
  // The extension asks through the bridge; it reads this render's list.
  bridge.current.show = (_view, next) => { if (!addingNow.current) setTag(next) }
  // i18n-ignore: key names
  bridge.current.key = (key) => (key === 'Tab' ? combo.active >= 0 && combo.press('Enter') : combo.press(key))
  /** The form closed: with the saved name, the tag is written where it now is (while it is still a tag). */
  const finish = (name: string | null, refocus: boolean): void => {
    const range = adding?.where()
    setAdding(null)
    setTag(null)
    const editor = view.current
    if (editor) bridge.current.reset?.(editor, false)
    if (!editor?.dom.isConnected) return
    if (name && range && /^\{\{\s*\w*\s*(\}\})?$/.test(editor.state.sliceDoc(range.from, range.to))) write(name, range)
    if (refocus || name) editor.focus()
  }
  // Another tab or place: whatever was open is not about it.
  useEffect(() => { setAdding(null); setTag(null); if (view.current) bridge.current.reset?.(view.current, false) }, [completion?.scope])
  const open = completion !== null && (tag !== null || adding !== null)
  // The editor is the list's combobox, as a plain input is.
  useEffect(() => {
    const content = view.current?.contentDOM
    if (!content) return
    const set = (name: string, on: string | undefined): void => { if (on === undefined) content.removeAttribute(name); else content.setAttribute(name, on) }
    set('aria-expanded', completes ? String(open) : undefined)
    set('aria-controls', open && !adding ? combo.listProps.id : undefined)
    set('aria-activedescendant', open && !adding && combo.active >= 0 ? `${combo.listProps.id}-option-${combo.active}` : undefined)
  })
  const tell = useEditorValue(view, props.value, replaceAsItsOwnStep)

  useEffect(() => {
    const created = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: value.current,
        extensions: bodyEditorExtensions(props.label, (text) => {
          if (tell(text)) onChange.current(text)
        }, (name) => valueOf.current?.(name), (name) => isEmpty.current?.(name) ?? false, completes ? bridge.current : undefined),
      }),
    })
    view.current = created
    return () => {
      created.destroy()
      view.current = null
    }
  }, [props.label, tell, completes])

  const at = adding?.where()?.from ?? tag?.from ?? 0
  const list = open && completion && view.current
    ? <VariableMenu place={() => { const box = view.current?.coordsAtPos(at); return box ? placeAt(box) : null }} query={query} rows={rows} adds={adds > 0} context={completion} combo={combo}
        adding={adding?.name ?? null} enterIsNewline ownerSelector='[data-testid="client-body-editor"]'
        onSaved={(name) => finish(name, true)} onClose={(refocus) => finish(null, refocus)} />
    : null

  const marksKey = JSON.stringify(props.marks ?? [])
  useEffect(() => {
    view.current?.dispatch({ effects: marksSet.of(props.marks ?? []) })
  }, [marksKey]) // eslint-disable-line react-hooks/exhaustive-deps -- the marks, by value
  const focusAt = useRef(props.focus)
  focusAt.current = props.focus
  useEffect(() => {
    const editor = view.current
    const at = focusAt.current
    if (!editor || !at || at.to > editor.state.doc.length) return
    editor.dispatch({ selection: { anchor: Math.min(at.from + 1, at.to) }, effects: EditorView.scrollIntoView(at.from, { y: 'center' }) })
    editor.focus()
  }, [props.focus?.n])

  const scrolledFor = useRef<number | null>(null)
  useEffect(() => {
    const editor = view.current
    const find = props.find
    if (!editor || !find) return
    showFound(editor, find, scrolledFor.current !== find.n)
    scrolledFor.current = find.n
  }, [props.find])

  // The environment changed: the same text, coloured again.
  useEffect(() => { view.current?.dispatch({ effects: variablesChanged.of(null) }) }, [props.variablesKey])

  return <><div ref={host} data-testid="client-body-editor" className="flex min-h-[160px] flex-1 flex-col overflow-hidden [&>.cm-editor]:min-h-0 [&>.cm-editor]:flex-1" />{list}</>
}
