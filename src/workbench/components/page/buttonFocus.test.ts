import { describe, expect, it } from 'vitest'

import { installButtonFocus } from './buttonFocus'

// No DOM in this suite: a small document that hands events to the listeners.
function page() {
  const listeners = new Map<string, (event: unknown) => void>()
  const root = {
    activeElement: null as unknown,
    addEventListener: (type: string, listener: (event: unknown) => void) => { listeners.set(type, listener) },
    removeEventListener: (type: string) => { listeners.delete(type) },
  }
  // A button inside the workbench, and one inside a legacy module (which keeps the engine's behaviour).
  const button = { focus: () => { root.activeElement = button }, closest: (selector: string) => (selector === '.penguin-legacy' ? null : button) }
  const legacy = { focus: () => { root.activeElement = legacy }, closest: () => legacy }
  const text = { closest: () => null }
  const press = (target: unknown, prevented = false): void => {
    listeners.get('mousedown')?.({ defaultPrevented: prevented })
    listeners.get('click')?.({ target })
  }
  const remove = installButtonFocus(root as unknown as Document)
  return { root, button, legacy, text, press, remove, listeners }
}

describe('installButtonFocus', () => {
  it('focuses the clicked button, as Safari does not', () => {
    const { root, button, press } = page()
    press(button)
    expect(root.activeElement).toBe(button)
  })
  it('leaves focus alone for a click outside any button', () => {
    const { root, text, press } = page()
    root.activeElement = 'search box'
    press(text)
    expect(root.activeElement).toBe('search box')
  })
  it('a press that prevented its mousedown keeps focus, for that press only', () => {
    const { root, button, press } = page()
    root.activeElement = 'search box'
    press(button, true)
    expect(root.activeElement).toBe('search box')
    press(button)
    expect(root.activeElement).toBe(button)
  })
  it('leaves a legacy module\'s buttons alone', () => {
    const { root, legacy, press } = page()
    root.activeElement = 'search box'
    press(legacy)
    expect(root.activeElement).toBe('search box')
  })
  it('can be removed', () => {
    const { listeners, remove } = page()
    remove()
    expect(listeners.size).toBe(0)
  })
})
