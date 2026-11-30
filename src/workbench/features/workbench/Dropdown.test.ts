import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { Dropdown, type DropdownProps, edgeIndex, filterOptions, footerKeyAction, listKeyAction, opensList, placeMenu, stepIndex, typeaheadIndex } from './Dropdown'

const options = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta', disabled: true },
  { value: 'c', label: 'Charlie' },
  { value: 'd', label: 'Delta', group: 'g' },
  { value: 'e', label: 'Echo', disabled: true, group: 'g' },
]

describe('Dropdown keyboard model', () => {
  it('opens from the trigger with Enter, Space and the arrows only', () => {
    for (const key of ['Enter', ' ', 'ArrowDown', 'ArrowUp']) expect(opensList(key)).toBe(true)
    for (const key of ['Escape', 'Tab', 'a', 'Home']) expect(opensList(key)).toBe(false)
  })

  it('arrows move over disabled options and stop at the ends', () => {
    expect(listKeyAction('ArrowDown', 0, options)).toEqual({ type: 'move', index: 2 })
    expect(listKeyAction('ArrowDown', 3, options)).toEqual({ type: 'move', index: 3 })
    expect(listKeyAction('ArrowUp', 2, options)).toEqual({ type: 'move', index: 0 })
    expect(listKeyAction('ArrowUp', 0, options)).toEqual({ type: 'move', index: 0 })
    // Nothing highlighted yet: the first / last enabled one.
    expect(listKeyAction('ArrowDown', -1, options)).toEqual({ type: 'move', index: 0 })
    expect(listKeyAction('ArrowUp', -1, options)).toEqual({ type: 'move', index: 3 })
  })

  it('Home and End go to the first and last enabled option', () => {
    expect(listKeyAction('Home', 3, options)).toEqual({ type: 'move', index: 0 })
    expect(listKeyAction('End', 0, options)).toEqual({ type: 'move', index: 3 })
    expect(edgeIndex([{ disabled: true }, { disabled: false }], false)).toBe(1)
    expect(edgeIndex([{ disabled: true }], true)).toBe(-1)
    expect(edgeIndex([], false)).toBe(-1)
  })

  it('Enter and Space pick the highlighted option, never a disabled one or none', () => {
    expect(listKeyAction('Enter', 2, options)).toEqual({ type: 'pick', index: 2 })
    expect(listKeyAction(' ', 0, options)).toEqual({ type: 'pick', index: 0 })
    expect(listKeyAction('Enter', 1, options)).toEqual({ type: 'none' })
    expect(listKeyAction('Enter', -1, options)).toEqual({ type: 'none' })
    expect(listKeyAction('Enter', -1, [])).toEqual({ type: 'none' })
    expect(listKeyAction('Enter', 2, options, true)).toEqual({ type: 'none' })
  })

  it('Escape closes with focus back on the trigger; Tab closes and moves on', () => {
    expect(listKeyAction('Escape', 0, options)).toEqual({ type: 'close', focusTrigger: true })
    expect(listKeyAction('Tab', 0, options)).toEqual({ type: 'close', focusTrigger: false })
  })

  it('Tab goes on to footer actions when there are any; Shift+Tab never does', () => {
    expect(listKeyAction('Tab', 0, options, false, { shift: false, footer: true })).toEqual({ type: 'footer' })
    expect(listKeyAction('Tab', 0, options, false, { shift: true, footer: true })).toEqual({ type: 'close', focusTrigger: false })
    expect(listKeyAction('Tab', 0, options, false, { shift: false, footer: false })).toEqual({ type: 'close', focusTrigger: false })
  })

  it('in the footer: Shift+Tab from the first action back to the list, Tab from the last leaves, Escape closes', () => {
    expect(footerKeyAction('Tab', true, 0, 2)).toBe('list')
    expect(footerKeyAction('Tab', true, 1, 2)).toBe('none')
    expect(footerKeyAction('Tab', false, 0, 2)).toBe('none')
    expect(footerKeyAction('Tab', false, 1, 2)).toBe('leave')
    expect(footerKeyAction('Tab', false, 0, 1)).toBe('leave')
    expect(footerKeyAction('Escape', false, 0, 1)).toBe('close')
    expect(footerKeyAction('Enter', false, 0, 1)).toBe('none')
  })

  it('printable keys type ahead (not with a modifier); other keys do nothing', () => {
    expect(listKeyAction('c', 0, options)).toEqual({ type: 'typeahead', char: 'c' })
    expect(listKeyAction('c', 0, options, true)).toEqual({ type: 'none' })
    expect(listKeyAction('PageDown', 0, options)).toEqual({ type: 'none' })
  })

  it('typeahead jumps by prefix, wraps, skips disabled options and stays put without a match', () => {
    expect(typeaheadIndex(options, 0, 'c')).toBe(2)
    expect(typeaheadIndex(options, 3, 'a')).toBe(0)
    expect(typeaheadIndex(options, 0, 'be')).toBe(0)
    expect(typeaheadIndex(options, 0, 'e')).toBe(0)
    expect(typeaheadIndex(options, 2, 'DEL')).toBe(3)
    expect(typeaheadIndex(options, 2, 'z')).toBe(2)
    expect(stepIndex(options, 2, 1)).toBe(3)
  })
})

