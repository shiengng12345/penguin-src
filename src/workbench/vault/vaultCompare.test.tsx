import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))

import { deletePersistedValue } from '@/lib/app-persistence'
import { MERGED_KEY } from '../components/json/JsonDiff'
import { en as EN } from '../lib/i18n/en'
import { setLanguage } from '../lib/i18n'
import { resetOpsCache } from './opsCache'
import { OPS_LOCAL_KEY } from './opsLocal'
import { RECENT_KEY, VaultCompare, type VaultLoc } from './VaultCompare'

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
