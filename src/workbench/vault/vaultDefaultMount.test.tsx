// The Vault page's default mount (per site × environment): which mount a place opens on, the 「默认」 mark in the
// picker and its footer button. Neutral mount names only.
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

import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { dismissNotice, noticesNow } from '../components/page/noticeStore'
import { OPS_LOCAL_KEY, readLocal } from './opsLocal'
import { resetOpsCache } from './opsCache'
import { startMount, VaultPane } from './VaultPane'

const CP_UAT = { site: 'CP', env: 'UAT' }
const MOUNTS = ['kv-a', 'kv-b', 'kv-c']
const listedMounts = (cmd: string): string[] => tauri.calls.filter((call) => call.cmd === cmd).map((call) => (call.args.args as { mount: string }).mount)
const answer = (mounts: readonly string[]) => (cmd: string, args: Record<string, unknown>): unknown => {
  if (cmd === 'vault_mounts') return mounts.map((path) => ({ path, version: '2' }))
  if (cmd === 'vault_list') return (args.args as { path: string }).path === '' ? ['app/'] : ['uat']
  if (cmd === 'vault_default_mount_set') return [{ key: 'CP', environments: [{ env: 'UAT', vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null, vaultMount: args.mount }] }]
  if (cmd === 'ai_permissions_list') return []
  return undefined
}
const lastPicked = (mount: string): void => setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ vaultMount: { 'CP/UAT': mount } }))
const pane = (defaultMount: string | null) => <VaultPane place={CP_UAT} vaultUrl={null} defaultMount={defaultMount} onCompare={() => undefined} />
/** The mount the page reads, once Vault listed the mounts. */
const opened = async (): Promise<string> => { await waitFor(() => expect(screen.getByTestId('vault-mount').textContent).not.toBe('')); return screen.getByTestId('vault-mount').querySelector('button')!.textContent! }
const openPicker = (): HTMLElement => { fireEvent.click(within(screen.getByTestId('vault-mount')).getByRole('button')); return screen.getByRole('listbox') }

beforeEach(() => {
  resetOpsCache()
  tauri.calls = []
  tauri.answer = answer(MOUNTS)
  deletePersistedValue(OPS_LOCAL_KEY)
  dismissNotice()
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})

describe('the mount a place opens on', () => {
  it('is the link\'s, then the owner\'s default, then the one picked here last, then the one shown last, each only while Vault lists it', () => {
    const order = (link?: string, chosen?: string | null, last?: string, shown?: string) => [link, chosen, last, shown]
    expect(startMount(MOUNTS, order('kv-c', 'kv-b', 'kv-a'))).toBe('kv-c')
    expect(startMount(MOUNTS, order(undefined, 'kv-b', 'kv-a', 'kv-c'))).toBe('kv-b')
    expect(startMount(MOUNTS, order('gone', 'kv-b', 'kv-a'))).toBe('kv-b')
    expect(startMount(MOUNTS, order(undefined, 'gone', 'kv-a', 'kv-c'))).toBe('kv-a')
    expect(startMount(MOUNTS, order(undefined, null, 'gone', 'kv-c'))).toBe('kv-c')
    // Nothing chosen that Vault lists: the first it lists (Vault's own order; nothing preset).
    expect(startMount(MOUNTS, order(undefined, 'gone', 'gone too'))).toBe('kv-a')
    expect(startMount(MOUNTS, order())).toBe('kv-a')
    // Before Vault answers, or when it lists none: the first choice there is (read at once, checked when the list comes).
    expect(startMount(null, order(undefined, 'kv-b', 'kv-a'))).toBe('kv-b')
    expect(startMount([], order(undefined, null, 'typed-kv'))).toBe('typed-kv')
    expect(startMount(null, order())).toBe('')
  })

  it('opens on the owner\'s default although another mount was picked here last', async () => {
    lastPicked('kv-a')
    render(pane('kv-c'))
    expect(await opened()).toBe('kv-c')
    await waitFor(() => expect(listedMounts('vault_list').length).toBeGreaterThan(0))
    expect(new Set(listedMounts('vault_list'))).toEqual(new Set(['kv-c']))
  })

  it('passes over a default Vault no longer lists: the one picked here last, else the first', async () => {
    lastPicked('kv-b')
    const { unmount } = render(pane('kv-gone'))
    expect(await opened()).toBe('kv-b')
    await waitFor(() => expect(listedMounts('vault_list').at(-1)).toBe('kv-b'))
    unmount()
    deletePersistedValue(OPS_LOCAL_KEY)
    resetOpsCache()
    render(pane('kv-gone'))
    expect(await opened()).toBe('kv-a')
  })

  it('with no default, opens on the one picked here last, as before', async () => {
    lastPicked('kv-b')
    render(pane(null))
    expect(await opened()).toBe('kv-b')
  })
})

