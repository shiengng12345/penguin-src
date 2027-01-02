import { readFileSync } from 'node:fs'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
// Penguin's app storage and store read their values at start: none here.
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? (cmd === 'ops_capabilities' ? PLACES.direct : storageAtStart(cmd)) }),
}))

// What Rust answers for a place reached directly (every operation direct), unless a test says otherwise.
import { PLACES } from '@/test/capability-fixtures'
import { deletePersistedValue } from '@/lib/app-persistence'
import { en as EN } from '../lib/i18n/en'
import { JsonView } from './JsonView'
import { OUTCOME_MS } from './motion'
import type { OpsError, VaultVersion } from './opsApi'
import { resetOpsCache } from './opsCache'
import { OPS_LOCAL_KEY } from './opsLocal'
import { PaneShown } from './paneState'
import { VaultCompare } from './VaultCompare'
import { VaultPane } from './VaultPane'
import { VaultReview } from './VaultReview'

const PLACE = { site: 'CP', env: 'UAT' }
const MOUNT = 'kv'
/** Longer than a list's marks and an entrance's class stay on (motion.ts takes them off after a second). */
const MARKS_GONE_MS = 1100

const opsError = (code: string, en: string): OpsError => ({ code, message_zh: en, message_en: en, retryable: false })
const secret = (path: string, data: Record<string, unknown>, version: number) => ({ path, data, version, createdTime: '2026-11-23T00:00:00Z', deleted: false, destroyed: false })
const lanesOf = (n: number): string[] => Array.from({ length: n }, (_, i) => `lane-${String(i).padStart(2, '0')}`)
const version = (n: number, patch: Partial<VaultVersion> = {}): VaultVersion => ({ version: n, createdTime: '2026-11-23T00:00:00Z', deletionTime: null, destroyed: false, ...patch })
const versionsOf = (n: number) => ({ path: 'auth/lane-00', currentVersion: n, updatedTime: null, versions: Array.from({ length: n }, (_, i) => version(n - i)) })
const callsOf = (cmd: string) => tauri.calls.filter((call) => call.cmd === cmd)

/** What the mount holds, folder by folder ('' is its top); a folder in `failing` cannot be read. */
let folders: Record<string, string[]> = {}
const failing = new Set<string>()
const answerVault = (cmd: string, args: Record<string, unknown>): unknown => {
  const a = args.args as Record<string, unknown> | undefined
  if (cmd === 'vault_mounts') return [{ path: MOUNT, version: '2' }]
  if (cmd === 'vault_list') {
    const path = String(a?.path)
    if (failing.has(path)) throw opsError('FORBIDDEN', 'Not allowed here.')
    return folders[path] ?? []
  }
  if (cmd === 'vault_read') return secret(String(a?.path), { A: '1' }, 12)
  if (cmd === 'vault_versions') return versionsOf(3)
  if (cmd === 'ai_permissions_list') return []
  return undefined
}

const laneRows = (): HTMLElement[] => screen.queryAllByTestId('vault-lane-row')
const secretRows = (): HTMLElement[] => screen.queryAllByTestId('vault-secret-row')
const versionRows = (): HTMLElement[] => screen.queryAllByTestId('vault-version-row')
const steps = (rows: Element[]): string[] => rows.map((row) => (row as HTMLElement).style.getPropertyValue('--pg-i'))
const rising = (el: Element): boolean => el.classList.contains('pg-rise-item')
const marked = (el: Element): boolean => /pg-rise-item|pg-item-new|pg-dot-flash/.test(el.className)
/** The clock moves on by `ms`, and what it set off has run (the lists render from answers that came outside `act`). */
const pass = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
/** The clock moves past a list's marks: they are taken off. */
const marksGone = (): Promise<void> => pass(MARKS_GONE_MS)
/** A vault_list call's folder. */
const folderOf = (call: { args: Record<string, unknown> }): string => String((call.args.args as { path?: string }).path)
/** An animation ran to its end (React in jsdom may listen to the prefixed name). */
const animationEnded = (el: Element): void => { fireEvent(el, new Event('webkitAnimationEnd', { bubbles: true })); fireEvent.animationEnd(el) }
const refreshButton = (): HTMLElement => within(screen.getByTestId('vault-list')).getByRole('button', { name: EN['ops.common.refresh'] })
const pane = (shown = true) => <PaneShown.Provider value={shown}><VaultPane place={PLACE} vaultUrl={null} onCompare={() => undefined} /></PaneShown.Provider>

/** A browser that wants motion: the closing fades read it (jsdom has no matchMedia, so by default nothing fades). */
function wantMotion(): void {
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) })
}

/** Opens the first lane's first namespace, as clicks do. */
async function openFirstSecret(): Promise<void> {
  fireEvent.click((await screen.findAllByTestId('vault-lane-row'))[0]!)
  fireEvent.click(secretRows()[0]!)
  await screen.findByTestId('vault-edit')
}

async function openVersions(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: EN['ops.vault.versions'] }))
  await waitFor(() => expect(versionRows()).toHaveLength(3))
}

