import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { en as EN } from '../../lib/i18n/en'
import { zh as ZH } from '../../lib/i18n/zh'
import { setLanguage } from '../../lib/i18n'
import { Notifications } from '../page/Notifications'
import { JsonViewer } from './JsonViewer'

const DATA = {
  ADMIN_JWT: { JWT_KEY: 'demo-jwt-key', EXPIRES_IN: '8h' },
  FEATURE_FLAGS: { newCashier: true, riskV2: false },
  CALLBACK_URL: 'https://callback.example.invalid/api/v2/notify?source=admin&retry=3',
  PORT: 5432,
}

const written: string[] = []
beforeEach(() => {
  setLanguage('en', { remember: false })
  written.length = 0
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async (text: string) => { written.push(text) }) } })
})

const rows = (): HTMLElement[] => screen.getAllByTestId('json-row')
const rowOf = (path: string): HTMLElement => rows().find((row) => row.dataset.path === path && !row.dataset.close)!
const flush = () => act(async () => { await Promise.resolve() })

describe('JsonViewer', () => {
  it('shows one row per line, one line each by default (no wrapping), and a click opens a long row', () => {
    render(<JsonViewer value={DATA} label="admin" />)
    expect(rows()).toHaveLength(12)
    const url = rowOf('CALLBACK_URL')
    expect(url.dataset.wrap).toBe('off')
    fireEvent.click(url)
    expect(rowOf('CALLBACK_URL').dataset.wrap).toBe('on')
    fireEvent.click(screen.getByRole('button', { name: EN['json.wrap'] }))
    expect(rowOf('PORT').dataset.wrap).toBe('on')
  })

  it('a page that wants it starts with long lines wrapped, leaves the status line to its own status bar, and draws edge to edge with the key count', () => {
    render(<JsonViewer value={DATA} label="admin" wrapStart statusBar={false} edge />)
    expect(rowOf('CALLBACK_URL').dataset.wrap).toBe('on')
    expect(screen.getByRole('button', { name: EN['json.wrap'] }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByTestId('json-status')).toBeNull()
    expect(screen.getByTestId('json-key-count').textContent).toBe(EN['json.keys_other'].replace('{count}', '4'))
    // No frame around the lines (RULES.md: no card on a data page).
    expect(screen.getByTestId('json-lines').parentElement!.className).not.toMatch(/\b(rounded-card|border|shadow)/)
  })

  it('counts one key in the singular, and says 键 in Chinese (one language per string, REVIEW-1 #3)', () => {
    render(<JsonViewer value={{ ONLY: 1 }} label="admin" statusBar={false} edge />)
    expect(screen.getByTestId('json-key-count').textContent).toBe('1 key')
    expect(ZH['json.keys_other']).toBe('{count} 个键')
  })

  it('elsewhere it keeps its frame (lines only, no shadow) and its status line', () => {
    render(<JsonViewer value={DATA} label="admin" />)
    expect(screen.getByTestId('json-status')).toBeInTheDocument()
    expect(screen.queryByTestId('json-key-count')).toBeNull()
    const frame = screen.getByTestId('json-lines').parentElement!.className
    expect(frame).toContain('rounded-card')
    expect(frame).not.toContain('shadow')
  })

  it('copies a row\'s value from its end button, and key, "key": value and path from its menu, saying 已复制', async () => {
    render(<><JsonViewer value={DATA} label="admin" /><Notifications /></>)
    fireEvent.click(within(rowOf('ADMIN_JWT.JWT_KEY')).getByRole('button', { name: EN['json.copy_value'] }))
    await flush()
    expect(written).toEqual(['demo-jwt-key'])
    fireEvent.contextMenu(rowOf('ADMIN_JWT.JWT_KEY'))
    const menu = screen.getByTestId('json-row-menu')
    fireEvent.click(within(menu).getByRole('menuitem', { name: new RegExp(EN['json.copy_key']) }))
    await flush()
    fireEvent.contextMenu(rowOf('ADMIN_JWT.JWT_KEY'))
    fireEvent.click(within(screen.getByTestId('json-row-menu')).getByRole('menuitem', { name: new RegExp(EN['json.copy_pair']) }))
    await flush()
    fireEvent.contextMenu(rowOf('ADMIN_JWT.JWT_KEY'))
    fireEvent.click(within(screen.getByTestId('json-row-menu')).getByRole('menuitem', { name: new RegExp(EN['json.copy_path']) }))
    await flush()
    expect(written).toEqual(['demo-jwt-key', 'JWT_KEY', '"JWT_KEY": "demo-jwt-key"', 'ADMIN_JWT.JWT_KEY'])
    expect(screen.getAllByTestId('notification').at(-1)!.textContent).toContain('ADMIN_JWT.JWT_KEY')
  })

  it('moves the selection with ↑↓ and copies the value with ⌘C, the path with ⇧⌘C', async () => {
    render(<JsonViewer value={DATA} label="admin" />)
    const box = screen.getByTestId('json-lines')
    fireEvent.click(rowOf('ADMIN_JWT.JWT_KEY'))
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    expect(rowOf('ADMIN_JWT.EXPIRES_IN').getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(box, { key: 'c', metaKey: true })
    fireEvent.keyDown(box, { key: 'c', metaKey: true, shiftKey: true })
    await flush()
    expect(written).toEqual(['8h', 'ADMIN_JWT.EXPIRES_IN'])
  })

  it('folds a block to one line with a preview of its keys, and opens it again', () => {
    render(<JsonViewer value={DATA} label="admin" />)
    fireEvent.click(within(rowOf('FEATURE_FLAGS')).getByRole('button', { name: EN['json.fold'] }))
    expect(rows().some((row) => row.dataset.path === 'FEATURE_FLAGS.newCashier')).toBe(false)
    expect(rowOf('FEATURE_FLAGS').textContent).toContain('newCashier, riskV2')
    fireEvent.click(within(rowOf('FEATURE_FLAGS')).getByRole('button', { name: EN['json.unfold'] }))
    expect(rows().some((row) => row.dataset.path === 'FEATURE_FLAGS.newCashier')).toBe(true)
  })

  it('edits a value in place only where editing is offered, keeping a number a number', () => {
    const edited = vi.fn()
    const { rerender } = render(<JsonViewer value={DATA} label="admin" />)
    expect(within(rowOf('PORT')).queryByRole('button', { name: EN['json.edit'] })).toBeNull()
    rerender(<JsonViewer value={DATA} label="admin" onEdit={edited} />)
    fireEvent.click(within(rowOf('PORT')).getByRole('button', { name: EN['json.edit'] }))
    const input = screen.getByRole('textbox', { name: EN['json.value_of'].replace('{path}', 'PORT') })
    expect(input.getAttribute('placeholder')).toBeNull()
    fireEvent.change(input, { target: { value: '6543' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(edited).toHaveBeenCalledWith(['PORT'], 6543)
    fireEvent.click(within(rowOf('ADMIN_JWT.EXPIRES_IN')).getByRole('button', { name: EN['json.edit'] }))
    const hours = screen.getByRole('textbox', { name: EN['json.value_of'].replace('{path}', 'ADMIN_JWT.EXPIRES_IN') })
    fireEvent.change(hours, { target: { value: '12h' } })
    fireEvent.keyDown(hours, { key: 'Enter' })
    expect(edited).toHaveBeenLastCalledWith(['ADMIN_JWT', 'EXPIRES_IN'], '12h')
  })

  it('finds keys by name and goes to the next one with Enter', () => {
    render(<JsonViewer value={DATA} label="admin" />)
    const find = screen.getByRole('textbox', { name: EN['json.find'] })
    fireEvent.change(find, { target: { value: 'jwt' } })
    expect(rows().filter((row) => row.dataset.found === 'true').map((row) => row.dataset.path)).toEqual(['ADMIN_JWT', 'ADMIN_JWT.JWT_KEY'])
    fireEvent.keyDown(find, { key: 'Enter' })
    expect(rowOf('ADMIN_JWT').getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(find, { key: 'Enter' })
    expect(rowOf('ADMIN_JWT.JWT_KEY').getAttribute('aria-selected')).toBe('true')
  })
})
