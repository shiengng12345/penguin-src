import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? (cmd === 'ops_capabilities' ? CAN.direct : storageAtStart(cmd)) }),
}))

// What Rust answers for a place reached directly (every operation direct), unless a test says otherwise.
import { PLACES as CAN } from '@/test/capability-fixtures'
import { deletePersistedValue } from '@/lib/app-persistence'
import { MERGED_KEY } from '../components/json/JsonDiff'
import { en as EN } from '../lib/i18n/en'
import { setLanguage } from '../lib/i18n'
import { resetOpsCache } from './opsCache'
import { OPS_LOCAL_KEY } from './opsLocal'
import { copyInto, RECENT_KEY, VaultCompare, type VaultLoc } from './VaultCompare'

const PLACES = [{ site: 'CP', env: 'QAT' }, { site: 'AP', env: 'UAT' }]
const LEFT: VaultLoc = { site: 'CP', env: 'QAT', mount: 'FPMS-NT-V2', path: 'admin/local' }
const RIGHT: VaultLoc = { site: 'AP', env: 'UAT', mount: 'PMS-V1', path: 'admin-api/uat' }
const secret = (path: string, data: Record<string, unknown>, version: number) => ({ path, data, version, createdTime: '2026-11-28T10:02:00Z', deleted: false, destroyed: false })
const callsOf = (cmd: string) => tauri.calls.filter((call) => call.cmd === cmd).map((call) => call.args.args as Record<string, unknown>)
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

const L_DATA = { DB_HOST: 'pg-left.example.invalid', SMS: 'demo-sms', NESTED: { a: { keep: 1, only: 'left' } } }
const R_DATA = { DB_HOST: 'pg-right.example.invalid', NESTED: { a: { keep: 1 } }, LEGACY: 'old' }
const answerTwo = (cmd: string, args: Record<string, unknown>): unknown => {
  const a = args.args as Record<string, unknown>
  if (cmd === 'vault_read') return a.site === 'CP' ? secret(String(a.path), L_DATA, 12) : secret(String(a.path), R_DATA, 7)
  if (cmd === 'vault_write') return { version: 8 }
  return undefined
}

beforeEach(() => {
  setLanguage('en', { remember: false })
  resetOpsCache()
  tauri.calls = []
  tauri.answer = answerTwo
  deletePersistedValue(OPS_LOCAL_KEY)
  deletePersistedValue(MERGED_KEY)
  deletePersistedValue(RECENT_KEY)
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true })
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => undefined) } })
})

