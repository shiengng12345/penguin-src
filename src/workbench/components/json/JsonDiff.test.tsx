import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { deletePersistedValue } from '@/lib/app-persistence'
import { en as EN } from '../../lib/i18n/en'
import { setLanguage } from '../../lib/i18n'
import { JsonDiff, MERGED_KEY } from './JsonDiff'

const same = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`S${i}`, `v${i}`]))
const LEFT = {
  DB_HOST: 'pg-left.example.invalid',
  ...same,
  SIGNING: { verify: { requesters: { jackpot: { keys: ['abc111def'] }, fpms: { enforce: false, keys: ['k1'] } } } },
  SMS: 'demo-sms',
  MAIL: 'no-reply@example.invalid',
}
const RIGHT = {
  DB_HOST: 'pg-right.example.invalid',
  ...same,
  SIGNING: { verify: { requesters: { jackpot: { keys: ['abc222def'] } } } },
  LEGACY: 'old',
}

beforeEach(() => {
  setLanguage('en', { remember: false })
  deletePersistedValue(MERGED_KEY)
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true })
})

const heads: [string, string] = ['left place', 'right place']
const row = (path: string, side: 'L' | 'R') => screen.getAllByTestId(`diff-${side}`).find((cell) => cell.dataset.path === path && !cell.dataset.close)!

