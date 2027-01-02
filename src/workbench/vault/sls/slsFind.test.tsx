// ⌘F's find keys in the logs (SlsFind): Enter, Shift+Enter, ⌃ and ⌄ always go to the current match, the same one too;
// the folds that open after a press (or typing) are followed; any other change of the page leaves the view alone.
// jsdom has no layout: each line of the list is 20 px high, one under the other, and the scroller shows 100 px of it.
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { useRef, useState, type ReactElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SlsFind } from './SlsFind'
import { FindTerms, ObjectValue } from './SlsObject'
import { jsonIn } from './slsJson'

const LINE = 20
const VIEW = 100
let top = 0

const box = (y: number, height: number): DOMRect => ({ top: y, bottom: y + height, left: 0, right: 0, width: 0, height, x: 0, y, toJSON: () => ({}) }) as DOMRect
/** The line a node is on: the list's child holding it. */
const lineOf = (node: Node): number => {
  const list = screen.getByTestId('list')
  let el = node instanceof HTMLElement ? node : node.parentElement
  while (el && el.parentElement !== list) el = el.parentElement
  return el ? [...list.children].indexOf(el) : -1
}

function Logs(props: { lines: ReactNode[]; version?: unknown; initial?: string; onQuery?(query: string): void; onSearchAll?(): void }): ReactElement {
  const target = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement | null>(null)
  const scrolls = (el: HTMLDivElement | null): void => {
    scroller.current = el
    if (el) Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = value } })
  }
  return (
    <>
      <SlsFind target={target} scroller={scroller} version={props.version} initial={props.initial} onQuery={props.onQuery} onClose={() => undefined} onSearchAll={() => props.onSearchAll?.()} />
      <div ref={scrolls} data-testid="scroller">
        <div ref={target} data-testid="list">{props.lines.map((line, i) => <div key={typeof line === 'string' ? line : `node ${i}`}>{line}</div>)}</div>
      </div>
    </>
  )
}

/** `n` lines of log text (`name 0`, `name 1`…), `say` put in some of them. */
const lines = (n: number, say: Record<number, string> = {}, name = 'line'): string[] => Array.from({ length: n }, (_, i) => say[i] ?? `${name} ${i}`)
const input = (): HTMLElement => screen.getByTestId('sls-find-input')
const count = (): string | null => screen.getByTestId('sls-find-count').textContent
/** The current match (selected: jsdom has no Highlight API), its line, and whether all of it is in the 100 px shown. */
const current = (): { line: number; shown: boolean; text: string } => {
  const range = window.getSelection()!.getRangeAt(0)
  const y = lineOf(range.startContainer) * LINE - top
  return { line: lineOf(range.startContainer), shown: y >= 0 && y + LINE <= VIEW, text: range.toString() }
}
/** Time going by: timers, and the find reading the page again 150 ms after it changed. */
const pass = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
/** Scrolled to the top by hand, a while after the last key. */
const awayAndLater = async (): Promise<void> => { top = 0; await pass(3000) }

beforeEach(() => {
  vi.useFakeTimers()
  top = 0
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { return this.dataset.testid === 'scroller' ? box(0, VIEW) : box(0, 0) })
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) { return box(lineOf(this.startContainer) * LINE - top, LINE) })
})
afterEach(() => { vi.useRealTimers() })

