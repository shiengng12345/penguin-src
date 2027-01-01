import { useState } from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Pop } from './slsParts'

function Harness(props: { align?: 'left' | 'right' }) {
  const [open, setOpen] = useState(false)
  return (
    <div data-testid="clip" style={{ overflow: 'hidden' }}>
      <Pop open={open} onOpenChange={setOpen} testId="pop" label="Settings" className="" align={props.align} panelClassName="w-[420px]" trigger="⚙">
        <p>inside</p>
      </Pop>
    </div>
  )
}

const rect = (left: number, width: number): DOMRect => new DOMRect(left, 0, width, 20)

/** The clipping box from x 380 to 1980, the button at 400–440 (near its left edge), the panel 420 wide. */
function place(): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === 'clip') return rect(380, 1600)
    if (this.hasAttribute('data-pop-panel')) return rect(0, 420)
    return rect(400, 40)
  })
}

describe('Pop opens to the side where it is not cut off', () => {
  afterEach(() => vi.restoreAllMocks())

  it('opens rightward when leftward would run past the left edge of what clips it (the log list)', () => {
    place()
    render(<Harness align="right" />)
    fireEvent.click(screen.getByTestId('pop'))
    expect(screen.getByTestId('pop-panel').dataset.side).toBe('left')
  })

  it('keeps the side asked for when it fits', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'clip') return rect(0, 1600)
      if (this.hasAttribute('data-pop-panel')) return rect(0, 420)
      return rect(860, 40)
    })
    render(<Harness align="right" />)
    fireEvent.click(screen.getByTestId('pop'))
    expect(screen.getByTestId('pop-panel').dataset.side).toBe('right')
  })

  it('opens leftward when rightward would run past the right edge', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'clip') return rect(0, 1000)
      if (this.hasAttribute('data-pop-panel')) return rect(0, 420)
      return rect(860, 40)
    })
    render(<Harness />)
    fireEvent.click(screen.getByTestId('pop'))
    expect(screen.getByTestId('pop-panel').dataset.side).toBe('right')
  })

  it('is no taller than the room under its button in what clips it, so a long one scrolls inside', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'clip' ? new DOMRect(0, 0, 1600, 320) : rect(400, 40)
    })
    render(<Harness />)
    fireEvent.click(screen.getByTestId('pop'))
    expect(screen.getByTestId('pop-panel').style.maxHeight).toContain('286px')
  })

  it('slides back into what clips it when it fits on neither side', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'clip') return rect(100, 500)
      if (this.hasAttribute('data-pop-panel')) return rect(0, 420)
      return rect(300, 40)
    })
    render(<Harness align="right" />)
    fireEvent.click(screen.getByTestId('pop'))
    // Its right edge at 340 would put its left edge at -80, 180 px past the box; 8 px of air on top.
    expect(screen.getByTestId('pop-panel').style.marginRight).toBe('-188px')
  })
})
