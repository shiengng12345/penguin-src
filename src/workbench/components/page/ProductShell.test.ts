import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { AppSidebar, ModulePages, type SidebarSection } from './ProductShell'

const sections: SidebarSection[] = [
  { key: 'penguin', label: 'Penguin', href: '#penguin', icon: null, current: true, items: [{ key: 'requests', label: 'Requests', href: '#penguin', icon: null, current: true }] },
  { key: 'broker', label: 'Broker', href: '#broker', icon: null, current: false, items: [{ key: 'sends', label: 'Sends', href: '#broker/sends', icon: null, current: false, badge: 3, badgeLabel: '3 sends waiting' }] },
]

describe('the one sidebar', () => {
  const pinned = { label: 'Penguin menu', entryLabel: 'Open the Penguin menu', entryTitle: 'Penguin', menuLabel: 'Penguin menu', menu: () => null, href: '#penguin', avatar: null, name: 'Penguin', current: false, items: [{ key: 'settings', label: 'Settings', href: '#settings', icon: null, current: false }] }
  const render = (): string => renderToStaticMarkup(createElement(AppSidebar, { sections, pinned })) + renderToStaticMarkup(createElement(ModulePages, { sections, pinned }))
  it('shows only the pages of the module you are in, no expanders; a waiting count stays on the main item outside it', () => {
    const html = render()
    expect(html).toContain('aria-label="Penguin sections"')
    expect(html).not.toContain('aria-label="Broker sections"')
    expect(html).not.toContain('aria-label="Penguin menu sections"')
    expect(html.match(/aria-expanded/g)).toHaveLength(1) // the account menu; no expanders
    expect(html).toContain('aria-label="3 sends waiting"')
    expect(html).toContain('aria-current="page"')
  })
  it('the person\'s menu sits at the rail\'s top, and the footer (Settings) alone at its foot', () => {
    const footer: SidebarSection = { key: 'settings', label: 'Settings', href: '#settings', icon: null, current: false, items: [] }
    const html = renderToStaticMarkup(createElement(AppSidebar, { sections, pinned, footer }))
    expect(html.indexOf('data-testid="profile-entry"')).toBeLessThan(html.indexOf('href="#penguin"'))
    expect(html.indexOf('data-testid="rail-footer"')).toBeGreaterThan(html.indexOf('href="#broker"'))
    expect(html).toMatch(/data-testid="rail-footer"><a href="#settings"/)
  })
  it('a fixed rail: nothing collapses', () => {
    expect(render()).not.toMatch(/Collapse|Expand/)
  })
})
