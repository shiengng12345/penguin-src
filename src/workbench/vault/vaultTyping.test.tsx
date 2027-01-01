// Typing in a secret's Edit sheet redraws the editor only (review, 2026-12-07): the page behind it, whose viewer has a
// row per line of a large secret, does not draw again for each key, and what was typed still decides what Escape does.
import { act, fireEvent, render, screen } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { beforeEach, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined }))
// Penguin's app storage and store read their values at start: none here.
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => (await tauri.answer(cmd, args)) ?? storageAtStart(cmd)),
}))
// The page's viewer of the secret, counted each time the page draws it.
const drawn = vi.hoisted(() => ({ viewer: 0 }))
vi.mock('../components/json/JsonViewer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../components/json/JsonViewer')>()
  const { createElement } = await import('react')
  return { ...real, JsonViewer: (props: Parameters<typeof real.JsonViewer>[0]) => { drawn.viewer += 1; return createElement(real.JsonViewer, props) } }
})

import { deletePersistedValue } from '@/lib/app-persistence'
import { resetOpsCache } from './opsCache'
import { OPS_LOCAL_KEY } from './opsLocal'
import { VaultPane } from './VaultPane'

// Fake values only: a secret of 500 fields.
const DATA = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`FIELD_${i}`, `value-${i}`]))
const answerVault = (cmd: string, args: Record<string, unknown>): unknown => {
  const a = args.args as Record<string, unknown> | undefined
  if (cmd === 'vault_mounts') return [{ path: 'kv', version: '2' }]
  if (cmd === 'vault_list') return ({ '': ['auth/'], 'auth/': ['uat'] } as Record<string, string[]>)[String(a?.path)] ?? []
  if (cmd === 'vault_read') return { path: String(a?.path), data: DATA, version: 12, createdTime: '2026-11-23T00:00:00Z', deleted: false, destroyed: false }
  if (cmd === 'ai_permissions_list') return []
  return undefined
}

beforeEach(() => {
  resetOpsCache()
  tauri.answer = answerVault
  deletePersistedValue(OPS_LOCAL_KEY)
})

it('a key typed in the editor does not draw the page behind it again; Escape then keeps the sheet, and the review gets the text typed', async () => {
  render(<VaultPane place={{ site: 'CP', env: 'UAT' }} vaultUrl={null} onCompare={() => undefined} />)
  fireEvent.click((await screen.findAllByTestId('vault-lane-row'))[0]!)
  fireEvent.click(screen.getAllByTestId('vault-secret-row')[0]!)
  fireEvent.click(await screen.findByTestId('vault-edit'))
  const editor = EditorView.findFromDOM(screen.getByTestId('vault-editor').querySelector<HTMLElement>('.cm-editor')!)!
  const review = screen.getByTestId('vault-review-open')
  expect(review).toBeDisabled()
  const before = drawn.viewer
  for (const key of 'xyz') {
    // Before the closing quote of the first field's value.
    const text = editor.state.doc.toString()
    const at = text.indexOf('"', text.indexOf('"value-0') + 1)
    act(() => { editor.dispatch({ changes: { from: at, insert: key } }) })
  }
  expect(drawn.viewer).toBe(before)
  // The sheet's own parts follow the text: a change to review, and the editor's frame paints its line numbers.
  expect(review).toBeEnabled()
  const content = screen.getByTestId('vault-editor').querySelector<HTMLElement>('.cm-content')!
  const frame = [...screen.getByTestId('vault-editor').querySelectorAll<HTMLElement>('[tabindex="0"]')].find((one) => one !== content && one.contains(content))!
  expect(frame).toHaveClass('[&_.cm-gutters]:bg-card!')
  // Something typed: Escape does not close the sheet (nothing is lost).
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.getByTestId('vault-sheet')).toBeInTheDocument()
  fireEvent.click(review)
  expect(screen.getByTestId('vault-review-right').textContent).toContain('"value-0xyz"')
})