beforeEach(() => {
  resetOpsCache()
  tauri.calls = []
  tauri.answer = answerVault
  folders = { '': ['auth/', 'common/', 'payment/'], 'auth/': lanesOf(15), 'common/': lanesOf(15), 'payment/': lanesOf(15) }
  failing.clear()
  deletePersistedValue(OPS_LOCAL_KEY)
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => {
  vi.useRealTimers()
  // jsdom has none: the tests that set one take it away again.
  delete (window as { matchMedia?: unknown }).matchMedia
})

describe('the lanes and namespaces on the left', () => {
  it('rise in one after another on first sight (the delay capped at the 12th row); a lane entered brings its namespaces in, the way back its lanes', async () => {
    render(pane())
    await waitFor(() => expect(laneRows()).toHaveLength(15))
    expect(laneRows().every(rising)).toBe(true)
    expect(steps(laneRows())).toEqual(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '11', '11', '11'])
    // The group's label rises with the first row, not before the rows.
    const lanesLabel = within(screen.getByTestId('vault-lanes')).getByText(EN['ops.vault.lanes_n'].replace('{n}', '15')).parentElement!
    expect(rising(lanesLabel)).toBe(true)
    expect(steps([lanesLabel])).toEqual(['0'])
    // The hint came with the page; it does not arrive a second time.
    expect(screen.getByTestId('vault-pick').parentElement!.className).not.toContain('pg-swap-in')
    // It says how to start, in three steps, and its button goes to the search.
    expect(within(screen.getByTestId('vault-pick')).getByText(EN['ops.vault.pick_title'])).toBeTruthy()
    expect(within(screen.getByTestId('vault-pick')).getByTestId('empty-steps').querySelectorAll('li')).toHaveLength(3)
    fireEvent.click(screen.getByTestId('vault-pick-find'))
    expect(document.activeElement).toBe(within(screen.getByTestId('vault-list')).getByRole('searchbox'))
    await marksGone()
    expect(laneRows().some(marked)).toBe(false)
    expect(rising(lanesLabel)).toBe(false)

    fireEvent.click(laneRows()[0]!)
    expect(secretRows().every(rising)).toBe(true)
    expect(steps(secretRows())).toEqual(['0', '1', '2'])
    expect(rising(within(screen.getByTestId('vault-namespaces')).getByText(EN['ops.vault.namespaces_n'].replace('{n}', '3')).parentElement!)).toBe(true)
    // The lane picked arrives with its namespaces, and the hint steps on.
    expect(screen.getByTestId('vault-lane-back').className).toContain('pg-swap-in')
    expect(screen.getByTestId('vault-pick').parentElement!.className).toContain('pg-swap-in')
    await marksGone()

    fireEvent.click(screen.getByTestId('vault-lane-back'))
    expect(laneRows()).toHaveLength(15)
    expect(laneRows().every(rising)).toBe(true)
  })

  it('typing in the search moves no row, a read giving the same lanes marks nothing, and a lane new on a refresh pops in', async () => {
    folders = { '': ['auth/'], 'auth/': lanesOf(4) }
    render(pane())
    await waitFor(() => expect(laneRows()).toHaveLength(4))
    await marksGone()
    const search = screen.getByRole('searchbox')
    fireEvent.change(search, { target: { value: '02' } })
    expect(laneRows()).toHaveLength(1)
    expect(laneRows().some(marked)).toBe(false)
    fireEvent.change(search, { target: { value: '' } })
    // A row the search gave back is not new.
    expect(laneRows()).toHaveLength(4)
    expect(laneRows().some(marked)).toBe(false)

    fireEvent.click(refreshButton())
    await waitFor(() => expect(refreshButton().dataset.state).toBe('done'))
    expect(laneRows().some(marked)).toBe(false)

    folders['auth/'] = [...lanesOf(4), 'lane-99']
    fireEvent.click(refreshButton())
    await waitFor(() => expect(laneRows()).toHaveLength(5))
    const fresh = laneRows().at(-1)!
    expect(fresh.textContent).toMatch(/^lane-99/)
    expect(fresh.className).toContain('pg-item-new')
    expect(laneRows().slice(0, -1).some(marked)).toBe(false)
  })

  it('a refresh that cannot read a folder shakes its button, and the note saying which arrives', async () => {
    render(pane())
    await waitFor(() => expect(laneRows()).toHaveLength(15))
    failing.add('common/')
    fireEvent.click(refreshButton())
    expect(refreshButton().dataset.state).toBe('working')
    await waitFor(() => expect(refreshButton().dataset.state).toBe('failed'))
    expect(refreshButton().className).toContain('pg-fail')
    // The sentence and the note arrive side by side.
    const block = screen.getByTestId('vault-folders-failed')
    expect(block.firstElementChild!.className).toContain('pg-swap-in')
    expect(within(block).getByTestId('ops-problem').parentElement!.className).toContain('pg-swap-in')
  })

  it('a folder that could not be read stays said while it is read again: its note neither leaves nor arrives again', async () => {
    failing.add('common/')
    render(pane())
    const block = await screen.findByTestId('vault-folders-failed')
    // The note's frame: where its entrance, its light and its shake are.
    const note = within(block).getByTestId('ops-problem').parentElement!
    await marksGone()
    expect(note.className).not.toContain('pg-swap-in')
    let release: () => void = () => undefined
    tauri.answer = async (cmd, args) => {
      if (cmd === 'vault_list' && folderOf({ args }) === 'common/') await new Promise<void>((resolve) => { release = resolve })
      return answerVault(cmd, args)
    }
    fireEvent.click(refreshButton())
    await waitFor(() => expect(callsOf('vault_list').filter((call) => folderOf(call) === 'common/')).toHaveLength(2))
    // Being read again, it is still the note it was, and no loading line flashes in under the list.
    expect(within(screen.getByTestId('vault-folders-failed')).getByTestId('ops-problem').parentElement).toBe(note)
    expect(screen.queryByText(EN['ops.common.loading'])).toBeNull()
    await act(async () => { release() })
    await waitFor(() => expect(refreshButton().dataset.state).toBe('failed'))
    expect(within(screen.getByTestId('vault-folders-failed')).getByTestId('ops-problem').parentElement).toBe(note)
    expect(note.className).not.toContain('pg-swap-in')
    expect(block.firstElementChild!.className).not.toContain('pg-swap-in')

    // Its own 重试: a moving light on the note while it reads, a shake when that failed too.
    tauri.answer = async (cmd, args) => {
      if (cmd === 'vault_list' && folderOf({ args }) === 'common/') await new Promise<void>((resolve) => { release = resolve })
      return answerVault(cmd, args)
    }
    fireEvent.click(within(note).getByRole('button', { name: EN['ops.common.retry'] }))
    expect(note.className).toContain('pg-working')
    await act(async () => { release() })
    await waitFor(() => expect(note.className).toContain('pg-fail'))
    expect(within(screen.getByTestId('vault-folders-failed')).getByTestId('ops-problem').parentElement).toBe(note)
    // Readable again: the note goes, the lanes stay.
    failing.clear()
    fireEvent.click(within(note).getByRole('button', { name: EN['ops.common.retry'] }))
    await act(async () => { release() })
    await waitFor(() => expect(screen.queryByTestId('vault-folders-failed')).toBeNull())
    expect(laneRows()).toHaveLength(15)
  })

  it('lanes that come back after the mount could not be read rise in again, and the problem note arrives', async () => {
    render(pane())
    await waitFor(() => expect(laneRows()).toHaveLength(15))
    await marksGone()
    failing.add('')
    fireEvent.click(refreshButton())
    const note = await screen.findByTestId('ops-problem')
    expect(note.parentElement!.className).toContain('pg-swap-in')
    failing.delete('')
    fireEvent.click(within(note).getByRole('button', { name: EN['ops.common.retry'] }))
    await waitFor(() => expect(laneRows()).toHaveLength(15))
    expect(laneRows().every(rising)).toBe(true)
  })

  it('the first read shows the lanes once the mount is read whole: those a later folder finds rise with the rest, none pops in among them', async () => {
    let release: () => void = () => undefined
    folders = { '': ['auth/', 'common/'], 'auth/': ['lane-a', 'lane-c'], 'common/': ['lane-b'] }
    tauri.answer = async (cmd, args) => {
      if (cmd === 'vault_list' && folderOf({ args }) === 'common/') await new Promise<void>((resolve) => { release = resolve })
      return answerVault(cmd, args)
    }
    render(pane())
    await waitFor(() => expect(callsOf('vault_list')).toHaveLength(3))
    await pass(50)
    // auth/ has answered, common/ not yet: still the rows' shape, which waits a moment unseen.
    expect(screen.queryByTestId('vault-lanes')).toBeNull()
    expect(within(screen.getByTestId('vault-list')).getByTestId('ops-skeleton').className).toContain('pg-ops-wait')
    await act(async () => { release() })
    await waitFor(() => expect(laneRows()).toHaveLength(3))
    expect(laneRows().every(rising)).toBe(true)
    expect(steps(laneRows())).toEqual(['0', '1', '2'])
  })

  it('a mount left while it is read is read no further: its folders are not asked, nothing of it lands in the new mount\'s list, and its end is not counted there', async () => {
    const held: Array<() => void> = []
    let changed = false
    let releaseB: (() => void) | null = null
    tauri.answer = async (cmd, args) => {
      const a = (args.args ?? {}) as { mount?: string; path?: string }
      if (cmd === 'vault_mounts') throw opsError('FORBIDDEN', 'Not allowed to list mounts.')
      if (cmd === 'vault_list' && a.mount === 'kv-a') {
        if (a.path === '') return Array.from({ length: 10 }, (_, i) => `ns-${i}/`)
        // The first round is still out when the mount is left; any folder asked after it would answer at once.
        if (held.length < 8) await new Promise<void>((resolve) => { held.push(resolve) })
        return ['lane-old']
      }
      if (cmd === 'vault_list' && a.mount === 'kv-b') {
        if (a.path === '') return ['ns-7/', 'ns-9/']
        if (a.path === 'ns-9/' && changed) await new Promise<void>((resolve) => { releaseB = resolve })
        return a.path === 'ns-7/' && changed ? [] : ['lane-new']
      }
      return answerVault(cmd, args)
    }
    const shownLanes = (): string[] => laneRows().map((row) => row.textContent ?? '')
    render(pane())
    const open = async (name: string): Promise<void> => {
      // One is open: another is named from its row.
      if (screen.queryByTestId('vault-level')) fireEvent.click(screen.getByTestId('vault-level'))
      fireEvent.change(await screen.findByTestId('vault-mount-input'), { target: { value: name } })
      fireEvent.submit(screen.getByTestId('vault-mount-form'))
    }
    await open('kv-a')
    await waitFor(() => expect(held).toHaveLength(8))
    await open('kv-b')
    await waitFor(() => expect(shownLanes()).toEqual(['lane-new2']))
    await act(async () => { held.forEach((release) => release()) })
    await pass(50)
    // Its top and the 8 out when it was left: the two after them were never asked, and its ns-9/ did not replace kv-b's.
    expect(callsOf('vault_list').filter((call) => (call.args.args as { mount?: string }).mount === 'kv-a')).toHaveLength(9)
    expect(shownLanes()).toEqual(['lane-new2'])
    // A refresh here still counts as one read: ns-7/ lost the lane, but the count changes only once ns-9/ answered too.
    changed = true
    fireEvent.click(refreshButton())
    await waitFor(() => expect(releaseB).not.toBeNull())
    await pass(50)
    expect(shownLanes()).toEqual(['lane-new2'])
    await act(async () => { releaseB!() })
    await waitFor(() => expect(shownLanes()).toEqual(['lane-new1']))
  })

  it('a big mount shows its lanes after the first round of folders, so one can be picked while the rest are read: a lane they find pops in', async () => {
    let release: () => void = () => undefined
    // Ten folders, read 8 at a time: the last one holds the only other lane.
    folders = Object.fromEntries([['', Array.from({ length: 10 }, (_, i) => `ns-${i}/`)], ...Array.from({ length: 10 }, (_, i) => [`ns-${i}/`, [i === 9 ? 'lane-late' : 'lane-a']])])
    tauri.answer = async (cmd, args) => {
      if (cmd === 'vault_list' && folderOf({ args }) === 'ns-9/') await new Promise<void>((resolve) => { release = resolve })
      return answerVault(cmd, args)
    }
    render(pane())
    await waitFor(() => expect(laneRows()).toHaveLength(1))
    expect(callsOf('vault_list').some((call) => folderOf(call) === 'ns-9/')).toBe(true)
    expect(rising(laneRows()[0]!)).toBe(true)
    // While the last folder is read its count climbs as found, rolling none, and the lane can be entered.
    await waitFor(() => expect(laneRows()[0]!.textContent).toBe('lane-a9'))
    expect(laneRows()[0]!.querySelector('.pg-tick')).toBeNull()
    fireEvent.click(laneRows()[0]!)
    expect(secretRows()).toHaveLength(9)
    fireEvent.click(screen.getByTestId('vault-lane-back'))
    await marksGone()
    await act(async () => { release() })
    await waitFor(() => expect(laneRows()).toHaveLength(2))
    expect(laneRows()[1]!.textContent).toMatch(/^lane-late/)
    expect(laneRows()[1]!.className).toContain('pg-item-new')
    expect(marked(laneRows()[0]!)).toBe(false)
  })

  it('a lane\'s count changed by a refresh rolls once the read is whole, also when a folder new to it brought the change', async () => {
    folders = { '': ['auth/'], 'auth/': ['uat'] }
    render(pane())
    await waitFor(() => expect(laneRows()).toHaveLength(1))
    const count = (): HTMLElement => within(laneRows()[0]!).getByText(/^\d+$/)
    expect(count().textContent).toBe('1')
    let release: () => void = () => undefined
    folders = { '': ['auth/', 'common/'], 'auth/': ['uat'], 'common/': ['uat'] }
    tauri.answer = async (cmd, args) => {
      if (cmd === 'vault_list' && folderOf({ args }) === 'common/') await new Promise<void>((resolve) => { release = resolve })
      return answerVault(cmd, args)
    }
    fireEvent.click(refreshButton())
    await waitFor(() => expect(callsOf('vault_list').filter((call) => folderOf(call) === 'common/')).toHaveLength(1))
    // The new folder is being read: the list stays, with a loading line that waits a moment unseen.
    expect(screen.getByText(EN['ops.common.loading']).parentElement!.className).toContain('pg-ops-wait')
    expect(count().textContent).toBe('1')
    await act(async () => { release() })
    await waitFor(() => expect(count().textContent).toBe('2'))
    expect(count().className).toContain('pg-tick')
  })

  it('a refresh that adds to a lane in two folders it knows rolls the count once, when the read is whole, not folder by folder', async () => {
    folders = { '': ['a/', 'b/', 'c/'], 'a/': ['uat'], 'b/': [], 'c/': [] }
    render(pane())
    await waitFor(() => expect(laneRows()).toHaveLength(1))
    const count = (): HTMLElement => within(laneRows()[0]!).getByText(/^\d+$/)
    expect(count().textContent).toBe('1')
    let release: () => void = () => undefined
    folders = { ...folders, 'b/': ['uat'], 'c/': ['uat'] }
    tauri.answer = async (cmd, args) => {
      if (cmd === 'vault_list' && folderOf({ args }) === 'c/') await new Promise<void>((resolve) => { release = resolve })
      return answerVault(cmd, args)
    }
    fireEvent.click(refreshButton())
    await waitFor(() => expect(callsOf('vault_list').filter((call) => folderOf(call) === 'c/')).toHaveLength(2))
    await pass(50)
    // b/ has answered, c/ not yet: the count stands at what the last whole read said.
    expect(count().textContent).toBe('1')
    fireEvent.click(laneRows()[0]!)
    expect(secretRows()).toHaveLength(2)
    fireEvent.click(screen.getByTestId('vault-lane-back'))
    expect(count().textContent).toBe('1')
    await act(async () => { release() })
    await waitFor(() => expect(count().textContent).toBe('3'))
    expect(count().className).toContain('pg-tick')
  })

  it('the first read keeps the rows\' shape until a lane is found, then the lanes rise in', async () => {
    let release: () => void = () => undefined
    folders = { '': ['auth/'] }
    tauri.answer = async (cmd, args) => {
      if (cmd === 'vault_list' && (args.args as { path?: string }).path === 'auth/') {
        await new Promise<void>((resolve) => { release = resolve })
        return ['uat']
      }
      return answerVault(cmd, args)
    }
    render(pane())
    await waitFor(() => expect(callsOf('vault_list')).toHaveLength(2))
    // No empty list waiting for its folders.
    expect(within(screen.getByTestId('vault-list')).getByTestId('ops-skeleton')).toBeInTheDocument()
    expect(screen.queryByTestId('vault-lanes')).toBeNull()
    await act(async () => { release() })
    await waitFor(() => expect(laneRows()).toHaveLength(1))
    expect(rising(laneRows()[0]!)).toBe(true)
  })

  it('a search typed before the lanes arrive: clearing it brings in the rest without marking them new', async () => {
    let release: () => void = () => undefined
    folders = { '': ['auth/'], 'auth/': lanesOf(4) }
    tauri.answer = async (cmd, args) => {
      if (cmd === 'vault_list' && (args.args as { path?: string }).path === 'auth/') await new Promise<void>((resolve) => { release = resolve })
      return answerVault(cmd, args)
    }
    render(pane())
    await waitFor(() => expect(callsOf('vault_list')).toHaveLength(2))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '02' } })
    await act(async () => { release() })
    await waitFor(() => expect(laneRows()).toHaveLength(1))
    expect(rising(laneRows()[0]!)).toBe(true)
    await marksGone()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } })
    expect(laneRows()).toHaveLength(4)
    expect(laneRows().some(marked)).toBe(false)
  })

  it('marks nothing on a page kept out of sight', async () => {
    render(pane(false))
    await waitFor(() => expect(laneRows()).toHaveLength(15))
    expect(laneRows().some(marked)).toBe(false)
  })
})

