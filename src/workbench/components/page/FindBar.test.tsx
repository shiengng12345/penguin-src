// The Client's find bar marks matches with boxes drawn over the text (findBoxes), not the CSS Highlight API: WebKit left
// its paint stale, so the owner saw "1/2" but nothing lit. jsdom has no layout: one line, 8 px per character.
import { fireEvent, render, screen } from '@testing-library/react'
import { useRef, type ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { FindBar } from './FindBar'

const CHAR = 8
const TEXT = '{"id":"abc","other":"ABC"}'
const rect = (left: number, width: number): DOMRect => ({ top: 0, bottom: 20, left, right: left + width, width, height: 20, x: left, y: 0, toJSON: () => ({}) }) as DOMRect

function Body(props: { clip?: boolean }): ReactElement {
  const target = useRef<HTMLPreElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  return (
    <>
      <FindBar target={target} scroller={scroller} text={TEXT} onClose={() => undefined} />
      <div ref={scroller} data-testid="scroller" className="relative">
        {props.clip ? <div data-testid="clip" style={{ overflow: 'hidden' }}><pre ref={target}>{TEXT}</pre></div> : <pre ref={target}>{TEXT}</pre>}
      </div>
    </>
  )
}

const marks = (): Array<{ left: number; width: number; current: boolean }> =>
  [...screen.getByTestId('scroller').querySelectorAll<HTMLElement>('[data-find-mark]')].map((mark) => ({ left: parseFloat(mark.style.left), width: parseFloat(mark.style.width), current: mark.hasAttribute('data-current') }))

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { return this.dataset.testid === 'scroller' ? rect(0, 400) : this.dataset.testid === 'clip' ? rect(0, 100) : rect(0, 0) })
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) { return rect(this.startOffset * CHAR, (this.endOffset - this.startOffset) * CHAR) })
  vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) { return [rect(this.startOffset * CHAR, (this.endOffset - this.startOffset) * CHAR)] as unknown as DOMRectList })
})

describe('FindBar marks', () => {
  it('draws a box over every match, the current one marked, moving with Enter; Match case narrows them', () => {
    render(<Body />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'abc' } })
    expect(marks()).toEqual([
      { left: TEXT.indexOf('abc') * CHAR, width: 3 * CHAR, current: true },
      { left: TEXT.indexOf('ABC') * CHAR, width: 3 * CHAR, current: false },
    ])
    // The first ↩ goes to the one lit in the list and closes it; the next ones step on.
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    expect(marks().map((mark) => mark.current)).toEqual([true, false])
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    expect(marks().map((mark) => mark.current)).toEqual([false, true])
    fireEvent.click(screen.getByRole('button', { pressed: false, name: /case|大小写/i }))
    expect(marks()).toHaveLength(1)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } })
    expect(marks()).toEqual([])
  })

  it('text cut off by what holds it (a truncated line) has no box past the cut, and a box across the cut is cut', () => {
    render(<Body clip />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'abc' } })
    // "abc" at 56–80 px is inside the 100 px; "ABC" at 168 px is past it.
    expect(marks()).toEqual([{ left: TEXT.indexOf('abc') * CHAR, width: 3 * CHAR, current: true }])
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '"id":"abc","' } })
    expect(marks()).toEqual([{ left: TEXT.indexOf('"id"') * CHAR, width: 100 - TEXT.indexOf('"id"') * CHAR, current: true }])
  })

  it('a match across two coloured spans (its rect in two pieces) is one box, and a match wrapped onto two lines is two', () => {
    render(<Body />)
    const split = (range: Range): DOMRect[] => {
      const left = range.startOffset * CHAR, width = (range.endOffset - range.startOffset) * CHAR
      return [rect(left, CHAR), rect(left + CHAR, width - CHAR)]
    }
    vi.mocked(Range.prototype.getClientRects).mockImplementation(function (this: Range) { return split(this) as unknown as DOMRectList })
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'abc' } })
    expect(marks()).toEqual([
      { left: TEXT.indexOf('abc') * CHAR, width: 3 * CHAR, current: true },
      { left: TEXT.indexOf('ABC') * CHAR, width: 3 * CHAR, current: false },
    ])
    vi.mocked(Range.prototype.getClientRects).mockImplementation(function (this: Range) {
      const [first, second] = split(this)
      return [first, { ...second!, top: 20, bottom: 40, y: 20 }] as unknown as DOMRectList
    })
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'ab' } })
    expect(marks()).toHaveLength(4)
  })
})
