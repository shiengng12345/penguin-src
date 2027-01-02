// The list under a find box: what was found as it is typed; ↑↓ move, ↩ or a press goes there, Esc closes it.
import { fireEvent, render, screen, within } from '@testing-library/react'
import { useState, type ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { useFindDrop } from './FindDrop'
import { jsonHit, lineAt, lineStarts } from './findHits'

function Box(props: { all: readonly string[]; start?: string; onPick?(at: number): void; made?(at: number): void; outer?(): void }): ReactElement {
  const [query, setQuery] = useState(props.start ?? '')
  const [at, setAt] = useState(0)
  const found = query === '' ? [] : props.all.filter((one) => one.includes(query))
  const drop = useFindDrop({ query, total: found.length, current: found.length === 0 ? -1 : at, onMove: setAt, onPick: (i) => { setAt(i); props.onPick?.(i) }, hit: (i) => { props.made?.(i); return { at: i + 1, text: found[i] } } })
  return (
    <div onClick={props.outer} onKeyDown={(event) => { if (event.key === 'Escape') props.outer?.() }}>
      <div ref={drop.anchor}><input {...drop.input} aria-label="find" value={query} onChange={(event) => { setQuery(event.target.value); setAt(0) }} onKeyDown={drop.key} /></div>
      {drop.drop}
      <output>{at}</output>
    </div>
  )
}
const input = (): HTMLElement => screen.getByRole('textbox')
const type = (value: string): void => { fireEvent.change(input(), { target: { value } }) }
const drop = (): HTMLElement | null => screen.queryByTestId('find-drop')
const lit = (): string | null | undefined => drop()?.querySelector('[aria-selected="true"]')?.textContent
const ALL = ['pulsar one', 'redis', 'pulsar two', 'pulsar three']

describe('the list under a find box', () => {
  it('opens as it is typed with every place found, the words lit; a press goes there and closes it, and typing on opens it again', () => {
    const onPick = vi.fn()
    const outer = vi.fn()
    render(<Box all={ALL} onPick={onPick} outer={outer} />)
    expect(drop()).toBeNull()
    type('pulsar')
    const rows = within(drop()!).getAllByTestId('find-drop-row')
    expect(rows).toHaveLength(3)
    expect(rows[1]!.querySelector('mark')!.textContent).toBe('pulsar')
    fireEvent.click(rows[1]!)
    expect(onPick).toHaveBeenCalledExactlyOnceWith(1)
    // A press in the list is not one on what holds the box (a sheet's scrim, a row).
    expect(outer).not.toHaveBeenCalled()
    expect(drop()).toBeNull()
    type('pulsar t')
    expect(within(drop()!).getAllByTestId('find-drop-row')).toHaveLength(2)
    type('nothing')
    expect(drop()).toBeNull()
  })

  it('↑↓ move round, ↩ goes to the lit one, Esc closes only the list, leaving the box closes it', () => {
    const onPick = vi.fn()
    const outer = vi.fn()
    render(<Box all={ALL} onPick={onPick} outer={outer} />)
    type('pulsar')
    fireEvent.keyDown(input(), { key: 'ArrowUp' })
    expect(lit()).toContain('pulsar three')
    expect(input().getAttribute('aria-activedescendant')).toBe(drop()!.querySelector('[aria-selected="true"]')!.id)
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(onPick).toHaveBeenCalledExactlyOnceWith(1)
    // Closed: an arrow opens it again where it was.
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    expect(lit()).toContain('pulsar two')
    fireEvent.keyDown(input(), { key: 'Escape' })
    expect([drop(), outer.mock.calls.length]).toEqual([null, 0])
    fireEvent.keyDown(input(), { key: 'Escape' })
    expect(outer).toHaveBeenCalledTimes(1)
    fireEvent.click(input())
    expect(drop()).not.toBeNull()
    fireEvent.blur(input())
    expect(drop()).toBeNull()
  })

  it('a box drawn with what was typed before stays closed, and an IME\'s ↩ picks nothing', () => {
    const onPick = vi.fn()
    render(<Box all={ALL} start="pulsar" onPick={onPick} />)
    expect(drop()).toBeNull()
    type('pulsar ')
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 })
    expect(onPick).not.toHaveBeenCalled()
    expect(drop()).not.toBeNull()
  })

  it('makes only the rows in view, however many were found', () => {
    const made = new Set<number>()
    render(<Box all={Array.from({ length: 9000 }, (_, i) => `line ${i}`)} made={(at) => made.add(at)} />)
    type('line')
    expect(within(drop()!).getByTestId('find-drop-total').textContent).toMatch(/9000/)
    expect(within(drop()!).getAllByTestId('find-drop-row').length).toBeLessThan(20)
    expect(made.size).toBeLessThan(20)
    fireEvent.keyDown(input(), { key: 'ArrowUp' })
    expect(lit()).toContain('line 8999')
  })
})

describe('what a row says', () => {
  const text = JSON.stringify({ A: 1, PULSAR: { KYC: { TOKEN: 'x', URL: 'pulsar://a' }, LIST: [1, 2] } }, null, 2)
  const lines = text.split('\n')
  const at = (word: string): number => lines.findIndex((line) => line.includes(word))
  it('its line, the keys it is under and its value; a block by how much it holds', () => {
    expect(jsonHit(lines, at('pulsar://'))).toEqual({ at: at('pulsar://') + 1, path: ['PULSAR', 'KYC', 'URL'], text: '"pulsar://a"' })
    expect(jsonHit(lines, at('"PULSAR"'))).toEqual({ at: 3, path: ['PULSAR'], text: expect.stringMatching(/^\{ 2 .+ \}$/), unlit: true })
    expect(jsonHit(lines, at('"LIST"')).text).toMatch(/^\[ 2 .+ \]$/)
  })
  it('a text on one line, or broken while it is edited, still gives its line', () => {
    expect(jsonHit(['{"a":{"b":1}}'], 0)).toEqual({ at: 1, path: [], text: '{"a":{"b":1}}' })
    expect(jsonHit(['{', '  "a": {', '    "b" oops'], 2)).toEqual({ at: 3, path: ['a'], text: '"b" oops' })
  })
  it('the line an offset stands on', () => {
    const starts = lineStarts('ab\ncd\n\nef')
    expect([0, 2, 3, 6, 7, 8].map((offset) => lineAt(starts, offset))).toEqual([0, 0, 1, 2, 3, 3])
  })
})
