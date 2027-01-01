import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SidebarPinned, SidebarSection } from '../components/page'
import { AvrenSidebar } from './AvrenSidebar'

// Moved from components/page/ProductShell.test.ts (the old AppSidebar): the same promises, on the Avren sidebar.
const section = (key: string, label: string, current = false): SidebarSection => ({ key, label, href: `#${key}`, icon: <svg />, current })
const sections = [section('penguin', 'Client'), section('broker', 'Broker'), section('rest', 'REST'), section('vault', 'Ops', true)]
const pinned: SidebarPinned = { label: 'Penguin menu', entryLabel: 'Open the Penguin menu', entryTitle: 'Penguin', menuLabel: 'Penguin menu', avatar: <span data-testid="avatar" />, name: 'Mira', menu: () => null }
const sidebar = (refs = { toolsRef: vi.fn(), sitesRef: vi.fn() }) => render(<AvrenSidebar sections={sections} pinned={pinned} footer={section('settings', 'Settings')} {...refs} />)

afterEach(() => cleanup())

describe('the Avren sidebar', () => {
  it('lists the modules as links, then Settings alone and last at its foot', () => {
    sidebar()
    const links = [...screen.getByTestId('app-sidebar').querySelectorAll('nav a')]
    expect(links.map((link) => link.getAttribute('aria-label'))).toEqual(['Client', 'Broker', 'REST', 'Ops', 'Settings'])
    expect(screen.getByTestId('rail-footer').innerHTML).toMatch(/^<a href="#settings"/)
  })

  it('the app icon and the product name on top; the person (with the name) at the foot, above Settings', () => {
    sidebar()
    const html = screen.getByTestId('shell-sidebar').innerHTML
    expect(html.indexOf('data-testid="app-icon"')).toBeLessThan(html.indexOf('href="#penguin"'))
    expect(screen.getByTestId('shell-sidebar').textContent?.startsWith('Penguin')).toBe(true)
    expect(html.indexOf('data-testid="profile-entry"')).toBeGreaterThan(html.indexOf('data-testid="shell-sites"'))
    expect(html.indexOf('data-testid="profile-entry"')).toBeLessThan(html.indexOf('data-testid="rail-footer"'))
    expect(screen.getByTestId('profile-entry').textContent).toBe('Mira')
  })

  it('gives the frame its two slots: Ops\' tools right under the Ops row, the sites after the modules, outside the nav', () => {
    const refs = { toolsRef: vi.fn(), sitesRef: vi.fn() }
    sidebar(refs)
    const tools = screen.getByTestId('shell-tools')
    const sites = screen.getByTestId('shell-sites')
    expect(refs.toolsRef).toHaveBeenCalledWith(tools)
    expect(refs.sitesRef).toHaveBeenCalledWith(sites)
    expect(tools.previousElementSibling?.getAttribute('aria-label')).toBe('Ops')
    expect(sites.closest('nav')).toBeNull()
    expect(tools.className).toContain('empty:hidden')
    expect(sites.className).toContain('empty:hidden')
  })

  it('nothing collapses, no production row or lock, no recent list; only the person menu opens', () => {
    sidebar()
    const html = screen.getByTestId('shell-sidebar').outerHTML
    expect(html.match(/aria-expanded/g)).toHaveLength(1)
    expect(html).not.toMatch(/Collapse|Expand|PROD|lucide-lock|Recent/)
    expect(screen.getByRole('link', { name: 'Ops' }).getAttribute('aria-current')).toBe('page')
  })
})
