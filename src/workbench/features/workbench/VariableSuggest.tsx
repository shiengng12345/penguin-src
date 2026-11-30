// `{{` completion in Penguin's plain inputs (URL, Service path, header value): every VariableInput under a
// VariableCompletionContext gets it; the body editor has its own CodeMirror source over the same rows.
import { createContext, useContext, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'

import { useComboList } from './useComboList'
import { autoClose, emptyTagAt, offersAdd, pickName, sameTag, rankRows, secondBrace, stepOver, tagAt, type OpenTag } from './variableCompletion'
import { inMenu, placeAt, VariableMenu, type MenuPlace, type VariableCompletionValue } from './VariableMenu'

export type { VariableCompletionValue } from './VariableMenu'

export const VariableCompletionContext = createContext<VariableCompletionValue | null>(null)

/** Where the caret's tag starts on screen (the text before it measured in the input's own font); below the field, or
 * above it when the window has more room there; never taller than the room it has. */
function anchorOf(input: HTMLInputElement, from: number): MenuPlace {
  const style = getComputedStyle(input)
  const context = document.createElement('canvas').getContext('2d')
  const width = (text: string): number => { if (!context) return 0; context.font = style.font; return context.measureText(text).width }
  const box = input.getBoundingClientRect()
  const inner = box.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
  const centred = style.textAlign === 'center' ? Math.max(0, (inner - width(input.value)) / 2) : 0
  const left = box.left + parseFloat(style.paddingLeft) + centred + width(input.value.slice(0, from)) - input.scrollLeft
  return placeAt({ left, top: box.top, bottom: box.bottom })
}

/** Puts `text` over the selection the way typing does, so the browser's undo takes it back as one step. */
function typeText(input: HTMLInputElement, text: string): boolean {
  input.focus()
  try { return document.execCommand('insertText', false, text) } catch { return false }
}

/**
 * The completion of one plain input: key and event handlers to spread on it, and the list to render beside it.
 * `setValue` is the fallback when the browser cannot type for us (no undo step then).
 */
export function useVariableCompletion(input: RefObject<HTMLInputElement | null>, setValue: (text: string, caret: number) => void) {
  const context = useContext(VariableCompletionContext)
  const [tag, setTag] = useState<OpenTag | null>(null)
  // Escape keeps the list shut in that tag until the person types there or leaves it.
  const suppressed = useRef<number | null>(null)
  // The ` }}` this field wrote itself, as its distance from the end (typing the name before it keeps that): only that
  // is stepped over or removed whole.
  const closer = useRef<number | null>(null)
  const closerEnd = (text: string): { from: number; to: number } | null => {
    if (closer.current === null) return null
    const to = text.length - closer.current
    return text.slice(to - 2, to) === '}}' ? { from: 0, to } : null
  }
  // The field just after a step-over: a `}` typed next, with nothing else between, is the second brace. Any click, input,
  // blur or composition ends it, and so does any other key.
  const stepped = useRef<{ value: string; caret: number } | null>(null)
  // A paste, undo or redo moves the caret without asking for the list.
  const quiet = useRef(false)
  const rows = context ? rankRows(context.rows, tag?.query ?? '') : []
  const pick = (name: string): void => {
    const element = input.current
    if (!element || !tag) return
    const next = pickName(element.value, tag, name)
    element.setSelectionRange(tag.from, tag.to)
    if (!typeText(element, `{{ ${name} }}`)) setValue(next.text, next.caret)
    closer.current = null
    setTag(null)
  }
  // "Add NAME", last: the form opens in a centred popup; the tag's place is kept for when it saves.
  const [adding, setAdding] = useState<{ name: string; from: number; typed: string } | null>(null)
  const adds = context?.add && offersAdd(rows, tag?.query ?? '') ? 1 : 0
  const add = (): void => {
    const element = input.current
    if (!element || !tag || !context?.add) return
    closer.current = null
    setAdding({ name: tag.query, from: tag.from, typed: element.value })
  }
  /** The form closed: with the saved name, the tag is written where it was typed. */
  const finish = (name: string | null, refocus: boolean): void => {
    const element = input.current
    const was = adding
    setAdding(null)
    setTag(null)
    if (!element?.isConnected || !was) return
    if (refocus || name) element.focus()
    // The blur may have re-spaced the field's tags: the same tag, found again.
    const now = name ? sameTag(was.typed, was.from, element.value) : null
    if (!name || !now) return
    element.setSelectionRange(now.from, now.to)
    const next = pickName(element.value, now, name)
    if (!typeText(element, `{{ ${name} }}`)) setValue(next.text, next.caret)
  }
  // Another tab or place: whatever was open is not about it.
  useEffect(() => { setAdding(null); setTag(null) }, [context?.scope])
  const choose = (index: number): void => { if (index < rows.length) pick(rows[index]!.name); else add() }
  const combo = useComboList({ count: rows.length + adds, resetKey: `${tag?.from}:${tag?.query}`, onPick: choose, first: tag?.query ? 0 : -1, onEscape: () => { suppressed.current = tag?.from ?? null; setTag(null) } })
  const refresh = (): void => {
    const element = input.current
    if (!context || !element || document.activeElement !== element || quiet.current) { setTag(null); return }
    const start = element.selectionStart ?? 0
    const found = start === element.selectionEnd ? tagAt(element.value, start) : null
    if (!found) suppressed.current = null
    setTag(found && suppressed.current !== found.from ? found : null)
  }
  /** A paste the field formats itself (no input event): the list stays shut until the next key or click. */
  const pasted = (): void => { stepped.current = null; quiet.current = true; setTag(null) }
  if (!context) return { open: false, handlers: {}, list: null, pasted }
  const open = tag !== null || adding !== null
  // A modifier alone (Shift, Ctrl, Alt, Meta) moves nothing: it neither ends a paste's quiet nor asks for the list.
  const modifierOnly = (key: string): boolean => key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta'
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    const element = event.currentTarget
    if (event.nativeEvent.isComposing || modifierOnly(event.key)) return
    quiet.current = false
    const steppedTo = stepped.current?.value === element.value ? stepped.current.caret : null
    stepped.current = null
    const start = element.selectionStart ?? 0
    const collapsed = start === element.selectionEnd
    if (event.key === '{' && !event.metaKey && !event.ctrlKey) {
      const value = element.value
      const before = value.slice(0, start)
      const end = element.selectionEnd ?? start
      const close = autoClose(before, value.slice(end))
      if (close) {
        event.preventDefault()
        // What follows the selection stays after the closer: its length places the closer whatever is typed before it.
        closer.current = value.length - end
        if (!typeText(element, close.insert)) setValue(before + close.insert + value.slice(end), start + close.caret)
        else element.setSelectionRange(start + close.caret, start + close.caret)
        suppressed.current = null
        requestAnimationFrame(refresh)
        return
      }
    }
    if (event.key === '}' && collapsed) {
      if (secondBrace(element.value, start, steppedTo)) { event.preventDefault(); return }
      const to = stepOver(element.value, start, closerEnd(element.value))
      if (to !== null) {
        event.preventDefault()
        element.setSelectionRange(to, to)
        closer.current = null
        stepped.current = { value: element.value, caret: to }
        requestAnimationFrame(refresh)
        return
      }
    }
    if (event.key === 'Backspace' && collapsed && closer.current !== null) {
      const empty = emptyTagAt(element.value, start)
      if (empty && empty.to === closerEnd(element.value)?.to) {
        event.preventDefault()
        element.setSelectionRange(empty.from, empty.to)
        if (!typeText(element, '')) setValue(element.value.slice(0, empty.from) + element.value.slice(empty.to), empty.from)
        closer.current = null
        setTag(null)
        return
      }
    }
    if (open && rows.length + adds > 0 && event.key === 'Tab' && !event.shiftKey && combo.active >= 0) {
      event.preventDefault()
      choose(combo.active)
      return
    }
    if (open) combo.inputProps.onKeyDown(event)
  }
  const handlers = {
    role: 'combobox' as const,
    'aria-autocomplete': 'list' as const,
    'aria-expanded': open,
    'aria-controls': open && !adding ? combo.listProps.id : undefined,
    'aria-activedescendant': open && !adding && combo.active >= 0 ? `${combo.listProps.id}-option-${combo.active}` : undefined,
    onKeyDown,
    // The list's own keys were handled on the way down; any other key may have moved the caret.
    onKeyUp: (event: KeyboardEvent<HTMLInputElement>) => {
      const listKey = event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === 'Escape' || event.key === 'Tab'
      if (!listKey && !modifierOnly(event.key)) refresh()
    },
    onClick: () => { stepped.current = null; quiet.current = false; refresh() },
    onCompositionStart: () => { stepped.current = null },
    onInput: (event: { nativeEvent: Event }) => {
      stepped.current = null
      const kind = (event.nativeEvent as InputEvent).inputType ?? ''
      quiet.current = kind === 'insertFromPaste' || kind.startsWith('history')
      if (quiet.current) { setTag(null); return }
      // Typing in a tag asks for the list again, even after Escape there.
      suppressed.current = null
      requestAnimationFrame(refresh)
    },
    // Into the list's popover (its add form): it stays open.
    onBlur: (event: { relatedTarget: EventTarget | null }) => { stepped.current = null; if (!inMenu(event.relatedTarget)) setTag(null) },
  }
  const element = input.current
  const from = tag?.from ?? adding?.from ?? 0
  const list = open && element
    ? <VariableMenu place={() => (element.isConnected ? anchorOf(element, from) : null)} query={adding?.name ?? tag?.query ?? ''} rows={rows} adds={adds > 0} context={context} combo={combo}
        adding={adding?.name ?? null} ownerSelector={`#${CSS.escape(fieldId(element))}`}
        onSaved={(name) => finish(name, true)} onClose={(refocus) => finish(null, refocus)} />
    : null
  return { open, handlers, list, pasted }
}

/** The field's id (one is given when it has none): a click on it is not away from its add form. */
function fieldId(element: HTMLElement): string {
  if (!element.id) element.id = `pg-var-field-${Math.random().toString(36).slice(2, 10)}`
  return element.id
}
