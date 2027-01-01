import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { BELOW_PINS, pinnedIn, usePinned } from './pinned'

// jsdom lays nothing out: a box's sizes and where it is drawn are read from its data-* here.
const num = (el: Element, name: string): number => Number((el as HTMLElement).dataset[name] ?? 0)
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return num(this, 'h') })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return num(this, 'h') })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) { return { top: num(this, 'top'), bottom: num(this, 'top') + num(this, 'h') } as DOMRect })
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) { return ((this as HTMLElement).dataset.top === undefined ? [] : [{}]) as unknown as DOMRectList })
})

const STICKY = { position: 'sticky', top: '-24px' } as const
/** A page 600 tall that scrolls, drawn 100 down the window, with 24 of padding at its top (which a sticky box sits under). */
function Page(props: { children: ReactNode }): ReactElement {
  return <div data-testid="page" data-h="600" data-top="100" style={{ overflowY: 'auto', paddingTop: '24px' }}>{props.children}</div>
}
/** A bar 40 tall, and the list after it: `at` is where the bar is drawn, `list` where the list's first row is. */
function Bar(props: { q?: string; at?: number; list?: number; style?: Record<string, string>; id?: string; h?: number; wide?: boolean }): ReactElement {
  const bar = usePinned<HTMLDivElement>(props.q)
  // `wide`: a box shown only in another layout (no data-top: not drawn) between the bar and the list (Agent 任务's
  // findings table; a section here, since only the DataTable kit writes a raw table).
  return <><div ref={bar} data-testid={props.id ?? 'bar'} data-h={props.h ?? 40} data-top={props.at} style={props.style ?? STICKY} />{props.wide && <section />}<ul data-testid="list" data-top={props.list} /></>
}
const told = (name: string): string => screen.getByTestId('page').style.getPropertyValue(name)