describe('the secret on the right', () => {
  it('a secret picked swaps in with its AI note riding along, and its versions rise in', async () => {
    render(pane())
    await openFirstSecret()
    expect(screen.getByTestId('vault-secret').className).toContain('pg-swap-in')
    // A second swap-in inside the first would rise twice.
    expect((await screen.findByTestId('vault-ai-note')).className).not.toContain('pg-swap-in')
    await openVersions()
    expect(screen.getByTestId('vault-versions').className).toContain('pg-swap-in')
    expect(versionRows().every(rising)).toBe(true)
    expect(steps(versionRows())).toEqual(['0', '1', '2'])
  })

  it('a delete works on its row: a moving light until the versions are read again, then its number settles; one Vault refuses shakes it', async () => {
    let release: () => void = () => undefined
    let deleted = false
    tauri.answer = (cmd, args) => {
      if (cmd === 'vault_versions') return { ...versionsOf(3), versions: versionsOf(3).versions.map((one) => (deleted && one.version === 2 ? { ...one, deletionTime: '2026-11-24T00:00:00Z' } : one)) }
      if (cmd === 'vault_delete') return new Promise<void>((resolve) => { release = () => { deleted = true; resolve() } })
      if (cmd === 'vault_destroy') throw opsError('FORBIDDEN', 'Not allowed here.')
      return answerVault(cmd, args)
    }
    render(pane())
    await openFirstSecret()
    await openVersions()
    await marksGone()
    const second = (): HTMLElement => versionRows()[1]!
    const number = (): HTMLElement => within(second()).getByTestId('vault-version-mark')
    fireEvent.click(within(second()).getByRole('button', { name: EN['ops.vault.delete'] }))
    fireEvent.click(screen.getByTestId('vault-version-confirm'))
    // Pressed: the button and the row it works on carry the moving light; no other row does.
    expect(screen.getByTestId('vault-version-confirm').className).toContain('pg-working')
    expect(second().className).toContain('pg-working')
    expect(versionRows()[0]!.className).not.toContain('pg-working')
    await act(async () => { release() })
    // The end is on the row's number: a ring and a settle across the whole row would lurch.
    await waitFor(() => expect(number().className).toContain('pg-done'))
    expect(second().className).not.toMatch(/pg-working|pg-done/)
    expect(second().textContent).toContain(EN['ops.vault.deleted_short'])
    // The versions read again rise no row: only the one worked on moved.
    expect(versionRows().some(marked)).toBe(false)
    await pass(OUTCOME_MS + 100)
    expect(number().className).not.toContain('pg-done')

    fireEvent.click(within(second()).getByRole('button', { name: EN['ops.vault.destroy'] }))
    fireEvent.click(screen.getByTestId('vault-version-confirm'))
    await waitFor(() => expect(number().className).toContain('pg-fail'))
    expect(second().className).not.toContain('pg-fail')
  })

  it('a 重试 keeps its note: a moving light while it reads again, a shake when that failed too', async () => {
    let answer: (ok: boolean) => void = () => undefined
    let asked = 0
    tauri.answer = (cmd, args) => {
      if (cmd !== 'vault_versions') return answerVault(cmd, args)
      asked += 1
      if (asked === 1) throw opsError('FORBIDDEN', 'Not allowed here.')
      return new Promise((resolve, reject) => { answer = (ok) => (ok ? resolve(versionsOf(3)) : reject(opsError('FORBIDDEN', 'Not allowed here.'))) })
    }
    render(pane())
    await openFirstSecret()
    fireEvent.click(screen.getByRole('button', { name: EN['ops.vault.versions'] }))
    const note = await screen.findByTestId('ops-problem')
    const frame = note.parentElement!
    expect(frame.className).toContain('pg-swap-in')
    // No "loading" under a read that failed.
    expect(within(screen.getByTestId('vault-versions')).queryByText(EN['ops.common.loading'])).toBeNull()
    fireEvent.click(within(note).getByRole('button', { name: EN['ops.common.retry'] }))
    expect(frame.className).toContain('pg-working')
    expect(screen.getByTestId('ops-problem')).toBe(note)
    await act(async () => { answer(false) })
    await waitFor(() => expect(frame.className).toContain('pg-fail'))
    expect(screen.getByTestId('ops-problem')).toBe(note)
    fireEvent.click(within(note).getByRole('button', { name: EN['ops.common.retry'] }))
    await act(async () => { answer(true) })
    await waitFor(() => expect(versionRows()).toHaveLength(3))
    expect(screen.queryByTestId('ops-problem')).toBeNull()
  })

  it('the question before a delete fades out when it is cancelled', async () => {
    render(pane())
    await openFirstSecret()
    await openVersions()
    wantMotion()
    fireEvent.click(within(versionRows()[0]!).getByRole('button', { name: EN['ops.vault.delete'] }))
    // Asking, it is not leaving.
    expect(screen.getByTestId('vault-version-confirm').closest('[data-leaving]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: EN['ops.common.cancel'] }))
    const frame = screen.getByTestId('vault-version-confirm').closest<HTMLElement>('[data-leaving]')!
    expect(frame.className).toContain('pg-leave')
    expect(frame.hasAttribute('inert')).toBe(true)
    await waitFor(() => expect(screen.queryByTestId('vault-version-confirm')).toBeNull())
  })

  it('the AI note is there in a secret\'s first frame: what it may do was read before the pick', async () => {
    let asked = 0
    tauri.answer = (cmd, args) => {
      if (cmd !== 'ai_permissions_list') return answerVault(cmd, args)
      asked += 1
      // The note's own read never answers here.
      return asked === 1 ? [] : new Promise(() => undefined)
    }
    render(pane())
    await waitFor(() => expect(asked).toBe(1))
    await openFirstSecret()
    expect(screen.getByTestId('vault-ai-note')).toBeInTheDocument()
  })

  it('a read of what the AI may do that fails keeps the note already shown', async () => {
    let asked = 0
    tauri.answer = (cmd, args) => {
      if (cmd !== 'ai_permissions_list') return answerVault(cmd, args)
      asked += 1
      if (asked === 1) return []
      throw opsError('INTERNAL', 'No answer.')
    }
    render(pane())
    await waitFor(() => expect(asked).toBe(1))
    await openFirstSecret()
    const note = screen.getByTestId('vault-ai-note')
    await waitFor(() => expect(asked).toBe(2))
    await pass(50)
    expect(screen.getByTestId('vault-ai-note')).toBe(note)
  })

  it('a wait shows its shape only when it lasts, and what arrives plays its entrance once: shown again later it stands still', async () => {
    let release: () => void = () => undefined
    tauri.answer = async (cmd, args) => {
      if (cmd === 'vault_read') await new Promise<void>((resolve) => { release = resolve })
      return answerVault(cmd, args)
    }
    render(pane())
    await waitFor(() => expect(laneRows()).toHaveLength(15))
    fireEvent.click(laneRows()[0]!)
    const back = screen.getByTestId('vault-lane-back')
    expect(back.className).toContain('pg-swap-in')
    fireEvent.click(secretRows()[0]!)
    expect(screen.getByTestId('ops-skeleton').className).toContain('pg-ops-wait')
    await act(async () => { release() })
    const section = await screen.findByTestId('vault-secret')
    expect(section.className).toContain('pg-swap-in')
    fireEvent.click(screen.getByTestId('vault-edit'))
    const sheet = screen.getByTestId('vault-sheet')
    const dialog = within(sheet).getByRole('dialog')
    expect(dialog.className).toContain('pg-sheet-in')
    expect(sheet.firstElementChild!.className).toContain('pg-scrim-in')
    await marksGone()
    // Coming back to the module starts every animation still named over: none is.
    for (const el of [back, section, dialog, sheet.firstElementChild!]) expect(el.className).not.toMatch(/pg-swap-in|pg-sheet-in|pg-scrim-in/)
  })
})

describe('writing and reviewing a change', () => {
  it('Edit opens a centred sheet that rises in; Escape in the editor fades it out (at once for less motion) and gives focus back; an Escape the editor used stays the editor\'s', async () => {
    render(pane())
    await openFirstSecret()
    const edit = screen.getByTestId('vault-edit')
    edit.focus()
    fireEvent.click(edit)
    const sheet = screen.getByTestId('vault-sheet')
    const dialog = within(sheet).getByRole('dialog')
    expect(dialog.className).toContain('pg-sheet-in')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    // It opens ready to type in.
    const content = sheet.querySelector<HTMLElement>('.cm-content')!
    expect(document.activeElement).toBe(content)
    // An Escape the editor used (it made a selection a caret) is the editor's: the sheet stays.
    const editor = EditorView.findFromDOM(sheet.querySelector<HTMLElement>('.cm-editor')!)!
    act(() => { editor.dispatch({ selection: { anchor: 0, head: 1 } }) })
    fireEvent.keyDown(content, { key: 'Escape' })
    expect(editor.state.selection.main.empty).toBe(true)
    expect(screen.getByTestId('vault-sheet')).toBe(sheet)
    // One it left alone is the sheet's. Nothing changed: it closes, at once when no motion is wanted, and the page
    // behind did not move.
    fireEvent.keyDown(content, { key: 'Escape' })
    expect(screen.queryByTestId('vault-sheet')).toBeNull()
    expect(document.activeElement).toBe(edit)
    expect(screen.getByTestId('vault-secret')).toBeInTheDocument()

    wantMotion()
    fireEvent.click(edit)
    fireEvent.keyDown(document, { key: 'Escape' })
    const leaving = screen.getByTestId('vault-sheet')
    expect(within(leaving).getByRole('dialog').className).toContain('pg-leave')
    expect(leaving.hasAttribute('inert')).toBe(true)
    // A second Escape while it fades closes nothing twice.
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('vault-sheet')).toBeNull())
  })

  it('focus going back out of the editor stops on its frame, so what is before it can be reached; from there the frame hands it into the editor', async () => {
    render(pane())
    await openFirstSecret()
    fireEvent.click(screen.getByTestId('vault-edit'))
    const sheet = screen.getByTestId('vault-sheet')
    const content = sheet.querySelector<HTMLElement>('.cm-content')!
    const frame = [...sheet.querySelectorAll<HTMLElement>('[tabindex="0"]')].find((one) => one !== content && one.contains(content))!
    expect(document.activeElement).toBe(content)
    // Shift+Tab after Escape: the sheet's focus moves from the editor to the frame before it, and it stays there.
    act(() => frame.focus())
    expect(document.activeElement).toBe(frame)
    // Tab from the control before it: the frame hands the focus into the editor.
    act(() => within(sheet).getByRole('button', { name: EN['ops.vault.format'] }).focus())
    act(() => frame.focus())
    expect(document.activeElement).toBe(content)
  })

  it('a new secret\'s sheet closes on Escape while nothing is typed in it, and stays once a name is', async () => {
    render(pane())
    await openFirstSecret()
    const add = screen.getByRole('button', { name: EN['ops.vault.new'] })
    const path = (): HTMLInputElement => screen.getByTestId('vault-new').querySelector('input')!
    fireEvent.click(add)
    // It opens on the folder of the secret shown.
    expect(path().value).toBe('auth/')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('vault-new')).toBeNull()

    fireEvent.click(add)
    fireEvent.change(path(), { target: { value: 'auth/lane-new' } })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByTestId('vault-new')).toBeInTheDocument()
    // Nor does a click outside lose it: Discard is the way out.
    fireEvent.click(screen.getByTestId('vault-sheet').firstElementChild!)
    expect(screen.getByTestId('vault-new')).toBeInTheDocument()
    fireEvent.click(within(screen.getByTestId('vault-new')).getByRole('button', { name: EN['ops.vault.discard'] }))
    expect(screen.queryByTestId('vault-new')).toBeNull()
  })

  it('the review replaces the editor in the same sheet with a crossfade; Save carries a moving light, then the secret\'s card does while its new version is read in place, and its version number settles', async () => {
    let online = 12
    let written: (value: unknown) => void = () => undefined
    let gate: Promise<void> | null = null
    let openGate: () => void = () => undefined
    tauri.answer = async (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'vault_write') return new Promise((resolve) => { written = resolve })
      if (cmd === 'vault_read') { if (gate) await gate; return secret(String(a.path), { A: online === 12 ? '1' : '2' }, online) }
      return answerVault(cmd, args)
    }
    render(pane())
    await openFirstSecret()
    await marksGone()
    fireEvent.click(screen.getByTestId('vault-edit'))
    // The first step came with the sheet.
    expect(screen.getByTestId('vault-editor').parentElement!.className).not.toContain('pg-swap-in')
    const editor = EditorView.findFromDOM(screen.getByTestId('vault-editor').querySelector<HTMLElement>('.cm-editor')!)!
    act(() => { editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: '{\n  "A": "2"\n}' } }) })
    fireEvent.click(screen.getByTestId('vault-review-open'))
    expect(screen.getByTestId('vault-review').parentElement!.className).toContain('pg-swap-in')

    const save = screen.getByTestId('vault-save')
    fireEvent.click(save)
    expect(save.className).toContain('pg-working')
    gate = new Promise<void>((resolve) => { openGate = resolve })
    online = 13
    await act(async () => { written({ version: 13 }) })
    // The sheet is gone; the secret behind it carries the light while its new version is read, in place.
    expect(screen.queryByTestId('vault-sheet')).toBeNull()
    expect(screen.queryByTestId('ops-skeleton')).toBeNull()
    const card = screen.getByTestId('vault-json')
    expect(card.className).toContain('pg-working')
    await act(async () => { openGate() })
    // The end is on the version number (a ring and a settle across a card this wide would lurch); the card stayed, and
    // the new version's text fades in on it.
    await waitFor(() => expect(screen.getByTestId('vault-version').className).toContain('pg-done'))
    expect(screen.getByTestId('vault-json')).toBe(card)
    expect(card.className).not.toMatch(/pg-working|pg-done/)
    expect(card.textContent).toContain('"2"')
    expect(card.querySelector('[data-testid="json-lines"]')!.className).toContain('pg-message-in')
    // Read in place, the secret did not arrive again.
    expect(screen.getByTestId('vault-secret').className).not.toContain('pg-swap-in')
    // Its version rolls to the new one.
    expect(within(screen.getByTestId('vault-version')).getByText('13').className).toContain('pg-tick')

    // Another secret opened while that settle is still on is not the one that landed: nothing of it settles.
    online = 12
    gate = null
    fireEvent.click(screen.getByTestId('vault-lane-back'))
    fireEvent.click(laneRows()[1]!)
    fireEvent.click(secretRows()[0]!)
    await waitFor(() => expect(screen.getByTestId('vault-secret').textContent).toContain('lane-01'))
    expect(screen.getByTestId('vault-json').className).not.toMatch(/pg-done|pg-working/)
    expect(screen.getByTestId('vault-version').className).not.toMatch(/pg-done|pg-working/)
    // Back on the one that landed, after a moment: plain again.
    await pass(OUTCOME_MS + 100)
    fireEvent.click(screen.getByTestId('vault-lane-back'))
    fireEvent.click(laneRows()[0]!)
    fireEvent.click(secretRows()[0]!)
    await waitFor(() => expect(screen.getByTestId('vault-secret').textContent).toContain('lane-00'))
    expect(screen.getByTestId('vault-json').className).not.toMatch(/pg-done|pg-working/)
    expect(screen.getByTestId('vault-version').className).not.toMatch(/pg-done|pg-working/)
  })

  it('a save Vault refuses shakes Save, and the reason arrives', async () => {
    tauri.answer = (cmd) => { if (cmd === 'vault_write') throw opsError('FORBIDDEN', 'Not allowed here.'); return undefined }
    render(<VaultReview place={PLACE} caps={null} mount={MOUNT} path="auth/uat" before={{ A: '1' }} after={{ A: '2' }} baseVersion={12} onSaved={() => undefined} onBack={() => undefined} onDiscard={() => undefined} />)
    const save = screen.getByTestId('vault-save')
    fireEvent.click(save)
    expect(save.className).toContain('pg-working')
    await waitFor(() => expect(save.className).toContain('pg-fail'))
    expect(screen.getByTestId('ops-problem').parentElement!.className).toContain('pg-swap-in')
  })

  it('a sheet or a question on a page kept out of sight stays as it was (nothing typed is lost, nothing asks or arrives again) but hears no key; back in sight it is a modal again at once, with the focus where it was', async () => {
    const { rerender } = render(pane())
    await openFirstSecret()
    fireEvent.click(screen.getByTestId('vault-edit'))
    const sheet = screen.getByTestId('vault-sheet')
    const content = sheet.querySelector<HTMLElement>('.cm-content')!
    rerender(pane(false))
    expect(sheet.querySelector('[role="dialog"]')!.hasAttribute('aria-modal')).toBe(false)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByTestId('vault-sheet')).toBe(sheet)
    // The page shown meanwhile had the focus.
    act(() => refreshButton().focus())
    rerender(pane())
    // No wait: nothing around it moves (a page comes back with a fade), so it is there at once.
    expect(screen.getByTestId('vault-sheet')).toBe(sheet)
    expect(sheet.className).toContain('grid')
    expect(sheet.querySelector('[role="dialog"]')!.getAttribute('aria-modal')).toBe('true')
    expect(document.activeElement).toBe(content)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('vault-sheet')).toBeNull()

    await openVersions()
    const remove = within(versionRows()[0]!).getByRole('button', { name: EN['ops.vault.delete'] })
    act(() => remove.focus())
    fireEvent.click(remove)
    const confirm = screen.getByTestId('vault-version-confirm')
    const question = confirm.closest<HTMLElement>('[role="dialog"]')!
    expect(question.getAttribute('aria-modal')).toBe('true')
    act(() => confirm.focus())
    rerender(pane(false))
    // The same question, still asked (its entrance is not played again on the way back), but no modal meanwhile:
    // Escape on the page shown does not answer it.
    expect(screen.getByTestId('vault-version-confirm')).toBe(confirm)
    expect(question.hasAttribute('aria-modal')).toBe(false)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByTestId('vault-version-confirm')).toBe(confirm)
    act(() => refreshButton().focus())
    rerender(pane())
    expect(screen.getByTestId('vault-version-confirm')).toBe(confirm)
    expect(question.getAttribute('aria-modal')).toBe('true')
    expect(document.activeElement).toBe(confirm)
    // Closed, the focus goes back to what asked it, not to what was pressed to come back.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('vault-version-confirm')).toBeNull()
    expect(document.activeElement).toBe(remove)
  })

  it('Tab on the editor\'s frame goes on into the editor; Shift+Tab there is left to the sheet', async () => {
    render(pane())
    await openFirstSecret()
    fireEvent.click(screen.getByTestId('vault-edit'))
    const sheet = screen.getByTestId('vault-sheet')
    const content = sheet.querySelector<HTMLElement>('.cm-content')!
    const frame = [...sheet.querySelectorAll<HTMLElement>('[tabindex="0"]')].find((one) => one !== content && one.contains(content))!
    // Shift+Tab out of the editor left the focus on its frame (focus from inside stays there).
    act(() => frame.focus())
    expect(document.activeElement).toBe(frame)
    // Tab from there: into the editor, and the sheet does not also move the focus on (the key is used).
    expect(fireEvent.keyDown(frame, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(content)
    // Shift+Tab on the frame goes to what is before it: the sheet's to move.
    act(() => frame.focus())
    expect(fireEvent.keyDown(frame, { key: 'Tab', shiftKey: true })).toBe(true)
    expect(document.activeElement).toBe(frame)
  })

  it('a sheet opened over the versions (+) leaves them standing behind it: closed, the versions are there as they were', async () => {
    render(pane())
    await openFirstSecret()
    await openVersions()
    const versions = screen.getByTestId('vault-versions')
    fireEvent.click(screen.getByRole('button', { name: EN['ops.vault.new'] }))
    expect(screen.getByTestId('vault-new')).toBeInTheDocument()
    expect(screen.getByTestId('vault-versions')).toBe(versions)
    expect(screen.queryByTestId('vault-secret')).toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('vault-new')).toBeNull()
    expect(screen.getByTestId('vault-versions')).toBe(versions)
    expect(versionRows()).toHaveLength(3)
  })
})

