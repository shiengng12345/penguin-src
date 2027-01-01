import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import type { SidebarPinned, SidebarSection } from '../components/page'
import { TakoRail } from './TakoRail'

// Moved from components/page/ProductShell.test.ts (the old AppSidebar): the same promises, on the Tako rail.
const section = (key: string, label: string, current = false): SidebarSection => ({ key, label, href: `#${key}`, icon: <svg />, current })
const sections = [section('penguin', 'Client', true), section('broker', 'Broker'), section('rest', 'REST'), section('vault', 'Ops')]
const pinned: SidebarPinned = { label: 'Penguin menu', entryLabel: 'Open the Penguin menu', entryTitle: 'Penguin', menuLabel: 'Penguin menu', avatar: <span data-testid="avatar" />, name: 'Penguin', menu: () => null }

afterEach(() => cleanup())

describe('the Tako rail', () => {
  it('lists the modules as links, then Settings alone and last at its foot', () => {
    render(<TakoRail sections={sections} pinned={pinned} footer={section('settings', 'Settings')} />)
    const links = [...screen.getByTestId('app-sidebar').querySelectorAll('nav a')]
    expect(links.map((link) => link.getAttribute('aria-label'))).toEqual(['Client', 'Broker', 'REST', 'Ops', 'Settings'])
    expect(screen.getByTestId('rail-footer').innerHTML).toMatch(/^<a href="#settings"/)
    expect(links.at(-1)?.closest('[data-testid="rail-footer"]')).not.toBeNull()
  })

  it('the person sits at the foot, above Settings and under the modules; the app icon on top', () => {
    render(<TakoRail sections={sections} pinned={pinned} footer={section('settings', 'Settings')} />)
    const html = screen.getByTestId('shell-rail').innerHTML
    expect(html.indexOf('data-testid="app-icon"')).toBeLessThan(html.indexOf('href="#penguin"'))
    expect(html.indexOf('data-testid="profile-entry"')).toBeGreaterThan(html.indexOf('href="#vault"'))
    expect(html.indexOf('data-testid="profile-entry"')).toBeLessThan(html.indexOf('data-testid="rail-footer"'))
  })

  it('a fixed rail: nothing collapses, and the person menu is the only thing that opens', () => {
    render(<TakoRail sections={sections} pinned={pinned} footer={section('settings', 'Settings')} />)
    const html = screen.getByTestId('shell-rail').outerHTML
    expect(html.match(/aria-expanded/g)).toHaveLength(1)
    expect(html).not.toMatch(/Collapse|Expand/)
  })

  it('marks the module shown (aria-current), and every tile is a line icon over its word: no picture', () => {
    render(<TakoRail sections={sections} pinned={pinned} footer={section('settings', 'Settings')} />)
    expect(screen.getByRole('link', { name: 'Client' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('link', { name: 'Broker' }).getAttribute('aria-current')).toBeNull()
    for (const link of screen.getAllByRole('link')) expect(link.querySelector('img')).toBeNull()
    expect(screen.getByTestId('shell-rail').querySelectorAll('img')).toHaveLength(1) // the app icon
    expect(screen.getByTestId('app-icon').className).toContain('rounded-icon')
    expect(screen.getByRole('link', { name: 'Client' }).className).toContain('rounded-rail')
  })
})
