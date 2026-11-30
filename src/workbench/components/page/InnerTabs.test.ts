import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { InnerTabs, innerTabOf } from './InnerTabs'

const items = [{ id: 'sre', label: 'SRE change', count: 3 }, { id: 'dba', label: 'DBA query' }, { id: 'script', label: 'Production script', count: null }]

describe('InnerTabs', () => {
  it('takes the tab the address names, else the first', () => {
    expect(innerTabOf('dba', items)).toBe('dba')
    expect(innerTabOf(undefined, items)).toBe('sre')
    expect(innerTabOf('nonsense', items)).toBe('sre')
    expect(innerTabOf('x', [])).toBe('')
  })

  it('draws the list beside the content, and for a phone one choice box with the full name, never a tab row', () => {
    const markup = renderToStaticMarkup(createElement(InnerTabs, { label: 'Kinds', items, selected: 'dba', onSelect: () => undefined, children: createElement('p', null, 'the content') }))
    expect(markup).toContain('aria-label="Kinds"')
    expect(markup.match(/aria-current="page"/g)).toHaveLength(1)
    expect(markup).toMatch(/data-tab="dba" aria-current="page"/)
    expect(markup).not.toContain('role="tablist"')
    expect(markup).toMatch(/md:hidden[^>]*>(?:(?!<\/button>).)*DBA query/)
    expect(markup.match(/>3</g), 'a count beside its tab; none for null or absent').toHaveLength(1)
    expect(markup).toContain('max-md:hidden')
    expect(markup).toContain('md:hidden')
    expect(markup).toContain('the content')
  })

  it('names an entry in full on a phone, with its state, and the box says what is chosen', () => {
    const markup = renderToStaticMarkup(createElement(InnerTabs, { label: 'Sites', compact: true, testId: 'sites', items: [{ id: 'CP', label: 'CP', hint: 'Cyber Park', empty: true }], selected: 'CP', onSelect: () => undefined, children: null }))
    // Only the phone's box: the desktop button's tooltip says the same and must not satisfy this.
    const narrow = /data-testid="sites-narrow"[\s\S]*$/.exec(markup)![0]
    expect(narrow).toContain('>Cyber Park · Not set up<')
    expect(narrow).toContain('aria-label="Sites: Cyber Park · Not set up"')
  })

  it('keeps an empty tab in the list, muted, saying so', () => {
    const markup = renderToStaticMarkup(createElement(InnerTabs, { label: 'Engines', items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', empty: true }], selected: 'a', onSelect: () => undefined, children: null }))
    expect(markup).toMatch(/data-tab="b"[^>]*title="Not set up"[^>]*opacity-60/)
    expect(markup).not.toMatch(/data-tab="a"[^>]*opacity-60/)
  })

  it('says what the column lists only when asked, puts a trailing entry last under a hairline, and marks the chosen row with a bar, not a block', () => {
    const items = [{ id: '~none', label: 'None', trailing: true }, { id: 'CP', label: 'CP' }, { id: 'BP', label: 'BP' }]
    const markup = renderToStaticMarkup(createElement(InnerTabs, { label: 'Sites', heading: 'Sites', compact: true, items, selected: 'CP', onSelect: () => undefined, children: null }))
    expect(markup).toMatch(/<nav aria-label="Sites"[^>]*><p aria-hidden="true"[^>]*>Sites<\/p>/)
    expect(renderToStaticMarkup(createElement(InnerTabs, { label: 'Sites', items, selected: 'CP', onSelect: () => undefined, children: null }))).not.toContain('<p aria-hidden')
    expect(markup.indexOf('data-tab="BP"'), 'the trailing entry comes after the list').toBeLessThan(markup.indexOf('data-tab="~none"'))
    expect(markup).toMatch(/data-tab="BP"[\s\S]*border-t[\s\S]*data-tab="~none"[^>]*italic/)
    const chosen = /<button[^>]*data-tab="CP" aria-current="page"[^>]*>/.exec(markup)![0]
    expect(chosen).toContain('before:bg-primary')
    expect(chosen).toContain('font-semibold')
    expect(markup, 'no grey button block').not.toMatch(/data-tab="CP"[^>]*bg-accent/)
    expect(markup).not.toMatch(/data-tab="BP"[^>]*before:bg-primary/)
  })
})