describe('comparing two places', () => {
  const left = { ...PLACE, mount: MOUNT, path: 'auth/uat' }
  const right = { site: 'NP', env: 'UAT', mount: MOUNT, path: 'auth/uat' }
  const compare = () => <VaultCompare places={[PLACE, { site: 'NP', env: 'UAT' }]} left={left} right={right} onLocs={() => undefined} />
  const answerCompare = (cmd: string, args: Record<string, unknown>): unknown => {
    const a = args.args as Record<string, unknown>
    if (cmd === 'vault_read') return a.site === 'CP' ? secret('auth/uat', { SHARED: '1', PASS_A: 'a' }, 7) : secret('auth/uat', { SHARED: '1', LEGACY: 'x' }, 3)
    if (cmd === 'vault_write') return { version: 4 }
    return undefined
  }
  const copyRight = (): void => { fireEvent.click(screen.getByRole('button', { name: new RegExp(EN['json.copy_right']) })) }
  const reviewButton = (): HTMLElement => within(screen.getByTestId('vault-compare-pending')).getByRole('button', { name: EN['ops.compare.review_save'] })

  it('a side that could not be read: its 重试 keeps the note while it is read again, and the compare arrives in its place', async () => {
    let fail = true
    tauri.answer = (cmd, args) => {
      if (cmd === 'vault_read' && (args.args as Record<string, unknown>).site === 'NP' && fail) throw opsError('FORBIDDEN', 'Not allowed here.')
      return answerCompare(cmd, args)
    }
    render(compare())
    const note = await screen.findByTestId('ops-problem')
    const releases: Array<() => void> = []
    fail = false
    tauri.answer = async (cmd, args) => {
      if (cmd === 'vault_read') await new Promise<void>((resolve) => { releases.push(resolve) })
      return answerCompare(cmd, args)
    }
    fireEvent.click(within(note).getByRole('button', { name: EN['ops.common.retry'] }))
    expect(screen.getByTestId('ops-problem')).toBe(note)
    expect(screen.queryByText(EN['ops.common.loading'])).toBeNull()
    await waitFor(() => expect(releases).toHaveLength(1))
    await act(async () => { releases.forEach((release) => release()) })
    await waitFor(() => expect(screen.getByTestId('json-diff')).toBeInTheDocument())
    expect(screen.queryByTestId('ops-problem')).toBeNull()
  })

  it('the review sheet fades out when it closes, the copied keys kept', async () => {
    tauri.answer = answerCompare
    render(compare())
    await waitFor(() => screen.getByTestId('json-diff'))
    wantMotion()
    copyRight()
    fireEvent.click(reviewButton())
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(within(screen.getByTestId('vault-sheet')).getByRole('dialog').className).toContain('pg-leave')
    await waitFor(() => expect(screen.queryByTestId('vault-sheet')).toBeNull())
    expect(screen.getByTestId('vault-compare-pending')).toBeInTheDocument()
  })

  it('on a page kept out of sight its review sheet stays as it was but hears no key; back in sight it is a modal again', async () => {
    tauri.answer = answerCompare
    const at = (shown: boolean) => <PaneShown.Provider value={shown}>{compare()}</PaneShown.Provider>
    const { rerender } = render(at(true))
    await waitFor(() => screen.getByTestId('json-diff'))
    copyRight()
    fireEvent.click(reviewButton())
    const sheet = within(screen.getByTestId('vault-sheet')).getByRole('dialog')
    rerender(at(false))
    expect(sheet.hasAttribute('aria-modal')).toBe(false)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(within(screen.getByTestId('vault-sheet')).getByRole('dialog')).toBe(sheet)
    rerender(at(true))
    expect(sheet.getAttribute('aria-modal')).toBe('true')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('vault-sheet')).toBeNull()
    expect(screen.getByTestId('vault-compare-pending')).toBeInTheDocument()
  })
})