describe('VaultCompare', () => {
  it('reads each side at its own site·env, mount and path, and shows both locations with version and MYT time', async () => {
    render(<VaultCompare places={PLACES} left={LEFT} right={RIGHT} onLocs={() => undefined} />)
    await waitFor(() => expect(screen.getByTestId('json-diff')).toBeInTheDocument())
    expect(callsOf('vault_read')).toEqual([
      { site: 'CP', env: 'QAT', mount: 'FPMS-NT-V2', path: 'admin/local' },
      { site: 'AP', env: 'UAT', mount: 'PMS-V1', path: 'admin-api/uat' },
    ])
    const left = screen.getByTestId('loc-L')
    expect(left.textContent).toContain('CP·QAT')
    expect(left.textContent).toContain('FPMS-NT-V2')
    expect(left.textContent).toContain('local')
    expect(left.textContent).toContain('admin')
    expect(left.textContent).toContain('v12')
    expect(left.textContent).toContain('2026-11-28 18:02')
    expect(left.textContent).toContain('MYT')
    expect(screen.getByTestId('loc-R').textContent).toContain('admin-api')
  })

  it('copies a block only the left has to the right, then saves a NEW right version through the review without removing a key', async () => {
    render(<VaultCompare places={PLACES} left={LEFT} right={RIGHT} onLocs={() => undefined} />)
    await waitFor(() => screen.getByTestId('json-diff'))
    const chips = screen.getAllByRole('button', { name: new RegExp(EN['json.copy_right']) })
    for (const chip of chips) fireEvent.click(chip)
    // A nested copy is marked unsaved on its line too.
    expect(screen.getAllByTestId('diff-R').find((cell) => cell.dataset.path === 'NESTED.a.only')!.className).toContain('vc-pend')
    const bar = screen.getByTestId('vault-compare-pending')
    expect(bar.textContent).toContain('2')
    fireEvent.click(within(bar).getByRole('button', { name: EN['ops.compare.review_save'] }))
    await waitFor(() => screen.getByTestId('vault-review'))
    fireEvent.click(screen.getByTestId('vault-save'))
    await waitFor(() => expect(callsOf('vault_write')).toHaveLength(1))
    expect(callsOf('vault_write')[0]).toEqual({
      site: 'AP', env: 'UAT', mount: 'PMS-V1', path: 'admin-api/uat', cas: 7,
      data: { DB_HOST: 'pg-right.example.invalid', NESTED: { a: { keep: 1, only: 'left' } }, LEGACY: 'old', SMS: 'demo-sms' },
    })
  })

  it('a copy to a side where the secret is new and Rust sends a new secret through the platform asks its 原因 and sends it', async () => {
    tauri.answer = (cmd, args) => {
      const a = (args.args ?? {}) as Record<string, unknown>
      if (cmd === 'ops_capabilities') return args.site === 'AP' ? CAN.platformOnly : CAN.direct
      if (cmd === 'vault_read' && a.site === 'AP') return null
      return answerTwo(cmd, args)
    }
    render(<VaultCompare places={PLACES} left={LEFT} right={RIGHT} onLocs={() => undefined} />)
    await waitFor(() => screen.getByTestId('json-diff'))
    for (const chip of screen.getAllByRole('button', { name: new RegExp(EN['json.copy_right']) })) fireEvent.click(chip)
    fireEvent.click(within(screen.getByTestId('vault-compare-pending')).getByRole('button', { name: EN['ops.compare.review_save'] }))
    fireEvent.change(await screen.findByTestId('vault-review-reason-input'), { target: { value: '把 CP 的配置带到 AP' } })
    fireEvent.click(screen.getByTestId('vault-save'))
    await waitFor(() => expect(callsOf('vault_write')).toHaveLength(1))
    expect(callsOf('vault_write')[0]).toEqual({ site: 'AP', env: 'UAT', mount: 'PMS-V1', path: 'admin-api/uat', cas: 0, data: L_DATA, reason: '把 CP 的配置带到 AP' })
  })

  it('copies what only the right has to the left, and that writes the left', async () => {
    render(<VaultCompare places={PLACES} left={LEFT} right={RIGHT} onLocs={() => undefined} />)
    await waitFor(() => screen.getByTestId('json-diff'))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(EN['json.copy_left']) }))
    fireEvent.click(within(screen.getByTestId('vault-compare-pending')).getByRole('button', { name: EN['ops.compare.review_save'] }))
    await waitFor(() => screen.getByTestId('vault-review'))
    fireEvent.click(screen.getByTestId('vault-save'))
    await waitFor(() => expect(callsOf('vault_write')).toHaveLength(1))
    expect(callsOf('vault_write')[0]).toMatchObject({ site: 'CP', env: 'QAT', mount: 'FPMS-NT-V2', path: 'admin/local', cas: 12, data: { ...L_DATA, LEGACY: 'old' } })
  })

  it('keeps a key copied to the left on the row it was drawn on: both sides number in order, nothing jumps to the end (final check F3)', async () => {
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'vault_read') return a.site === 'CP' ? secret('x', { A: '1', B: '2' }, 1) : secret('x', { A: '1', NEW: 'n', B: '2' }, 1)
      return undefined
    }
    render(<VaultCompare places={PLACES} left={LEFT} right={RIGHT} onLocs={() => undefined} />)
    await waitFor(() => screen.getByTestId('json-diff'))
    const paths = (side: 'L' | 'R') => screen.getAllByTestId(`diff-${side}`).map((row) => row.dataset.path)
    const numbers = (side: 'L' | 'R') => screen.getAllByTestId(`diff-${side}`).map((row) => Number(row.querySelector('.vc-num')!.textContent))
    const right = paths('R')
    fireEvent.click(screen.getByRole('button', { name: new RegExp(EN['json.copy_left']) }))
    expect(paths('R')).toEqual(right)
    expect(paths('L')).toEqual(right)
    expect(numbers('L')).toEqual([1, 2, 3, 4, 5])
    expect(numbers('R')).toEqual([1, 2, 3, 4, 5])
  })

  it('puts a list item only the right has into the middle of the left\'s list, the items after it kept (not written over)', async () => {
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'vault_read') return a.site === 'CP' ? secret('x', { HOSTS: ['a.example.net', 'c.example.net'] }, 3) : secret('x', { HOSTS: ['a.example.net', 'b.example.net', 'c.example.net'] }, 1)
      if (cmd === 'vault_write') return { version: 4 }
      return undefined
    }
    render(<VaultCompare places={PLACES} left={LEFT} right={RIGHT} onLocs={() => undefined} />)
    await waitFor(() => screen.getByTestId('json-diff'))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(EN['json.copy_left']) }))
    fireEvent.click(within(screen.getByTestId('vault-compare-pending')).getByRole('button', { name: EN['ops.compare.review_save'] }))
    await waitFor(() => screen.getByTestId('vault-review'))
    // The review agrees: one added, nothing changed.
    expect(screen.getByTestId('vault-diff-counts').textContent).toMatch(/0 changed.*1 added.*0 removed/)
    fireEvent.click(screen.getByTestId('vault-save'))
    await waitFor(() => expect(callsOf('vault_write')).toHaveLength(1))
    expect(callsOf('vault_write')[0]).toMatchObject({ site: 'CP', cas: 3, data: { HOSTS: ['a.example.net', 'b.example.net', 'c.example.net'] } })
  })

  it('copies a list item of another kind over the one at its place, not in beside it (recheck S1)', async () => {
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'vault_read') return a.site === 'CP' ? secret('x', { H: ['a', { x: 1 }, 'c'] }, 3) : secret('x', { H: ['a', 's', 'c'] }, 1)
      if (cmd === 'vault_write') return { version: 2 }
      return undefined
    }
    render(<VaultCompare places={PLACES} left={LEFT} right={RIGHT} onLocs={() => undefined} />)
    await waitFor(() => screen.getByTestId('json-diff'))
    fireEvent.click(screen.getAllByRole('button', { name: new RegExp(EN['json.copy_right']) })[0]!)
    fireEvent.click(within(screen.getByTestId('vault-compare-pending')).getByRole('button', { name: EN['ops.compare.review_save'] }))
    await waitFor(() => screen.getByTestId('vault-review'))
    expect(screen.getByTestId('vault-diff-counts').textContent).toMatch(/1 changed.*0 added.*0 removed/)
    fireEvent.click(screen.getByTestId('vault-save'))
    await waitFor(() => expect(callsOf('vault_write')).toHaveLength(1))
    expect(callsOf('vault_write')[0]).toMatchObject({ site: 'AP', cas: 1, data: { H: ['a', { x: 1 }, 'c'] } })
  })

  it('copies a changed value of an entry that stands at another place there into that entry, not past the end (recheck K2)', async () => {
    const o = (host: string, port: number) => ({ host: `${host}.example.net`, port })
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'vault_read') return a.site === 'CP' ? secret('x', { H: [o('n', 1), o('a', 1), o('b', 2)] }, 3) : secret('x', { H: [o('a', 1), o('b', 1)] }, 1)
      if (cmd === 'vault_write') return { version: 2 }
      return undefined
    }
    render(<VaultCompare places={PLACES} left={LEFT} right={RIGHT} onLocs={() => undefined} />)
    await waitFor(() => screen.getByTestId('json-diff'))
    // b's port, line H[2].port on the left, stands across from H[1].port on the right.
    fireEvent.contextMenu(screen.getAllByTestId('diff-L').find((cell) => cell.dataset.path === 'H[2].port')!)
    fireEvent.click(within(screen.getByTestId('json-row-menu')).getByRole('menuitem', { name: EN['json.copy_to_right'] }))
    fireEvent.click(within(screen.getByTestId('vault-compare-pending')).getByRole('button', { name: EN['ops.compare.review_save'] }))
    await waitFor(() => screen.getByTestId('vault-review'))
    expect(screen.getByTestId('vault-diff-counts').textContent).toMatch(/1 changed.*0 added.*0 removed/)
    fireEvent.click(screen.getByTestId('vault-save'))
    await waitFor(() => expect(callsOf('vault_write')).toHaveLength(1))
    expect(callsOf('vault_write')[0]).toMatchObject({ site: 'AP', cas: 1, data: { H: [o('a', 1), o('b', 2)] } })
  })

  it('refuses a copy that would drop keys on the other side (a block replaced by another shape)', async () => {
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'vault_read') return a.site === 'CP' ? secret('x', { A: [1] }, 1) : secret('x', { A: { k: 'v', m: 1 } }, 1)
      return undefined
    }
    render(<VaultCompare places={PLACES} left={LEFT} right={RIGHT} onLocs={() => undefined} />)
    await waitFor(() => screen.getByTestId('json-diff'))
    fireEvent.click(screen.getAllByRole('button', { name: new RegExp(EN['json.copy_right']) })[0]!)
    expect(screen.queryByTestId('vault-compare-pending')).toBeNull()
  })

  it('fills the height its page leaves (the page does not scroll under the compare\'s toolbar)', async () => {
    render(<VaultCompare places={PLACES} left={LEFT} right={RIGHT} onLocs={() => undefined} />)
    await waitFor(() => screen.getByTestId('json-diff'))
    expect(screen.getByTestId('vault-compare')).toHaveClass('flex-1', 'min-h-0')
    expect(screen.getByTestId('json-diff')).toHaveClass('flex-1', 'min-h-0')
    expect(screen.getByTestId('compare-card')).toHaveClass('flex-1')
  })

  it('swaps the sides', async () => {
    const locs = vi.fn()
    render(<VaultCompare places={PLACES} left={LEFT} right={RIGHT} onLocs={locs} />)
    await waitFor(() => screen.getByTestId('json-diff'))
    fireEvent.click(screen.getByRole('button', { name: EN['ops.compare.swap'] }))
    expect(locs).toHaveBeenCalledWith(RIGHT, LEFT)
  })

  it('picks the right side in a centred picker: site·env, mount, a lane (searchable, counted, shared prefix faint), the secret named like the left\'s', async () => {
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'vault_mounts') return [{ path: 'FPMS-NT-V2', version: '2' }, { path: 'old-kv', version: '1' }]
      if (cmd === 'vault_list') {
        if (a.path === '') return ['admin/', 'member/']
        if (a.path === 'admin/') return ['local', 'qat', 'qat-swim', 'qat-swim-bob']
        if (a.path === 'member/') return ['qat', 'qat-swim']
      }
      return answerTwo(cmd, args)
    }
    const locs = vi.fn()
    render(<VaultCompare places={PLACES} left={LEFT} right={{ site: '', env: '', mount: '', path: '' }} onLocs={locs} />)
    fireEvent.click(screen.getByRole('button', { name: EN['ops.compare.pick_side'].replace('{side}', EN['ops.compare.right']) }))
    const dialog = await screen.findByRole('dialog')
    // Starts where the left is.
    expect(within(dialog).getByRole('radio', { name: 'CP·QAT' }).getAttribute('aria-checked')).toBe('true')
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /FPMS-NT-V2/ })).toBeInTheDocument())
    expect(within(dialog).queryByRole('button', { name: /old-kv/ })).toBeNull()
    await waitFor(() => expect(within(dialog).getAllByTestId('pick-lane')).toHaveLength(4))
    const swim = within(dialog).getAllByTestId('pick-lane').find((row) => row.dataset.lane === 'qat-swim-bob')!
    expect(swim.querySelector('.opacity-55')!.textContent).toBe('qat-swim-')
    expect(within(dialog).getAllByTestId('pick-lane').find((row) => row.dataset.lane === 'qat')!.textContent).toContain('2')
    fireEvent.change(within(dialog).getByRole('textbox', { name: EN['ops.compare.find_lane'] }), { target: { value: 'swim' } })
    expect(within(dialog).getAllByTestId('pick-lane').map((row) => row.dataset.lane)).toEqual(['qat-swim', 'qat-swim-bob'])
    fireEvent.click(swim)
    expect(within(dialog).getByTestId('pick-secret-admin').textContent).toContain(EN['ops.compare.same_name'].replace('{side}', EN['ops.compare.left']))
    fireEvent.click(within(dialog).getByRole('button', { name: EN['ops.compare.use_this'] }))
    expect(locs).toHaveBeenCalledWith(LEFT, { site: 'CP', env: 'QAT', mount: 'FPMS-NT-V2', path: 'admin/qat-swim-bob' })
  })

  it('drops an answer about what was compared before', async () => {
    let release: (() => void) | null = null
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'vault_read' && a.path === 'admin/local') return new Promise((resolve) => { release = () => resolve(secret('admin/local', { OLD: 'x' }, 1)) })
      return answerTwo(cmd, args)
    }
    const { rerender } = render(<VaultCompare places={PLACES} left={LEFT} right={RIGHT} onLocs={() => undefined} />)
    // The sides are read once what can be done at their places is known: the first read is out by then.
    await waitFor(() => expect(release).not.toBeNull())
    rerender(<VaultCompare places={PLACES} left={{ ...LEFT, path: 'admin/qat' }} right={RIGHT} onLocs={() => undefined} />)
    await waitFor(() => screen.getByTestId('json-diff'))
    release!()
    await flush()
    expect(screen.getByTestId('json-diff').textContent).not.toContain('OLD')
  })

  it('remembers the last compares and offers them before both sides are picked; ⋯ copies a whole side', async () => {
    const { unmount } = render(<VaultCompare places={PLACES} left={LEFT} right={RIGHT} onLocs={() => undefined} />)
    await waitFor(() => screen.getByTestId('json-diff'))
    fireEvent.click(screen.getByRole('button', { name: EN['ops.compare.more'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: EN['ops.compare.copy_json_left'] }))
    await flush()
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(JSON.stringify(L_DATA, null, 2))
    unmount()
    const locs = vi.fn()
    render(<VaultCompare places={PLACES} left={LEFT} right={{ site: '', env: '', mount: '', path: '' }} onLocs={locs} />)
    fireEvent.click(screen.getAllByTestId('recent-compare')[0]!)
    expect(locs).toHaveBeenCalledWith(LEFT, RIGHT)
  })
})

