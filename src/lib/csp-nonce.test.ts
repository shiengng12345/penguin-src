import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { describe, expect, it } from 'vitest'

import { editorCspNonce, styleNonce } from './csp-nonce'

describe('CodeMirror under the release CSP', () => {
  it("gives CodeMirror's injected <style> the carrier's nonce", () => {
    document.head.innerHTML = '<style data-csp-nonce-carrier nonce="n0nce"></style>'
    expect(styleNonce()).toBe('n0nce')
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    const view = new EditorView({ parent, state: EditorState.create({ doc: '{}', extensions: [editorCspNonce()] }) })
    const injected = [...document.head.querySelectorAll('style')].filter((style) => !style.hasAttribute('data-csp-nonce-carrier'))
    expect(injected.length).toBeGreaterThan(0)
    for (const style of injected) expect(style.getAttribute('nonce')).toBe('n0nce')
    view.destroy()
    document.head.innerHTML = ''
    document.body.innerHTML = ''
  })

  it('index.html carries the nonce tag, and every editor in the app takes the nonce', () => {
    const root = join(__dirname, '../..')
    expect(readFileSync(join(root, 'index.html'), 'utf8')).toMatch(/<style data-csp-nonce-carrier><\/style>/)
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? walk(path) : [path] })
    const missing = walk(join(root, 'src'))
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
      .filter((file) => /new EditorView\s*\(/.test(readFileSync(file, 'utf8')))
      .filter((file) => !/editorCspNonce\(\)|editorBase\(/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file))
    expect(missing).toEqual([])
  })
})