describe('a JSON card', () => {
  it('fades in a text that replaced another; its first text is simply there', () => {
    const { rerender } = render(<JsonView text={'{\n  "A": "1"\n}'} label="secret" testId="json" />)
    const editor = (): Element => screen.getByTestId('json').querySelector('.cm-editor')!
    expect(editor().className).not.toContain('pg-message-in')
    rerender(<JsonView text={'{\n  "A": "1"\n}'} label="secret" testId="json" />)
    expect(editor().className).not.toContain('pg-message-in')
    rerender(<JsonView text={'{\n  "A": "2"\n}'} label="secret" testId="json" />)
    expect(editor().className).toContain('pg-message-in')
    // Once it ran it comes off: the card shown again later (back to the module) does not replay it.
    animationEnded(editor())
    expect(editor().className).not.toContain('pg-message-in')
    expect(screen.getByTestId('json').textContent).toContain('"2"')
  })
})

describe('Vault\'s motion classes', () => {
  it('are all the shared vocabulary\'s: each one its files name is in the motion stylesheet', () => {
    const css = readFileSync('src/workbench/components/page/motion.css', 'utf8')
    const files = ['VaultPane.tsx', 'VaultCompare.tsx', 'VaultReview.tsx', 'JsonView.tsx'].map((name) => readFileSync(`src/workbench/vault/${name}`, 'utf8')).join('\n')
    // Not the layered look's (pg-ly-) nor the JSON card's own tints (pg-ops-line-, pg-ops-found) and name (pg-json-view).
    const named = new Set([...files.matchAll(/(?<![\w-])pg-(?!ly-|ops-line-|ops-found|json-view)[a-z-]+/g)].map((found) => found[0]))
    expect([...named].sort()).toEqual(['pg-leave', 'pg-message-in', 'pg-ops-wait', 'pg-row-flash', 'pg-row-flash-again', 'pg-scrim-in', 'pg-sheet-in', 'pg-swap-in'])
    for (const name of named) expect(css, name).toContain(`.${name}`)
    // A choice's marker slides by transform alone (the kit's SlideMark), never by the older class that animates a width.
    expect(files).not.toContain('pg-ly-slide')
  })
})