describe('copyInto (copy all to one side)', () => {
  it('copies all of a 3,000-key side into a new secret at once, fast (final review perf-compare-copy-all-cubic)', () => {
    const items = Array.from({ length: 3000 }, (_, i) => ({ at: [`KEY_${i}`], value: { url: `https://k${i}.example.net`, n: i } }))
    const start = performance.now()
    const { next, refused } = copyInto({}, new Map(), items, new Set())
    expect(performance.now() - start).toBeLessThan(1500)
    expect(refused).toBe(0)
    expect(next.size).toBe(3000)
    // Over a side that has every key already: replaced, nothing refused.
    const full = Object.fromEntries(items.map((one) => [one.at[0]!, { url: 'old', n: -1 }]))
    const again = performance.now()
    expect(copyInto(full, new Map(), items, new Set()).refused).toBe(0)
    expect(performance.now() - again).toBeLessThan(1500)
  })
  it('still refuses only the item that would drop a key, and keeps the rest and what already waited', () => {
    const waiting = new Map([['["C"]', { at: ['C'], value: 3 }]])
    const { next, refused } = copyInto({ A: { k: 'v' } }, waiting, [{ at: ['A'], value: [1] }, { at: ['B'], value: 2 }], new Set())
    expect(refused).toBe(1)
    expect([...next.values()]).toEqual([{ at: ['C'], value: 3 }, { at: ['B'], value: 2 }])
  })
})
