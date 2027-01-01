import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { SitesList, type SitesListSite } from './SitesList'

const env = (name: string) => ({ env: name })
// The owner's order, kept as it is (CP before AP, UAT before QAT inside CP).
const SITES: SitesListSite[] = [
  { key: 'SA', environments: [env('QAT'), env('UAT'), env('STRESS')] },
  { key: 'CP', environments: [env('UAT'), env('QAT')] },
  { key: 'AP', environments: [] },
]

afterEach(() => cleanup())

const rows = (): HTMLElement[] => screen.getAllByRole('option')
const names = (): string[] => rows().map((row) => `${row.dataset.site}/${row.dataset.env}`)

describe('the sites list', () => {
  it('keeps the owner\'s order: sites as bold headings, each environment a row with its colour dot', () => {
    render(<SitesList sites={SITES} value={null} onPick={() => undefined} testId="ops-place" />)
    expect(screen.getAllByTestId('sites-site').map((group) => group.firstElementChild?.textContent)).toEqual(['SA', 'CP', 'AP'])
    expect(names()).toEqual(['SA/QAT', 'SA/UAT', 'SA/STRESS', 'CP/UAT', 'CP/QAT'])
    const dot = (row: HTMLElement): string => (row.querySelector('span[aria-hidden="true"]') as HTMLElement).style.backgroundColor
    expect(dot(rows()[0]!)).toBe('var(--pg-env-qat)')
    expect(dot(rows()[1]!)).toBe('var(--pg-env-uat)')
    expect(dot(rows()[2]!)).toBe('var(--pg-env-stress)')
    expect(screen.getByRole('listbox').getAttribute('data-testid')).toBe('ops-place')
  })

  it('a site with no environment says so in a quiet row', () => {
    render(<SitesList sites={SITES} value={null} onPick={() => undefined} />)
    const ap = screen.getAllByTestId('sites-site')[2]!
    expect(within(ap).getByTestId('sites-no-envs').textContent).toBe('No environments yet')
    expect(within(ap).queryByRole('option')).toBeNull()
  })

  it('marks the place shown (any case), and a click picks a row', () => {
    const pick = vi.fn()
    render(<SitesList sites={SITES} value={{ site: 'cp', env: 'qat' }} onPick={pick} />)
    expect(rows().filter((row) => row.getAttribute('aria-selected') === 'true').map((row) => `${row.dataset.site}/${row.dataset.env}`)).toEqual(['CP/QAT'])
    fireEvent.click(rows()[1]!)
    expect(pick).toHaveBeenCalledWith({ site: 'SA', env: 'UAT' })
  })

  it('the keyboard: ↓ ↑ Home End move, a letter jumps, Enter and Space pick', () => {
    const pick = vi.fn()
    render(<SitesList sites={SITES} value={{ site: 'SA', env: 'QAT' }} onPick={pick} />)
    const list = screen.getByRole('listbox')
    const active = (): string | null => list.getAttribute('aria-activedescendant')
    const idOf = (index: number): string => rows()[index]!.id
    expect(active()).toBe(idOf(0))
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    expect(active()).toBe(idOf(1))
    fireEvent.keyDown(list, { key: 'End' })
    expect(active()).toBe(idOf(4))
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    expect(active()).toBe(idOf(4))
    fireEvent.keyDown(list, { key: 'Home' })
    expect(active()).toBe(idOf(0))
    fireEvent.keyDown(list, { key: 's' })
    expect(active()).toBe(idOf(2))
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(pick).toHaveBeenLastCalledWith({ site: 'SA', env: 'STRESS' })
    fireEvent.keyDown(list, { key: 'ArrowUp' })
    fireEvent.keyDown(list, { key: ' ' })
    expect(pick).toHaveBeenLastCalledWith({ site: 'SA', env: 'UAT' })
    // ⌘↵ is a page's own: nothing here.
    fireEvent.keyDown(list, { key: 'Enter', metaKey: true })
    expect(pick).toHaveBeenCalledTimes(2)
  })

  it('a row says its state on the right: a red dot and the word when it cannot be reached, a grey word when not set', () => {
    render(<SitesList sites={SITES} value={null} onPick={() => undefined}
      stateOf={(site, e) => (site === 'SA' && e === 'QAT' ? { kind: 'bad', word: 'Unreachable' } : site === 'CP' && e === 'UAT' ? { kind: 'off', word: 'Not set' } : null)} />)
    const states = screen.getAllByTestId('sites-env-state')
    expect(states.map((state) => [state.closest('[role="option"]')?.getAttribute('data-env'), state.dataset.kind, state.textContent])).toEqual([['QAT', 'bad', 'Unreachable'], ['UAT', 'off', 'Not set']])
    expect(states[0]!.querySelector('span')).not.toBeNull()
    expect(states[1]!.querySelector('span')).toBeNull()
  })

  it('no sites: a quiet line and a link to add one in Settings; still loading: quiet rows; a failed read: one line and Retry', () => {
    const reload = vi.fn()
    const { rerender } = render(<SitesList sites={[]} value={null} onPick={() => undefined} />)
    expect(screen.getByTestId('sites-none').textContent).toContain('No sites yet.')
    expect(screen.getByTestId('sites-none').querySelector('a')?.getAttribute('href')).toBe('#settings/sites')
    rerender(<SitesList sites={[]} loading value={null} onPick={() => undefined} />)
    expect(screen.getByTestId('sites-loading').getAttribute('aria-busy')).toBe('true')
    rerender(<SitesList sites={[]} error="offline" onReload={reload} value={null} onPick={() => undefined} />)
    expect(screen.getByTestId('sites-error').textContent).toContain('The sites could not be read.')
    expect(screen.queryByRole('listbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(reload).toHaveBeenCalledTimes(1)
    // A list read before stays when a later read fails.
    rerender(<SitesList sites={SITES} error="offline" onReload={reload} value={null} onPick={() => undefined} />)
    expect(screen.getByRole('listbox')).toBeTruthy()
  })

  it('draws its own heading and the 「+」 to Settings › sites, outside any nav; in Avren a line above it', () => {
    const { rerender } = render(<SitesList sites={SITES} value={null} onPick={() => undefined} />)
    expect(screen.getByRole('heading', { name: 'Sites' })).toBeTruthy()
    const add = screen.getByTestId('sites-add')
    expect(add.getAttribute('href')).toBe('#settings/sites')
    expect(add.getAttribute('aria-label')).toBe('Add a site')
    expect(add.closest('nav')).toBeNull()
    expect(screen.queryByRole('separator')).toBeNull()
    rerender(<SitesList layout="avren" sites={SITES} value={null} onPick={() => undefined} />)
    expect(screen.getByRole('separator')).toBeTruthy()
  })

  it('a long environment name is cut with its full name on hover', () => {
    const long = 'PERFORMANCE-REGRESSION-SANDBOX-EAST'
    render(<SitesList sites={[{ key: 'SA', environments: [env(long)] }]} value={null} onPick={() => undefined} />)
    const label = within(rows()[0]!).getByTitle(long)
    expect(label.className).toContain('truncate')
  })
})
