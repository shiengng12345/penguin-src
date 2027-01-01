import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AccountEntry, ProductShell, type SidebarPinned } from './ProductShell'

// The rail and the sidebar that used to live here (AppSidebar, ModulePages) are the frame's own now: their assertions
// moved to shell/TakoRail.test.tsx and shell/AvrenSidebar.test.tsx. What stays here: the page frame and the person menu.

const pinned: SidebarPinned = { label: 'Penguin menu', entryLabel: 'Open the Penguin menu', entryTitle: 'Penguin', menuLabel: 'Penguin menu', avatar: null, name: 'Penguin', menu: () => createElement('button', { role: 'menuitem', type: 'button' }, 'Settings') }

afterEach(() => cleanup())

describe('a page\'s frame', () => {
  it('names the page for assistive tech, and holds it in one scrolling area', () => {
    const html = renderToStaticMarkup(createElement(ProductShell, { label: 'Ops', titleId: 'ops-title', testId: 'ops', children: createElement('p', null, 'inside') }))
    expect(html).toContain('aria-labelledby="ops-title"')
    expect(html).toMatch(/<h1 id="ops-title" class="sr-only">Ops<\/h1>/)
    expect(html).toContain('data-testid="page-content"')
  })
})

describe('the person\'s menu', () => {
  const at = (top: number): void => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top, bottom: top + 36, left: 20, right: 56, width: 36, height: 36, x: 20, y: top, toJSON: () => ({}) })
  }
  afterEach(() => vi.restoreAllMocks())

  it('opens upward from an entry in the window\'s lower half (the foot of the rail), beside it', () => {
    at(window.innerHeight - 60)
    render(createElement(AccountEntry, { pinned, children: 'me' }))
    fireEvent.click(screen.getByTestId('profile-entry'))
    const menu = screen.getByTestId('account-menu')
    expect(menu.style.left).toBe('64px')
    expect(menu.style.bottom).toBe('24px')
    expect(menu.style.top).toBe('')
    expect(screen.getByTestId('profile-entry').getAttribute('aria-expanded')).toBe('true')
  })

  it('opens downward from an entry in the upper half, and Escape closes it and gives focus back', () => {
    at(40)
    render(createElement(AccountEntry, { pinned, children: 'me' }))
    fireEvent.click(screen.getByTestId('profile-entry'))
    const menu = screen.getByTestId('account-menu')
    expect(menu.style.top).toBe('40px')
    expect(menu.style.bottom).toBe('')
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByTestId('account-menu')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('profile-entry'))
  })
})