describe('the picker', () => {
  it('marks the default\'s row 「默认」, and a pick changes the page and the last picked, never the default', async () => {
    render(pane('kv-b'))
    expect(await opened()).toBe('kv-b')
    const list = openPicker()
    const rows = within(list).getAllByRole('option')
    expect(rows.map((row) => row.textContent)).toEqual(['kv-a', 'kv-bDefault', 'kv-c'])
    fireEvent.click(rows[2]!)
    await waitFor(() => expect(listedMounts('vault_list').at(-1)).toBe('kv-c'))
    expect(readLocal().vaultMount).toEqual({ 'CP/UAT': 'kv-c' })
    expect(tauri.calls.filter((call) => call.cmd === 'vault_default_mount_set')).toEqual([])
  })

  it('sets the mount open as the default with the footer, and the page stays where it is', async () => {
    const { rerender } = render(pane(null))
    expect(await opened()).toBe('kv-a')
    within(openPicker().parentElement!).getByRole('button', { name: 'Make kv-a the default' }).click()
    await waitFor(() => expect(tauri.calls.filter((call) => call.cmd === 'vault_default_mount_set').map((call) => call.args)).toEqual([{ site: 'CP', env: 'UAT', mount: 'kv-a' }]))
    expect(screen.queryByRole('listbox')).toBeNull()
    await waitFor(() => expect(noticesNow().map((notice) => notice.text)).toContain('kv-a is the default now: it opens first here'))
    // Another default set elsewhere (the AI, Settings): only the mark moves, the page stays.
    const reads = listedMounts('vault_list').length
    rerender(pane('kv-c'))
    await act(async () => { await Promise.resolve() })
    expect(await opened()).toBe('kv-a')
    expect(listedMounts('vault_list').slice(reads).every((mount) => mount === 'kv-a')).toBe(true)
    const rows = within(openPicker()).getAllByRole('option')
    expect(rows.map((row) => row.textContent)).toEqual(['kv-a', 'kv-b', 'kv-cDefault'])
  })

  it('offers to remove the default where it is the mount open, and where Vault no longer lists it', async () => {
    const { unmount } = render(pane('kv-a'))
    expect(await opened()).toBe('kv-a')
    const footer = openPicker().parentElement!
    expect(within(footer).queryByRole('button', { name: /Make .* the default/ })).toBeNull()
    within(footer).getByRole('button', { name: 'Remove default (kv-a)' }).click()
    await waitFor(() => expect(tauri.calls.filter((call) => call.cmd === 'vault_default_mount_set').map((call) => call.args)).toEqual([{ site: 'CP', env: 'UAT', mount: null }]))
    unmount()
    resetOpsCache()
    render(pane('kv-gone'))
    expect(await opened()).toBe('kv-a')
    const both = within(openPicker().parentElement!).getAllByRole('button').map((button) => button.textContent)
    expect(both).toEqual(['Make kv-a the default', 'Remove default (kv-gone)'])
  })

  it('Tab goes from the list to the footer\'s button', async () => {
    render(pane(null))
    expect(await opened()).toBe('kv-a')
    const list = openPicker()
    fireEvent.keyDown(list, { key: 'Tab' })
    expect(document.activeElement).toBe(within(list.parentElement!).getByRole('button', { name: 'Make kv-a the default' }))
  })

  it('has no picker, so no default to set, where Vault lists one mount', async () => {
    tauri.answer = answer(['kv-a'])
    render(pane(null))
    await waitFor(() => expect(listedMounts('vault_list').length).toBeGreaterThan(0))
    expect(screen.queryByTestId('vault-mount')).toBeNull()
  })
})
