// The product's code editor before it knows any language: CodeMirror 6 with one set of gutters, keys,
// colours and one lint look. The Client's request body starts from this.
import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, foldGutter, HighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { lintGutter } from '@codemirror/lint'
import type { Extension } from '@codemirror/state'
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers } from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { editorCspNonce } from '@/lib/csp-nonce'

const MONO = "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace"

// Every colour is a workbench token, so light and dark follow data-theme.
const theme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'transparent', color: 'var(--color-foreground)', fontSize: '13px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: MONO, lineHeight: '18px', overflow: 'auto' },
  '.cm-content': { caretColor: 'var(--color-primary)', padding: '8px 0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--color-primary)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { background: 'color-mix(in oklab, var(--color-primary) 22%, transparent)' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in oklab, var(--color-foreground) 3%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'color-mix(in oklab, var(--color-foreground) 5%, transparent)' },
  '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--color-muted-foreground)', border: 'none', paddingRight: '4px' },
  '.cm-lineNumbers .cm-gutterElement': { fontSize: '12px', minWidth: '2em', padding: '0 4px 0 8px' },
  '.cm-foldGutter .cm-gutterElement': { padding: '0 2px' },
  '.cm-matchingBracket': { backgroundColor: 'color-mix(in oklab, var(--color-success) 20%, transparent)', outline: '1px solid color-mix(in oklab, var(--color-success) 45%, transparent)' },
  '.cm-tooltip': { backgroundColor: 'var(--color-popover)', color: 'var(--color-popover-foreground)', border: '1px solid var(--color-border)', borderRadius: '6px' },
  '.cm-tooltip .cm-diagnostic': { padding: '4px 8px', fontSize: '12px' },
  '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: 'wavy underline var(--color-destructive)', textDecorationSkipInk: 'none' },
  '.cm-lintPoint-error::after': { borderBottomColor: 'var(--color-destructive)' },
  '.cm-placeholder': { color: 'var(--color-muted-foreground)', fontStyle: 'italic' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'color-mix(in oklab, var(--color-foreground) 12%, transparent)', color: 'var(--color-foreground)' },
  '.cm-completionDetail': { color: 'var(--color-muted-foreground)', fontStyle: 'normal', marginLeft: '8px' },
  '.cm-completionInfo': { padding: '4px 8px', fontSize: '12px' },
  '.cm-specialChar': { color: 'var(--color-destructive)', backgroundColor: 'color-mix(in oklab, var(--color-destructive) 14%, transparent)', fontWeight: '700' },
})

// Every Default_Ignorable_Code_Point (the renderer's set), not only CodeMirror's own list.
// Each shows as a mark in place of the character; the text keeps it.
export const HIDDEN_EDITOR_CHARS = /\p{Default_Ignorable_Code_Point}/u

const syntaxColors = HighlightStyle.define([
  { tag: tags.propertyName, color: 'var(--syntax-property, #7dd3fc)' },
  { tag: tags.string, color: 'var(--syntax-string, #86efac)' },
  { tag: tags.number, color: 'var(--syntax-number, #fda4af)' },
  { tag: tags.bool, color: 'var(--syntax-bool, #c4b5fd)' },
  { tag: tags.null, color: 'var(--syntax-null, #94a3b8)' },
  { tag: tags.punctuation, color: 'var(--syntax-punct, #94a3b8)' },
  { tag: tags.keyword, color: 'var(--syntax-bool, #c4b5fd)' },
  // A query's method name and its operators: `db.orders.find({ $set })`.
  { tag: tags.function(tags.propertyName), fontWeight: '600' },
  { tag: tags.special(tags.propertyName), color: 'var(--syntax-number, #fda4af)' },
  { tag: tags.comment, color: 'var(--color-muted-foreground)', fontStyle: 'italic' },
])

// ⌘/Ctrl+Enter and ⌘/Ctrl+I are the page's shortcuts.
const PAGE_KEYS = new Set(['Mod-Enter', 'Mod-i']) // i18n-ignore

export function editorBase(label: string): Extension[] {
  return [
    editorCspNonce(),
    lineNumbers(),
    foldGutter(),
    lintGutter(),
    highlightActiveLineGutter(),
    highlightActiveLine(),
    drawSelection(),
    highlightSpecialChars({ addSpecialChars: HIDDEN_EDITOR_CHARS }),
    history(),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    syntaxHighlighting(syntaxColors),
    theme,
    EditorView.contentAttributes.of({ 'aria-label': label }),
    // Tab indents; Escape then Tab leaves the editor (CodeMirror's tab focus mode).
    keymap.of([...closeBracketsKeymap, ...defaultKeymap.filter((binding) => !PAGE_KEYS.has(binding.key ?? '')), ...historyKeymap, indentWithTab]),
  ]
}

/**
 * Keeps a page-controlled editor apart from its page's echo. Any text the editor said since it last went
 * quiet is an answer, in whatever order it comes back, repeated text included. Only a text it never said
 * came from outside at once. Exported for its test; editors use useEditorValue.
 */
export function editorEcho(): { tell(text: string): boolean; received(value: string): boolean; answered(value: string): boolean; quiet(): void } {
  const said = new Set<string>()
  let latest: string | null = null
  return {
    /** The editor's text changed: true when the page has to hear of it. */
    tell(text) {
      if (text === latest) return false
      latest = text
      said.add(text)
      return true
    },
    /** The page's value arrived: true when it came from outside and belongs in the editor. */
    received(value) {
      if (said.has(value)) return false
      said.clear()
      latest = value
      return true
    },
    answered: (value) => value === latest,
    quiet: () => said.clear(),
  }
}

// After this long with the page holding the last text, the page's value is simply the truth again.
const QUIET_MS = 1000

/**
 * The page's value into an editor without undoing newer typing. The page's last word still wins: a reset
 * to a text typed moments ago reads as an answer, and lands once typing has gone quiet. Returns what the
 * editor's change listener asks before telling the page.
 */
export function useEditorValue(view: RefObject<EditorView | null>, value: string, write: (view: EditorView, text: string) => void): (text: string) => boolean {
  const echo = useRef(editorEcho()).current
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const current = useRef(value)
  current.current = value

  useEffect(() => {
    const apply = (): void => {
      const editor = view.current
      if (editor && echo.received(current.current) && editor.state.doc.toString() !== current.current) write(editor, current.current)
    }
    apply()
    clearTimeout(timer.current)
    if (echo.answered(value)) timer.current = setTimeout(() => { echo.quiet(); apply() }, QUIET_MS)
    return () => clearTimeout(timer.current)
  }, [value, view, write, echo])

  return useCallback((text: string) => {
    clearTimeout(timer.current)
    return echo.tell(text)
  }, [echo])
}
