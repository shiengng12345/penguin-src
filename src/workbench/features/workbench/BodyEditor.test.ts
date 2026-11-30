import { indentLess, indentMore, insertNewlineAndIndent } from '@codemirror/commands'
import { jsonParseLinter } from '@codemirror/lang-json'
import { EditorSelection, EditorState, type Transaction } from '@codemirror/state'
import { EditorView, keymap, type ViewUpdate } from '@codemirror/view'
import { describe, expect, it, vi } from 'vitest'

import { variableTagChanges } from './variableFormat'
import { bodyEditorExtensions, formatJson, maskVariableTags, variableAt, variableJsonLinter } from './BodyEditor'

// The editor's state-level behaviour (no DOM in this suite): the commands the
// keymap binds, the linter, the format helper and the change listener.

function stateAt(doc: string, cursor: number, onChange = vi.fn()): EditorState {
  return EditorState.create({ doc, selection: EditorSelection.cursor(cursor), extensions: bodyEditorExtensions('Request body', onChange) })
}

function run(state: EditorState, command: (target: { state: EditorState; dispatch: (tr: Transaction) => void }) => boolean): EditorState {
  let next = state
  expect(command({ state, dispatch: (tr) => { next = tr.state } })).toBe(true)
  return next
}

describe('BodyEditor', () => {
  it('auto-indents after `{` + Enter and splits the bracket pair', () => {
    const next = run(stateAt('{}', 1), insertNewlineAndIndent)
    expect(next.doc.toString()).toBe('{\n  \n}')
    expect(next.selection.main.head).toBe(4)
  })

  it('indents and outdents with the Tab commands', () => {
    const indented = run(stateAt('{\n"a": 1\n}', 3), indentMore)
    expect(indented.doc.toString()).toBe('{\n  "a": 1\n}')
    expect(run(indented, indentLess).doc.toString()).toBe('{\n"a": 1\n}')
  })

  it('formats JSON with two spaces and refuses invalid JSON', () => {
    expect(formatJson('{"a":1,"b":[true,null]}')).toBe('{\n  "a": 1,\n  "b": [\n    true,\n    null\n  ]\n}')
    expect(() => formatJson('{"a":')).toThrow()
  })

  it('reports invalid JSON as a lint error and valid JSON as clean', () => {
    const lint = jsonParseLinter()
    const bad = lint({ state: stateAt('{"a": }', 0) } as unknown as EditorView)
    expect(bad).toHaveLength(1)
    expect(bad[0].severity).toBe('error')
    expect(lint({ state: stateAt('{"a": 1}', 0) } as unknown as EditorView)).toHaveLength(0)
  })

  it('lints a body with bare {{ NAME }} values as valid: a send fills tags before it parses', () => {
    const lint = (doc: string) => variableJsonLinter({ state: stateAt(doc, 0) } as unknown as EditorView)
    expect(lint('{\n  "key": {{ HELLO }}\n}')).toHaveLength(0)
    expect(lint('{"a": {{A}}{{B}}, "b": "x {{ C }} y", "c": [{{ D }}, -{{E}}], "d": {{  }}}')).toHaveLength(0)
    expect(lint('{"a": "say \\"{{ N }}\\"", "b": {{ M }}}')).toHaveLength(0)
    // Same length, same lines, nothing else touched.
    const text = '{"a": {{ HELLO }},\n "b": "{{X}}"}'
    expect(maskVariableTags(text)).toBe('{"a": 0          ,\n "b": "xxxxx"}')
    expect(maskVariableTags('{{{ X }}}')).toBe('{{{ X }}}')
  })

  it('still reports a real JSON error, at its own place in the body', () => {
    // A missing comma after a tag: the error sits on the next key, where it is in the body (not in the masked text).
    const doc = '{"a": {{ HELLO }} "b": 1}'
    const found = variableJsonLinter({ state: stateAt(doc, 0) } as unknown as EditorView)
    expect(found).toHaveLength(1)
    expect(found[0]!.severity).toBe('error')
    expect(found[0]!.from).toBe(doc.indexOf('"b"'))
    const two = '{"a": {{ A }},\n "b": {{ B }} "c": 2}'
    expect(variableJsonLinter({ state: stateAt(two, 0) } as unknown as EditorView)[0]!.from).toBe(two.indexOf('"c"'))
    // An error with no position in its message is still an error.
    expect(variableJsonLinter({ state: stateAt('{"a": {{ A }}, "b": }', 0) } as unknown as EditorView)).toHaveLength(1)
  })

  it('calls onChange with the new text when the document changes', () => {
    const onChange = vi.fn()
    const state = stateAt('{}', 1, onChange)
    const tr = state.update({ changes: { from: 1, insert: '"a": 1' } })
    for (const listener of tr.state.facet(EditorView.updateListener)) {
      listener({ docChanged: true, state: tr.state, transactions: [tr] } as unknown as ViewUpdate)
    }
    expect(onChange).toHaveBeenCalledWith('{"a": 1}')
  })

  it('labels the editable content and leaves ⌘/Ctrl+Enter to the page', () => {
    const state = stateAt('{}', 0)
    expect(state.facet(EditorView.contentAttributes).some((attrs) => typeof attrs !== 'function' && attrs['aria-label'] === 'Request body')).toBe(true)
    const keys = state.facet(keymap).flat().map((binding) => binding.key)
    expect(keys).toContain('Tab')
    expect(keys).not.toContain('Mod-Enter')
    expect(keys).not.toContain('Mod-i')
  })

  it('changes only the variable tags, and the caret follows them', () => {
    const doc = '{ "a":  {{A}},\n\t"b": "x {{  B }} y" , "u": "{{ U"}'
    const state = stateAt(doc, doc.length)
    const next = state.update({ changes: variableTagChanges(doc) }).state
    expect(next.doc.toString()).toBe('{ "a":  {{ A }},\n\t"b": "x {{ B }} y" , "u": "{{ U"}')
    expect(next.selection.main.head).toBe(next.doc.length)
  })
  it('finds the variable under the pointer, and only there', () => {
    const line = '  "a": "{{ KEY }}", "b": "{{OTHER}}"'
    expect(variableAt(line, line.indexOf('KEY'))).toEqual({ name: 'KEY', from: line.indexOf('{{ KEY'), to: line.indexOf('{{ KEY') + 9 })
    expect(variableAt(line, line.indexOf('OTHER'))?.name).toBe('OTHER')
    expect(variableAt(line, 1)).toBeNull()
    expect(variableAt('{{ }}', 2)).toBeNull()
  })
})
