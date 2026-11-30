// The page's tab storage when things go wrong: the installed packages cannot be read at the one-time carry-over, and
// the database refuses a save after `saveTabs` returned. Only `invoke` is stood in.
import { render, screen, waitFor } from '@testing-library/react'
import { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const backend = vi.hoisted(() => ({ stored: new Map<string, string>(), listFails: false, writesFail: false }))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    if (cmd === 'list_installed_packages') {
      if (backend.listFails) throw new Error('packages dir unreadable')
      return []
    }
    if (cmd === 'db_set_app_value') {
      if (backend.writesFail) throw new Error('database is locked')
      backend.stored.set(String(args.key), String(args.value))
      return null
    }
    if (cmd === 'db_delete_app_value') { backend.stored.delete(String(args.key)); return null }
    if (cmd === 'db_list_app_values') return Object.fromEntries(backend.stored)
    if (cmd.startsWith('db_list_')) return []
    if (cmd.startsWith('db_count_')) return 0
    return null
  }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))

import { deletePersistedValue, getPersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { APP_VALUE_KEYS } from '@/lib/persistence-keys'
import { useAppStore } from '@/lib/store'
import { ClientPage } from './ClientPage'
import { PLACE_STORAGE_KEY } from './defaultPlace'
import { resetTabStorageFailure, tabStorageKey } from './clientTabs'

const OLD_TAB = { id: 'old-1', protocolTab: 'grpc-web', targetUrl: '{{URL}}', pathOverride: null, requestBody: '{}', metadata: [], selectedPackage: '@snsoft/player-grpc-web', selectedService: 'player.v1.Player', selectedMethod: { name: 'GetProfile', fullName: 'player.v1.Player.GetProfile' }, response: null }

const storedTabs = (): { tabs: Array<{ id: string; definition: { package: { name: string; version: string } } }> } | null => {
  const raw = getPersistedValue(tabStorageKey())
  return raw === null ? null : JSON.parse(raw)
}

beforeEach(() => {
  backend.listFails = false
  backend.writesFail = false
  resetTabStorageFailure()
  for (const key of [tabStorageKey(), `${tabStorageKey()}:signing`, PLACE_STORAGE_KEY, APP_VALUE_KEYS.tabs, APP_VALUE_KEYS.activeTab]) deletePersistedValue(key)
  useAppStore.setState({ grpcWebPackages: [], grpcPackages: [], sdkPackages: [], grpcWebEnvironments: [], grpcEnvironments: [], sdkEnvironments: [] })
})

describe('the Client\'s tab storage under failure', () => {
  it('a carry-over made while the packages could not be read gets the installed version once Penguin lists the package', async () => {
    backend.listFails = true
    setPersistedValue(APP_VALUE_KEYS.tabs, JSON.stringify([OLD_TAB]))
    render(<ClientPage />)
    expect(await screen.findByText('GetProfile')).toBeTruthy()
    await waitFor(() => expect(storedTabs()?.tabs[0]?.definition.package).toEqual({ name: '@snsoft/player-grpc-web', version: '' }))
    // App's own listing (or the packages watcher) fills Penguin's store later.
    act(() => useAppStore.setState({ grpcWebPackages: [{ name: '@snsoft/player-grpc-web', version: '8.25.0', protoFiles: [], services: [] }] }))
    await waitFor(() => expect(storedTabs()?.tabs[0]?.definition.package.version).toBe('8.25.0'))
  })

  // Last in this file: a refused database write marks Penguin's database unavailable for the rest of the run.
  it('a save the database refuses after it was queued switches to memory only and says so', async () => {
    render(<ClientPage />)
    await waitFor(() => expect(storedTabs()).not.toBeNull())
    expect(screen.queryByTestId('client-tabs-not-kept')).toBeNull()
    backend.writesFail = true
    // Any edit queues a save; open a second tab (the Alt+N alternative works on every platform).
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', altKey: true, bubbles: true })) })
    expect(await screen.findByTestId('client-tabs-not-kept', {}, { timeout: 4000 })).toBeTruthy()
  })
})
