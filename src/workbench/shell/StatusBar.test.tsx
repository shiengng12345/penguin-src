import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false, invoke: async (cmd: string) => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : null) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => undefined }))

import { setLanguage } from '../lib/i18n'
import { StatusBar } from './StatusBar'

afterEach(() => { cleanup(); setLanguage('en') })

describe('the status bar', () => {
  it('快捷键 opens the shortcuts: a real action, in the language chosen', () => {
    setLanguage('zh')
    const open = vi.fn()
    render(<StatusBar onOpenShortcuts={open} startRef={() => undefined} endRef={() => undefined} />)
    const button = screen.getByTestId('status-shortcuts')
    expect(button.textContent).toContain('键盘快捷键')
    fireEvent.click(button)
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('gives the frame its two ends, empty (not drawn) until a module fills them; 28 high', () => {
    const start = vi.fn()
    const end = vi.fn()
    render(<StatusBar onOpenShortcuts={() => undefined} startRef={start} endRef={end} />)
    expect(start).toHaveBeenCalledWith(screen.getByTestId('status-start'))
    expect(end).toHaveBeenCalledWith(screen.getByTestId('status-end'))
    expect(screen.getByTestId('status-start').className).toContain('empty:hidden')
    expect(screen.getByTestId('shell-status-bar').className).toContain('h-[var(--pg-foot-h)]')
    expect(screen.getByTestId('shell-status-bar').getAttribute('aria-label')).toBe('Status bar')
  })
})
