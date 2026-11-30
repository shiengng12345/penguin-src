import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'

import { addNavigationGuard, askToDiscard, navigationAllowed, UnsavedChangesDialog } from './navigationGuard'

describe('leaving with unsaved changes', () => {
  it('a form closing never drops the guard of another still dirty, and two ask once', async () => {
    expect(await navigationAllowed()).toBe(true)
    const first = vi.fn(() => false)
    const second = vi.fn(() => false)
    const removeFirst = addNavigationGuard(first)
    const removeSecond = addNavigationGuard(second)
    expect(await navigationAllowed()).toBe(false)
    expect(first.mock.calls.length + second.mock.calls.length).toBe(1)
    removeSecond()
    expect(await navigationAllowed()).toBe(false)
    removeFirst()
    expect(await navigationAllowed()).toBe(true)
  })

  it('asks in the workbench dialog, not window.confirm, and both answers settle every waiting caller', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const confirm = vi.spyOn(window, 'confirm')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(UnsavedChangesDialog)) })
    const remove = addNavigationGuard(askToDiscard)

    let first!: Promise<boolean>
    let second!: Promise<boolean>
    await act(async () => { first = navigationAllowed(); second = askToDiscard() })
    expect(document.querySelector('[data-testid="unsaved-dialog"]')?.textContent).toBe('You have unsaved changes. Leave without saving?')
    await act(async () => { (document.querySelector('[data-testid="unsaved-stay"]') as HTMLButtonElement).click() })
    expect(await first).toBe(false)
    expect(await second).toBe(false)
    expect(document.querySelector('[data-testid="unsaved-dialog"]')).toBeNull()

    let third!: Promise<boolean>
    await act(async () => { third = navigationAllowed() })
    await act(async () => { (document.querySelector('[data-testid="unsaved-leave"]') as HTMLButtonElement).click() })
    expect(await third).toBe(true)
    expect(confirm).not.toHaveBeenCalled()
    remove()
    await act(async () => { root.unmount() })
    host.remove()
  })
})