describe('usePinned: what a pinned bar owes the page it scrolls in', () => {
  it('tells the page how far down the bar reaches, so nothing scrolled or focused into view lands under it', () => {
    const page = render(<Page><Bar /></Page>)
    expect(pinnedIn(screen.getByTestId('bar'))).toBe(screen.getByTestId('page'))
    // The bar is held 24 above the padded top (top: -24px), 40 tall: it covers the page's first 40.
    expect(told('--pg-pinned')).toBe('16px')
    expect(told('--pg-reach')).toBe('40px')
    expect(told('--pg-under')).toBe('560px')
    // Inside the bar it is 0: nothing in the bar is ever kept below the bar.
    expect(screen.getByTestId('bar').style.getPropertyValue('--pg-reach')).toBe('0px')
    // The bar gone, the page is told nothing.
    page.rerender(<Page><ul /></Page>)
    expect(screen.getByTestId('page').getAttribute('style')).not.toMatch(/scroll-padding|--pg-/)
  })

  it('never pads the page at its top (12-07): a browser then scrolled the page as the bar\'s own box was typed in', () => {
    render(<Page><Bar /><Bar id="tools" h={50} style={{ position: 'sticky', top: '16px' }} /></Page>)
    const look = getComputedStyle(screen.getByTestId('page'))
    for (const name of ['scroll-padding', 'scroll-padding-top', 'scroll-padding-block', 'scroll-padding-block-start']) expect(look.getPropertyValue(name), name).toMatch(/^(|auto|0px)$/)
    // A jump's target takes the page's reach as its own scroll margin instead.
    expect(BELOW_PINS).toBe('scroll-mt-[var(--pg-reach,0px)]')
  })

  it('bars pinned one under another: the page is told the lowest edge', () => {
    render(<Page><Bar id="bar" /><Bar id="tools" h={50} style={{ position: 'sticky', top: '16px' }} /></Page>)
    // The second sticks 16 below the padded top (under the first) and is 50 tall: 24 + 16 + 50.
    expect(told('--pg-reach')).toBe('90px')
    expect(told('--pg-under')).toBe('510px')
  })

  it.each([
    ['not sticky (a layout that does not pin it)', { position: 'static', top: '0px' }],
    ['sticky with no top: it never sticks', { position: 'sticky' }],
  ])('a bar that is %s is not pinned, and the page is told nothing', (_why, style) => {
    render(<Page><Bar style={style} /></Page>)
    expect(pinnedIn(screen.getByTestId('bar'))).toBeNull()
    expect(told('--pg-reach')).toBe('')
  })

  it.each([
    ['hidden', false],
    ['clip', true],
  ] as const)('a card between the bar and its page with overflow %s: pinned = %s', (overflowY, pinned) => {
    render(<Page><section style={{ overflowY }}><Bar /></section></Page>)
    expect(pinnedIn(screen.getByTestId('bar'))).toBe(pinned ? screen.getByTestId('page') : null)
    expect(told('--pg-reach')).toBe(pinned ? '40px' : '')
  })

  // The page's top is at 100; its padding (24) and the bar's top (-24) hold the bar at 100, so its foot is at 140.
  const scrolledTo = (first: Partial<Parameters<typeof Bar>[0]>, then: Partial<Parameters<typeof Bar>[0]>): number => {
    const page = render(<Page><Bar q="a" {...first} /></Page>)
    screen.getByTestId('page').scrollTop = 300
    page.rerender(<Page><Bar q="a" {...first} {...then} /></Page>)
    return screen.getByTestId('page').scrollTop
  }

  it('a change in what the bar filters by brings the start of the list back under the bar', () => {
    // The list's first row is at 90: 50 of it are above the bar's foot.
    expect(scrolledTo({ at: 100, list: 90 }, { q: 'b' })).toBe(250)
  })

  it('what follows the bar is the first box drawn after it: narrow, Agent 任务 hides its findings table and shows cards', () => {
    expect(scrolledTo({ at: 100, list: 90, wide: true }, { q: 'b' })).toBe(250)
  })

  it('a bar pinned before the change that the page moved out from under goes back where it was pinned (12-07)', () => {
    // WebKit, laying out a key typed in the structure report's filter, took the page up 209: the bar came loose at 309.
    expect(scrolledTo({ at: 100, list: 140 }, { q: 'b', at: 309, list: 349 })).toBe(509)
  })

  it('a bar not pinned before the change stays the same way down the page', () => {
    // Laid out at 180 (80 below where it would be held); the change moved the page so the bar went to 230.
    expect(scrolledTo({ at: 180, list: 220 }, { q: 'b', at: 230, list: 270 })).toBe(350)
  })

  it('a list grown short pushes its pinned bar up with its column\'s end: the start comes back under where the bar is held', () => {
    // Pushed 20 up (at 80), the list's first row at 20: the bar is held at 100, so its foot belongs at 140, 120 below the
    // row. Measured from where the bar was pushed to (its foot at 120), the page went back 100 and the bar still hid rows.
    expect(scrolledTo({ at: 100, list: 140 }, { q: 'b', at: 80, list: 20 })).toBe(180)
  })

  it.each([
    ['long again a render later: the bar goes back where it was pinned', false, 200],
    ['short for good (its end): the page stays at its end', true, 0],
  ])('a page laid out short for a moment cuts the scroll (the Argo map\'s status filter, 12-07); %s', async (_why, stays, end) => {
    const page = render(<Page><Bar q="a" at={100} list={140} /></Page>)
    // The browser cuts the page to what it can scroll while it is short: here to its top, where the bar is drawn 200 down.
    let top = 900
    let short = true
    Object.defineProperty(screen.getByTestId('page'), 'scrollTop', { configurable: true, get: () => top, set: (y: number) => { top = short ? 0 : y } })
    top = 0
    page.rerender(<Page><Bar q="b" at={300} list={340} /></Page>)
    // The map's own height back (its next render), before the microtask the hook left.
    short = stays
    await Promise.resolve()
    expect(top).toBe(end)
  })

  it.each([
    ['nothing changed', { at: 100, list: 90 }, {}],
    ['the start is already in sight', { at: 100, list: 150 }, { q: 'b' }],
    ['the bar is still where it was laid out (the page is not scrolled past it)', { at: 180, list: 170 }, { q: 'b' }],
    ['the bar is not pinned in this layout', { at: 100, list: 90, style: { position: 'static' } }, { q: 'b' }],
    ['nothing is drawn after the bar', { at: 100 }, { q: 'b' }],
  ])('the page stays where it is when %s', (_why, first, then) => {
    expect(scrolledTo(first, then)).toBe(300)
  })

  // The bar's foot is at 140: the page's top 100, its padding 24 and the bar's top -24 hold the bar at 100, 40 tall.
  describe('keyboard focus that lands under the bar comes out below it', () => {
    function Focused(props: { top: number; h?: number; inBar?: boolean; dialog?: boolean; kind?: 'input' | 'button' }): ReactElement {
      const bar = usePinned<HTMLDivElement>()
      const one = props.kind === 'button' ? <button type="button" data-testid="one" data-top={props.top} data-h={props.h ?? 30} /> : <input data-testid="one" data-top={props.top} data-h={props.h ?? 30} />
      return (
        <Page>
          <div ref={bar} data-testid="bar" data-h={40} data-top={100} style={STICKY}>{props.inBar ? one : <input />}</div>
          {props.inBar ? null : props.dialog ? <div role="dialog" style={{ position: 'fixed' }}>{one}</div> : one}
        </Page>
      )
    }
    const focusAt = (props: Parameters<typeof Focused>[0]): number => {
      render(<Focused {...props} />)
      screen.getByTestId('page').scrollTop = 300
      screen.getByTestId('one').focus()
      return screen.getByTestId('page').scrollTop
    }

    it('a field 20 under the bar\'s foot: the page scrolls back 20', () => {
      expect(focusAt({ top: 120 })).toBe(280)
    })

    it.each([
      ['it is in the bar (typing there never moves the page)', { top: 110, inBar: true }],
      ['it is already below the bar', { top: 150 }],
      ['it is wholly above the page (the browser brings it into view itself)', { top: 20 }],
      ['it is in a dialog over the page', { top: 120, dialog: true }],
    ])('the page stays where it is when %s', (_why, props) => {
      expect(focusAt(props)).toBe(300)
    })

    it('a click (no focus ring) under the bar moves nothing', () => {
      render(<Focused top={120} kind="button" />)
      const page = screen.getByTestId('page')
      page.scrollTop = 300
      const button = screen.getByTestId('one')
      fireEvent.mouseDown(button)
      button.focus()
      fireEvent.mouseUp(button)
      expect(document.activeElement).toBe(button)
      expect(page.scrollTop).toBe(300)
    })
  })
})