describe('⌘F: the find keys go to the current match', () => {
  it('one match: Enter, Shift+Enter, ⌄ and ⌃ each scroll to it again after the view was scrolled away', async () => {
    render(<Logs lines={lines(30, { 25: 'the needle is here' })} />)
    fireEvent.change(input(), { target: { value: 'needle' } })
    expect(count()).toBe('1/1')
    // Typing goes to the first match, as before.
    expect(current()).toMatchObject({ line: 25, shown: true, text: 'needle' })
    for (const press of [
      () => fireEvent.keyDown(input(), { key: 'Enter' }),
      () => fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true }),
      () => fireEvent.click(screen.getByTestId('sls-find-next')),
      () => fireEvent.click(screen.getByTestId('sls-find-prev')),
    ]) {
      await awayAndLater()
      expect(current().shown).toBe(false)
      press()
      expect(count()).toBe('1/1')
      expect(current()).toMatchObject({ line: 25, shown: true })
    }
  })

  it('three matches: Enter steps through them in order and scrolls to each, Shift+Enter goes back', async () => {
    render(<Logs lines={lines(30, { 5: 'needle one', 15: 'needle two', 25: 'needle three' })} />)
    fireEvent.change(input(), { target: { value: 'needle' } })
    expect(count()).toBe('1/3')
    expect(current()).toMatchObject({ line: 5, shown: true })
    // The first ↩ goes to the one lit in the list and closes it; the next ones step on.
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(count()).toBe('1/3')
    const seen: Array<[string | null, number, boolean]> = []
    const press = (shiftKey = false): void => { fireEvent.keyDown(input(), { key: 'Enter', shiftKey }); seen.push([count(), current().line, current().shown]) }
    press(); press(); press(); press(true); press(true)
    expect(seen).toEqual([['2/3', 15, true], ['3/3', 25, true], ['1/3', 5, true], ['3/3', 25, true], ['2/3', 15, true]])
  })

  it('its list says each match\'s log, time and field, and makes no live range for it', () => {
    const row = (n: number, name: string, value: string): ReactElement => <div data-log-row><span data-testid="sls-log-n">{n}</span><b data-testid="sls-log-time">10:0{n}</b><div data-testid="sls-log-fields"><span>level</span><div>INFO</div><span>{name}</span><div><i>{value.slice(0, 50)}</i>{value.slice(50)}</div></div></div>
    render(<Logs lines={[...lines(3), row(1, 'msg', `${'x'.repeat(60)} the needle far along`), row(2, 'needle_id', '42')]} />)
    const made = vi.spyOn(document, 'createRange')
    fireEvent.change(input(), { target: { value: 'needle' } })
    const rows = screen.getAllByTestId('find-drop-row').map((one) => one.textContent)
    expect(rows[0]).toMatch(/^110:01msg: …x+ the needle far along/)
    expect(rows[1]).toMatch(/^210:02needle_id: 42/)
    expect(made.mock.calls.length).toBeLessThanOrEqual(2)
    made.mockRestore()
  })

  it('pressed just before the folds holding the match open (they push it down): it is scrolled to again once they have', async () => {
    // As SlsView: once typing pauses (200 ms), what holds the text opens above it.
    function Folding(): ReactElement {
      const [open, setOpen] = useState(false)
      const timer = useRef(0)
      const typed = (): void => { window.clearTimeout(timer.current); timer.current = window.setTimeout(() => setOpen(true), 200) }
      return <Logs lines={[...lines(10), ...(open ? lines(20, {}, 'opened') : []), 'the needle', ...lines(10, {}, 'after')]} onQuery={typed} />
    }
    render(<Folding />)
    fireEvent.change(input(), { target: { value: 'needle' } })
    await pass(50)
    top = 0
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(current()).toMatchObject({ line: 10, shown: true })
    // The folds open at 200 ms (jsdom's act draws them when this step ends); the find reads the page 150 ms later.
    await pass(200)
    expect(screen.getByText('opened 0')).toBeTruthy()
    expect(current().shown).toBe(false)
    await pass(300)
    expect(count()).toBe('1/1')
    expect(current()).toMatchObject({ line: 30, shown: true })
  })

  it('a change of the page the owner did not ask the find for (a fold opened by hand, a refresh) leaves the view where it is', async () => {
    const { rerender } = render(<Logs lines={lines(30, { 25: 'the needle' })} version={1} />)
    fireEvent.change(input(), { target: { value: 'needle' } })
    expect(current().shown).toBe(true)
    await awayAndLater()
    // A fold opened by hand above the match: it moves down, the find reads the page again; the view stays.
    rerender(<Logs lines={[...lines(5), ...lines(10, {}, 'opened by hand'), ...lines(30, { 25: 'the needle' }).slice(5)]} version={1} />)
    await pass(600)
    expect(count()).toBe('1/1')
    expect(current()).toMatchObject({ line: 35, shown: false, text: 'needle' })
    expect(top).toBe(0)
    // A refresh: other logs drawn (a new version), the match in them; the view stays too.
    rerender(<Logs lines={lines(40, { 30: 'the needle again' }, 'new')} version={2} />)
    await pass(600)
    expect(current()).toMatchObject({ line: 30, shown: false })
    expect(top).toBe(0)
    // The next press goes there.
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(current()).toMatchObject({ line: 30, shown: true })
  })

  it('搜全部日志: once its logs are drawn, however long they take, the current match among them is scrolled to (as before)', async () => {
    let refresh = (): void => undefined
    function Searching(): ReactElement {
      const [page, setPage] = useState(1)
      const search = (): void => { window.setTimeout(() => setPage(2), 4000) }
      refresh = () => setPage((n) => n + 1)
      return <Logs lines={page === 1 ? lines(30, { 5: 'the needle' }) : lines(30, { 25: 'a needle in every log' }, 'found')} version={page} onSearchAll={search} />
    }
    render(<Searching />)
    fireEvent.change(input(), { target: { value: 'needle' } })
    await awayAndLater()
    fireEvent.click(screen.getByTestId('sls-find-search-all'))
    await pass(4000)
    expect(screen.getByText('found 0')).toBeTruthy()
    expect(current()).toMatchObject({ line: 25, shown: true })
    // Only that page: a refresh after it leaves the view alone.
    await awayAndLater()
    act(() => refresh())
    await pass(600)
    expect(current()).toMatchObject({ line: 25, shown: false })
    expect(top).toBe(0)
  })

  it('a tab shown again with its find text: the matches are marked, the view stays where it was left', async () => {
    top = 0
    render(<Logs lines={lines(30, { 25: 'the needle' })} initial="needle" />)
    await pass(600)
    expect(count()).toBe('1/1')
    expect(current()).toMatchObject({ line: 25, shown: false })
    expect(top).toBe(0)
  })

  it('the current match in a folded part of a JSON log (two letters open nothing as they are typed): the press opens that part, then scrolls to the match', async () => {
    const json = jsonIn('{"request":{"data":{"amount":"50","reason":"refund"}},"note":"none"}')!
    const object = <ObjectValue json={json} name="content" wrap={false} raw={<span>raw</span>} onPick={() => undefined} />
    render(<FindTerms.Provider value={['50']}><Logs lines={[...lines(29), object]} /></FindTerms.Provider>)
    const data = (): HTMLElement => within(screen.getByTestId('sls-object')).getByRole('button', { name: /data$/ })
    expect(data().getAttribute('aria-expanded')).toBe('false')
    fireEvent.change(input(), { target: { value: '50' } })
    expect(count()).toBe('1/1')
    // Found in the folded part's one-line preview.
    expect(window.getSelection()!.anchorNode!.parentElement!.closest('[data-testid="sls-object-preview"]')).toBeTruthy()
    await awayAndLater()
    expect(data().getAttribute('aria-expanded')).toBe('false')
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(data().getAttribute('aria-expanded')).toBe('true')
    await pass(600)
    expect(count()).toBe('1/1')
    expect(window.getSelection()!.anchorNode!.parentElement!.closest('[data-testid="sls-object-value"]')?.textContent).toBe('"50"')
    expect(current()).toMatchObject({ line: 29, shown: true, text: '50' })
  })
})

