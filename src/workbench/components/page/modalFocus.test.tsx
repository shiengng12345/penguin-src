import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef, type ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useLeave } from '../../vault/motion'
import { ConfirmDialog } from './ConfirmDialog'
import { useModalFocus } from './DataTable'

function Dialog(props: { onClose(): void }): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  useModalFocus(ref, props.onClose)
  return <div role="dialog" aria-modal="true" ref={ref}><button type="button" data-pg-close /></div>
}

/** Another dialog later in the page, marked the way a hidden module, a kept page or an inert frame is. */
function elsewhere(mark?: (frame: HTMLElement) => void): HTMLElement {
  const frame = document.createElement('div')
  mark?.(frame)
  frame.innerHTML = '<section role="dialog" aria-modal="true"></section>'
  document.body.appendChild(frame)
  return frame
}

describe('the topmost dialog takes the keys', () => {
  it('a dialog left open out of sight, later in the page, does not take Escape from the one on screen', () => {
    const marks: Array<(frame: HTMLElement) => void> = [
      (frame) => frame.classList.add('hidden'), // App hides a module this way
      (frame) => frame.setAttribute('hidden', ''),
      (frame) => frame.setAttribute('inert', ''), // a kept Ops page
      (frame) => frame.setAttribute('data-shown', 'false'),
    ]
    for (const mark of marks) {
      const onClose = vi.fn()
      const view = render(<Dialog onClose={onClose} />)
      const other = elsewhere(mark)
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(onClose).toHaveBeenCalledTimes(1)
      other.remove()
      view.unmount()
    }
  })

  it('a dialog on screen above it still takes them', () => {
    const onClose = vi.fn()
    const view = render(<Dialog onClose={onClose} />)
    const other = elsewhere()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    other.remove()
    view.unmount()
  })
})

describe('a popup that closes', () => {
  afterEach(() => { delete (window as { matchMedia?: unknown }).matchMedia })

  it('is still shown, leaving, in the very render where it is closed, so nothing derived from it dips for a render', () => {
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) })
    const seen: Array<{ shown: boolean; leaving: boolean }> = []
    function Probe(props: { open: boolean }): null {
      seen.push(useLeave(props.open))
      return null
    }
    const view = render(<Probe open />)
    seen.length = 0
    view.rerender(<Probe open={false} />)
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((one) => one.shown && one.leaving)).toBe(true)
    view.unmount()
  })

  /** A confirmation shown by `open`, as a page puts one up. */
  function Asked(props: { open: boolean; onClose(): void }): ReactElement | null {
    const asked = useLeave(props.open)
    return asked.shown ? <ConfirmDialog leaving={asked.leaving} title="Clear" onClose={props.onClose} footer={null}><p>sure</p></ConfirmDialog> : null
  }

  it('a confirmation fades its scrim and sheet out, nothing in it answering on the way (Escape neither), then goes', async () => {
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) })
    const onClose = vi.fn()
    const view = render(<Asked open onClose={onClose} />)
    const sheet = screen.getByRole('dialog')
    expect([sheet, sheet.previousElementSibling!].some((el) => el.className.includes('pg-leave'))).toBe(false)
    expect(sheet.parentElement!.hasAttribute('inert')).toBe(false)
    view.rerender(<Asked open={false} onClose={onClose} />)
    expect(screen.getByRole('dialog')).toBe(sheet)
    expect([sheet, sheet.previousElementSibling!].every((el) => el.className.includes('pg-leave'))).toBe(true)
    expect(sheet.parentElement!.hasAttribute('inert')).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('a confirmation goes at once for a person who asked for less motion', () => {
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} }) })
    const view = render(<Asked open onClose={() => undefined} />)
    view.rerender(<Asked open={false} onClose={() => undefined} />)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