describe('Dropdown search', () => {
  const options = [{ label: 'admin' }, { label: 'Cashier' }, { label: 'sub-admin' }]
  it('keeps labels containing the text, ignoring case; nothing typed keeps all', () => {
    expect(filterOptions(options, 'ADMIN').map((option) => option.label)).toEqual(['admin', 'sub-admin'])
    expect(filterOptions(options, ' cash ').map((option) => option.label)).toEqual(['Cashier'])
    expect(filterOptions(options, '')).toBe(options)
    expect(filterOptions(options, 'nothing')).toEqual([])
  })

  it('is fuzzy like every search bar: letters in order anywhere, best match first', () => {
    expect(filterOptions(options, 'csh').map((option) => option.label)).toEqual(['Cashier'])
    expect(filterOptions(options, 'an').map((option) => option.label)).toEqual(['admin', 'sub-admin'])
    expect(filterOptions([{ label: 'sub-admin' }, { label: 'admin' }], 'admin').map((option) => option.label)).toEqual(['admin', 'sub-admin'])
  })
})

describe('Dropdown placement', () => {
  const viewport = { width: 1280, height: 800 }
  it('opens under the trigger, at least as wide as it, within the viewport', () => {
    const place = placeMenu({ top: 100, bottom: 128, left: 50, right: 210, width: 160 }, viewport, 224)
    expect(place).toEqual({ top: 132, left: 50, width: 224, maxHeight: 256, above: false })
  })
  it('flips above near the bottom edge and limits its height to the room', () => {
    const place = placeMenu({ top: 700, bottom: 728, left: 50, right: 210, width: 160 }, viewport)
    expect(place.above).toBe(true)
    expect(place.top).toBe(696)
    expect(place.maxHeight).toBe(256)
    // Little room either way: the side with more room, as high as it allows.
    const tight = placeMenu({ top: 100, bottom: 128, left: 50, right: 210, width: 160 }, { width: 1280, height: 200 })
    expect(tight).toMatchObject({ above: true, maxHeight: 88 })
    const lower = placeMenu({ top: 60, bottom: 88, left: 50, right: 210, width: 160 }, { width: 1280, height: 200 })
    expect(lower).toMatchObject({ above: false, maxHeight: 100 })
  })
  it('keeps clear of the left and right edges (end alignment included)', () => {
    expect(placeMenu({ top: 0, bottom: 28, left: 1200, right: 1270, width: 70 }, viewport, 224).left).toBe(1280 - 8 - 224)
    expect(placeMenu({ top: 0, bottom: 28, left: 2, right: 60, width: 58 }, viewport, 224, 'end').left).toBe(8)
    expect(placeMenu({ top: 0, bottom: 28, left: 0, right: 400, width: 400 }, { width: 300, height: 800 }).width).toBe(284)
  })
})

describe('Dropdown markup', () => {
  const render = (props: Partial<DropdownProps> = {}) => renderToStaticMarkup(createElement(Dropdown, {
    label: 'Environment', listLabel: 'Environments', options, value: 'a', onChange: () => undefined, children: 'Alpha', ...props,
  }))
  it('is a closed listbox trigger with the current choice', () => {
    const markup = render()
    expect(markup).toContain('aria-label="Environment"')
    expect(markup).toContain('aria-haspopup="listbox"')
    expect(markup).toContain('aria-expanded="false"')
    expect(markup).not.toContain('aria-controls')
    expect(markup).not.toContain('role="listbox"')
    expect(markup).toContain('>Alpha<')
  })
  it('can be disabled', () => {
    expect(render({ disabled: true })).toMatch(/<button[^>]*disabled=""/)
  })
})
