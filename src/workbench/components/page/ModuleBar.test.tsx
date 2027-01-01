import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { ModuleBar } from './ModuleBar'

afterEach(() => cleanup())

describe('a module page\'s header', () => {
  it('says where you are (the page title, 19/650, and its crumb), then the switch, then the actions, on one line', () => {
    render(<ModuleBar testId="ops-top-bar" title="secret" titleHint="SA 的 secret" crumb={<>SA / QAT</>} center={<span data-testid="switch" />} actions={<button type="button" title="连接"><span data-bar-label>连接</span></button>} />)
    const bar = screen.getByTestId('ops-top-bar')
    const title = screen.getByRole('heading', { level: 1 })
    expect(title.getAttribute('data-testid')).toBe('page-title')
    expect(title.textContent).toBe('secret')
    expect(title.getAttribute('title')).toBe('SA 的 secret')
    expect(title.className).toContain('text-[19px]')
    expect(title.className).toContain('font-[650]')
    expect(screen.getByTestId('page-crumb').textContent).toBe('SA / QAT')
    expect(bar.className).toContain('h-[var(--pg-head-h)]')
    expect(bar.className).not.toContain('flex-wrap')
    const order = [title, screen.getByTestId('switch'), screen.getByRole('button')]
    for (let i = 1; i < order.length; i += 1) expect(order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // At 1100 px and under, an action's word hides and its icon stays.
    expect(screen.getByRole('button').parentElement!.className).toContain('max-[1100px]:[&_[data-bar-label]]:hidden')
  })

  it('draws no crumb and no middle when there is none', () => {
    render(<ModuleBar title="Jenkins" />)
    expect(screen.queryByTestId('page-crumb')).toBeNull()
    expect(screen.getByRole('banner').children).toHaveLength(2)
  })
})