describe('JsonDiff', () => {
  it('lines both sides up by key: a block only the left has is red, the right a hatched gap of the same height with a copy chip', () => {
    const across = vi.fn()
    render(<JsonDiff left={LEFT} right={RIGHT} heads={heads} title="Compare" onCopyAcross={across} />)
    expect(screen.getByTestId('json-diff').dataset.mode).toBe('side')
    const fpms = screen.getAllByTestId('diff-L').filter((cell) => cell.dataset.path?.startsWith('SIGNING.verify.requesters.fpms'))
    expect(fpms).toHaveLength(6)
    expect(fpms.every((cell) => cell.className.includes('vc-del'))).toBe(true)
    const gaps = screen.getAllByTestId('diff-gap-R')
    expect(gaps.length).toBe(6 + 2)
    const chips = screen.getAllByRole('button', { name: /Copy to the right/ })
    expect(chips.map((chip) => chip.textContent)).toEqual([`${EN['json.copy_right']}${EN['json.lines_other'].replace('{count}', '6')}`, `${EN['json.copy_right']}${EN['json.lines_other'].replace('{count}', '2')}`])
    fireEvent.click(chips[1]!)
    expect(across).toHaveBeenCalledWith('R', [{ at: ['SMS'], value: 'demo-sms' }, { at: ['MAIL'], value: 'no-reply@example.invalid' }])
    fireEvent.click(chips[0]!)
    expect(across).toHaveBeenLastCalledWith('R', [{ at: ['SIGNING', 'verify', 'requesters', 'fpms'], value: { enforce: false, keys: ['k1'] } }])
    expect(row('LEGACY', 'R').className).toContain('vc-add')
    expect(screen.getByRole('button', { name: /Copy to the left/ }).textContent).toContain(EN['json.lines_one'].replace('{count}', '1'))
  })

  it('marks a changed value amber and lights only the characters that differ', () => {
    render(<JsonDiff left={LEFT} right={RIGHT} heads={heads} title="Compare" />)
    const key = row('SIGNING.verify.requesters.jackpot.keys[0]', 'L')
    expect(key.className).toContain('vc-chg')
    expect(key.querySelector('mark')!.textContent).toBe('111')
    expect(row('SIGNING.verify.requesters.jackpot.keys[0]', 'R').querySelector('mark')!.textContent).toBe('222')
    expect(row('DB_HOST', 'L').querySelector('mark')!.textContent).toBe('lef')
  })

  it('folds unchanged stretches, opens one on a click, and shows only the differences when asked', () => {
    render(<JsonDiff left={LEFT} right={RIGHT} heads={heads} title="Compare" />)
    const fold = screen.getByRole('button', { name: EN['json.expand_same'].replace('{n}', '7') })
    expect(screen.queryAllByTestId('diff-L').some((cell) => cell.dataset.path === 'S3')).toBe(false)
    fireEvent.click(fold)
    expect(screen.queryAllByTestId('diff-L').some((cell) => cell.dataset.path === 'S3')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: EN['json.only_diff'] }))
    expect(screen.queryAllByTestId('diff-L').some((cell) => cell.dataset.path === 'S0')).toBe(false)
  })

  it('goes from one difference to the next with the arrows and F7, the minimap jumps, and the breadcrumb says where', () => {
    render(<JsonDiff left={LEFT} right={RIGHT} heads={heads} title="Compare" />)
    const counter = screen.getByTestId('diff-counter')
    expect(counter.textContent).toBe(EN['json.nth'].replace('{n}', '0').replace('{total}', '5'))
    fireEvent.click(screen.getByRole('button', { name: EN['json.next'] }))
    expect(counter.textContent).toBe(EN['json.nth'].replace('{n}', '1').replace('{total}', '5'))
    fireEvent.keyDown(screen.getByTestId('diff-lines'), { key: 'F7' })
    fireEvent.keyDown(screen.getByTestId('diff-lines'), { key: 'F7' })
    expect(counter.textContent).toBe(EN['json.nth'].replace('{n}', '3').replace('{total}', '5'))
    expect(screen.getByTestId('diff-crumb-L').textContent).toContain('fpms')
    fireEvent.keyDown(screen.getByTestId('diff-lines'), { key: 'F7', shiftKey: true })
    expect(counter.textContent).toBe(EN['json.nth'].replace('{n}', '2').replace('{total}', '5'))
    fireEvent.click(within(screen.getByTestId('minimap')).getByRole('button', { name: EN['json.jump'].replace('{n}', '5') }))
    expect(counter.textContent).toBe(EN['json.nth'].replace('{n}', '5').replace('{total}', '5'))
    expect(screen.getByTestId('diff-crumb-R').textContent).toContain('LEGACY')
  })

  it('switches to one merged JSON (− left only, + right only) and remembers it; a narrow window opens merged', () => {
    const { unmount } = render(<JsonDiff left={LEFT} right={RIGHT} heads={heads} title="Compare" />)
    fireEvent.click(screen.getByRole('radio', { name: EN['json.merged'] }))
    expect(screen.getByTestId('json-diff').dataset.mode).toBe('merged')
    const signs = screen.getAllByTestId('diff-merged').filter((r) => r.dataset.path === 'DB_HOST').map((r) => r.dataset.sign)
    expect(signs).toEqual(['−', '+'])
    unmount()
    render(<JsonDiff left={LEFT} right={RIGHT} heads={heads} title="Compare" />)
    expect(screen.getByTestId('json-diff').dataset.mode).toBe('merged')
  })

  it('merged, a run only one side has still copies across from its first line', () => {
    Object.defineProperty(window, 'innerWidth', { value: 728, configurable: true })
    const across = vi.fn()
    render(<JsonDiff left={LEFT} right={RIGHT} heads={heads} title="Compare" onCopyAcross={across} />)
    expect(screen.getAllByRole('button', { name: /Copy to the right/ })).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: /Copy to the left/ }))
    expect(across).toHaveBeenCalledWith('L', [{ at: ['LEGACY'], value: 'old' }])
  })

  it('opens merged at 728 wide', () => {
    Object.defineProperty(window, 'innerWidth', { value: 728, configurable: true })
    render(<JsonDiff left={LEFT} right={RIGHT} heads={heads} title="Compare" />)
    expect(screen.getByTestId('json-diff').dataset.mode).toBe('merged')
  })

  it('wraps nothing by default (a click opens one row); 换行 wraps every row', () => {
    render(<JsonDiff left={LEFT} right={RIGHT} heads={heads} title="Compare" />)
    expect(row('DB_HOST', 'L').dataset.wrap).toBe('off')
    fireEvent.click(row('DB_HOST', 'L'))
    expect(row('DB_HOST', 'L').dataset.wrap).toBe('on')
    expect(row('MAIL', 'L').dataset.wrap).toBe('off')
    fireEvent.click(screen.getByRole('button', { name: EN['json.wrap'] }))
    expect(row('MAIL', 'L').dataset.wrap).toBe('on')
  })

  it('marks lines waiting to be saved and edits only those', () => {
    const edit = vi.fn()
    render(<JsonDiff left={LEFT} right={{ ...RIGHT, SMS: 'demo-sms' }} heads={heads} title="Compare" pending={{ R: new Set(['SMS']) }} onEdit={edit} />)
    const sms = row('SMS', 'R')
    expect(sms.className).toContain('vc-pend')
    expect(sms.textContent).toContain(EN['json.unsaved'])
    expect(within(row('DB_HOST', 'R')).queryByRole('button', { name: EN['json.edit'] })).toBeNull()
    fireEvent.click(within(sms).getByRole('button', { name: EN['json.edit'] }))
    const input = screen.getByRole('textbox', { name: EN['json.value_of'].replace('{path}', 'SMS') })
    fireEvent.change(input, { target: { value: 'demo-sms-2' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(edit).toHaveBeenCalledWith('R', ['SMS'], 'demo-sms-2')
  })

  it('offers copying a changed value to the other side from the right-click menu', () => {
    const across = vi.fn()
    render(<JsonDiff left={LEFT} right={RIGHT} heads={heads} title="Compare" onCopyAcross={across} />)
    fireEvent.contextMenu(row('DB_HOST', 'L'))
    fireEvent.click(within(screen.getByTestId('json-row-menu')).getByRole('menuitem', { name: EN['json.copy_to_right'] }))
    expect(across).toHaveBeenCalledWith('R', [{ at: ['DB_HOST'], value: 'pg-left.example.invalid' }])
  })
})