// The marks are boxes drawn over the matched text (not the CSS Highlight API: WebKit left its paint stale, so the owner
// saw 1/2 and the scroll but nothing lit). jsdom has no layout: a range's box is its line (20 px each), 8 px per
// character, from where it starts within one text node (a match over coloured pieces spans several nodes).
const CHAR = 8
const ID = 'penguin-01a226c6-c266-778a-bd33-f09a6810615d'
const marks = (): HTMLElement[] => [...screen.getByTestId('scroller').querySelectorAll<HTMLElement>('[data-find-mark]')]
const place = (mark: HTMLElement): { top: number; left: number; width: number; current: boolean } =>
  ({ top: parseFloat(mark.style.top), left: parseFloat(mark.style.left), width: parseFloat(mark.style.width), current: mark.hasAttribute('data-current') })

describe('⌘F: every match is lit, the current one stronger', () => {
  beforeEach(() => {
    vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
      const y = lineOf(this.startContainer) * LINE - top
      const same = this.startContainer === this.endContainer
      const rect = { ...box(y, LINE), left: same ? this.startOffset * CHAR : 0, width: (same ? this.endOffset - this.startOffset : this.toString().length) * CHAR }
      return [{ ...rect, right: rect.left + rect.width }] as unknown as DOMRectList
    })
  })

  it('a request id in a plain field (hyphens, digits, any case): each one lit where it is, the first the current one', () => {
    render(<Logs lines={lines(10, { 1: `reqId: ${ID}`, 3: `msg: done for ${ID.toUpperCase()}` })} />)
    fireEvent.change(input(), { target: { value: ID } })
    expect(count()).toBe('1/2')
    expect(marks().map(place)).toEqual([
      { top: 1 * LINE, left: 'reqId: '.length * CHAR, width: ID.length * CHAR, current: true },
      { top: 3 * LINE, left: 'msg: done for '.length * CHAR, width: ID.length * CHAR, current: false },
    ])
  })

  it('the current match is marked apart and moves with Enter; typing changes the marks; closing clears them', () => {
    const { rerender } = render(<Logs lines={lines(10, { 1: `a ${ID}`, 2: `b ${ID}` })} />)
    fireEvent.change(input(), { target: { value: 'penguin-01' } })
    expect(marks().map((mark) => place(mark).width)).toEqual([10 * CHAR, 10 * CHAR])
    fireEvent.change(input(), { target: { value: ID } })
    expect(marks().map((mark) => place(mark).width)).toEqual([ID.length * CHAR, ID.length * CHAR])
    expect(marks().map((mark) => place(mark).current)).toEqual([true, false])
    // The first ↩ goes to the one lit in the list and closes it; the next ones step on.
    fireEvent.keyDown(input(), { key: 'Enter' })
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(marks().map((mark) => place(mark).current)).toEqual([false, true])
    fireEvent.change(input(), { target: { value: '' } })
    expect(marks()).toEqual([])
    fireEvent.change(input(), { target: { value: ID } })
    rerender(<div data-testid="scroller" />)
    expect(marks()).toEqual([])
  })

  it('in the object view: the value inside its quotes (not the quotes), and inside a JSON string that was unpacked', () => {
    const content = JSON.stringify({ level: 'INFO', attributes: { reqid: ID }, payload: JSON.stringify({ header: { requestId: ID } }) })
    const object = <ObjectValue json={jsonIn(content)!} name="content" wrap={false} raw={<span>raw</span>} onPick={() => undefined} />
    render(<FindTerms.Provider value={[ID]}><Logs lines={[`reqId: ${ID}`, object]} /></FindTerms.Provider>)
    fireEvent.change(input(), { target: { value: ID } })
    expect(count()).toBe('1/3')
    const values = screen.getAllByTestId('sls-object-value').filter((value) => value.textContent === `"${ID}"`)
    // Both values drawn: the attribute and the one in the unpacked string.
    expect(values).toHaveLength(2)
    expect(within(screen.getByTestId('sls-object')).getAllByTestId('sls-object-unpacked').length).toBeGreaterThan(0)
    expect(marks().map(place).map(({ width, current }) => ({ width, current }))).toEqual([
      { width: ID.length * CHAR, current: true }, { width: ID.length * CHAR, current: false }, { width: ID.length * CHAR, current: false },
    ])
  })

  it('a long page: only the matches on and near the screen are drawn', () => {
    render(<Logs lines={lines(300, {}, 'needle')} />)
    fireEvent.change(input(), { target: { value: 'needle' } })
    expect(count()).toBe('1/300')
    const drawn = marks().map((mark) => place(mark).top)
    expect(drawn.length).toBeGreaterThan(4)
    expect(drawn.length).toBeLessThan(20)
    expect(Math.max(...drawn)).toBeLessThan(VIEW * 3)
  })
})
