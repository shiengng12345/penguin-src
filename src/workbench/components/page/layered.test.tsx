// The layered kit's marker along either axis: useThumb measures down a column with `axis: 'y'`, SlideMark slides it
// there in the rules table's 140 ms; and the empty scene's one mascot, its numbered steps, and its mascot-free form.
import { render, screen } from '@testing-library/react'
import { useRef, type ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EmptyScene, Segmented, SlideMark, useThumb } from './layered'

const wantMotion = (reduce: boolean): void => {
  window.matchMedia = ((query: string) => ({ matches: reduce && query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia
}

/** A column of three 30 px rows, 2 px apart; jsdom has no layout, so offsetTop/offsetHeight come from data attributes. */
function Column(props: { on: number; axis?: 'x' | 'y' }): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const thumb = props.axis === 'x' ? useThumb(ref, '[aria-selected="true"]', props.on) : useThumb(ref, '[aria-selected="true"]', props.on, 'y')
  return (
    <div ref={ref}>
      <SlideMark thumb={thumb} testId="mark" />
      {[0, 1, 2].map((i) => <div key={i} role="option" aria-selected={i === props.on} data-top={i * 32} />)}
    </div>
  )
}

describe('a column\'s marker', () => {
  const offsets = (): void => {
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return Number(this.dataset.top ?? 0) })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.dataset.top === undefined ? 0 : 30 })
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) { return Number(this.dataset.top ?? 0) / 2 })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.dataset.top === undefined ? 0 : 40 })
  }
  afterEach(() => {
    vi.restoreAllMocks()
    delete (HTMLElement.prototype as { animate?: unknown }).animate
  })

  it('axis y: sits on the chosen row by top and height, and slides down to the next in 140 ms', () => {
    offsets()
    const slide = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, writable: true, value: slide })
    wantMotion(false)
    const view = render(<Column on={0} />)
    const mark = screen.getByTestId('mark')
    expect(mark.style.height).toBe('30px')
    expect(mark.style.width).toBe('')
    expect(mark.style.transform).toBe('translateY(0px)')
    view.rerender(<Column on={2} />)
    expect(mark.style.transform).toBe('translateY(64px)')
    expect(slide).toHaveBeenCalledTimes(1)
    expect(slide).toHaveBeenCalledWith([{ transform: 'translateY(0px) scaleY(1)' }, { transform: 'translateY(64px)' }], { duration: 140, easing: 'cubic-bezier(0.2, 0, 0, 1)' })
    // Less motion asked for: it is there at once.
    wantMotion(true)
    view.rerender(<Column on={1} />)
    expect(mark.style.transform).toBe('translateY(32px)')
    expect(slide).toHaveBeenCalledTimes(1)
  })

  it('axis x stays the default: left and width, as every row of choices had it', () => {
    offsets()
    render(<Column on={2} axis="x" />)
    const mark = screen.getByTestId('mark')
    expect(mark.style.width).toBe('40px')
    expect(mark.style.transform).toBe('translateX(32px)')
  })

  it('draws nothing until it is measured (a hidden column)', () => {
    render(<Column on={1} />)
    expect(screen.queryByTestId('mark')).toBeNull()
  })
})

describe('the empty scene', () => {
  it('one mascot about 108 px, no floe and no bob; the steps numbered, each title in bold first', () => {
    const { container } = render(<EmptyScene title="t" lead="l" steps={[{ title: 'one', text: 'first' }, { title: 'two' }]} />)
    const images = container.querySelectorAll('img')
    expect(images).toHaveLength(1)
    expect(images[0]!.className).toContain('w-[108px]')
    expect(images[0]!.className).not.toContain('pg-ly-bob')
    expect(container.querySelector('.rounded-round.bg-white')).toBeNull()
    const steps = screen.getByTestId('empty-steps')
    expect(steps.tagName).toBe('OL')
    expect([...steps.querySelectorAll('li')].map((li) => li.querySelector('b')!.textContent)).toEqual(['one', 'two'])
    expect(steps.querySelector('li')!.textContent).toBe('1onefirst')
  })

  it('mascot={false}: the same words and steps without the penguin', () => {
    const { container } = render(<EmptyScene title="t" lead="l" mascot={false} steps={[{ title: 'one' }]} />)
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByText('t').tagName).toBe('H2')
    expect(screen.getByTestId('empty-steps').querySelectorAll('li')).toHaveLength(1)
  })
})

describe('Segmented', () => {
  it('marks the chosen option like the Ops tool switch: the main surface and a line, never a shadow (REVIEW-1 #4)', () => {
    const { container } = render(<Segmented label="view" value="b" options={[{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]} onChange={() => {}} />)
    expect(screen.getByRole('radio', { name: 'B' }).className).toContain('bg-[var(--pg-main)]')
    expect(container.innerHTML).not.toMatch(/shadow-|bg-card/)
  })
})
