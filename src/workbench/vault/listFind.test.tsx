import { fireEvent, render, screen } from '@testing-library/react'
import { useState, type ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'

// Penguin's app storage reads its values at start: none here.
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined)) }))

import { expectPinnedIn, pinLook } from '@/test/pinned'
import { pinnedIn } from '../components/page'
import { ListColumn, ListRow } from './parts'

// Ops › Argo CD and Jenkins: the list column (owner 2026-12-06: its find box stays in sight while the list scrolls).
// Held as ArgoPane and JenkinsPane hold it: narrow, the list sits over the page and the two scroll as one.
const column = (
  <div className="flex min-h-0 max-md:flex-col max-md:overflow-y-auto" data-testid="pane">
    <ListColumn pinFind testId="list" title="Apps" find={{ value: '', label: 'Find', onChange: () => undefined }} under={<div data-testid="filter" />}>rows</ListColumn>
  </div>
)

describe('the list column\'s find box', () => {
  it('narrow, the list scrolls with the page: the find is pinned at its top, and the filter it opens scrolls away', () => {
    pinLook({ narrow: true })
    render(column)
    const find = screen.getByTestId('list-find')
    expectPinnedIn(find, screen.getByTestId('pane'))
    expect(find.contains(screen.getByRole('searchbox', { name: 'Find' }))).toBe(true)
    // Pinned with the find, the open filter covered most of a small window.
    expect(find.contains(screen.getByTestId('filter'))).toBe(false)
    // Nothing of the pinned box lies over the first row: no margin pulls the rows up under it.
    expect(find.className).not.toMatch(/-m[yb]-/)
  })

  it('wide, the rows scroll in their own box under the find: nothing to pin', () => {
    pinLook()
    render(column)
    expect(pinnedIn(screen.getByTestId('list-find'))).toBeNull()
    expect(screen.getByTestId('list').lastElementChild).toHaveClass('overflow-y-auto')
  })

  it('↑↓ light a row found and ↩ opens it, the keyboard staying in the box; nothing is lit before something is typed', () => {
    const open = vi.fn()
    function Apps(): ReactElement {
      const [find, setFind] = useState('')
      return <ListColumn testId="list" title="Apps" find={{ value: find, label: 'Find', onChange: setFind }}>{['payment', 'member', 'payment-web'].filter((one) => one.includes(find)).map((one) => <ListRow key={one} selected={false} onClick={() => open(one)} testId="row">{one}</ListRow>)}</ListColumn>
    }
    render(<Apps />)
    const box = screen.getByRole('searchbox', { name: 'Find' })
    const lit = (): Array<string | null> => screen.getAllByTestId('row').filter((row) => row.hasAttribute('data-list-at')).map((row) => row.textContent)
    fireEvent.focus(box)
    fireEvent.keyDown(box, { key: 'Enter' })
    expect([lit(), open.mock.calls]).toEqual([[], []])
    fireEvent.change(box, { target: { value: 'pay' } })
    expect(lit()).toEqual(['payment'])
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    expect(lit()).toEqual(['payment-web'])
    expect(box.getAttribute('aria-activedescendant')).toBe(screen.getAllByTestId('row')[1]!.id)
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(open).toHaveBeenCalledExactlyOnceWith('payment-web')
    fireEvent.change(box, { target: { value: 'paym' } })
    expect(lit()).toEqual(['payment'])
    fireEvent.blur(box)
    expect(lit()).toEqual([])
  })
})
