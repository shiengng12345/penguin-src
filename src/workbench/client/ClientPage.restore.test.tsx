// The page itself on Penguin's storage: the old Client's tabs come back once, as the Client's own, and the place
// starts on the old Client's environment. Only `invoke` is stood in (the packages and the app storage behind it).
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const stored = vi.hoisted(() => new Map<string, string>())

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    if (cmd === 'list_installed_packages') return args.protocol === 'grpc-web' ? [{ name: '@snsoft/player-grpc-web', version: '8.25.0', protos: [] }] : []
    if (cmd === 'db_set_app_value') { stored.set(String(args.key), String(args.value)); return null }
    if (cmd === 'db_delete_app_value') { stored.delete(String(args.key)); return null }
    if (cmd === 'db_list_app_values') return Object.fromEntries(stored)
    // Penguin's store reads its saved requests and history at start: none here.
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
import { tabStorageKey } from './clientTabs'

const OLD_TABS = [
  { id: 'old-1', protocolTab: 'grpc-web', targetUrl: '{{URL}}', pathOverride: null, requestBody: '{}', metadata: [], selectedPackage: '@snsoft/player-grpc-web', selectedService: 'player.v1.Player', selectedMethod: { name: 'GetProfile', fullName: 'player.v1.Player.GetProfile' }, response: null },
  { id: 'old-2', protocolTab: 'grpc-web', targetUrl: '{{URL}}', pathOverride: null, requestBody: '{}', metadata: [], selectedPackage: '@snsoft/player-grpc-web', selectedService: 'player.v1.Player', selectedMethod: { name: 'ListGames', fullName: 'player.v1.Player.ListGames' }, response: null },
  { id: 'old-rest', protocolTab: 'rest', targetUrl: 'https://api', requestBody: '{}', metadata: [] },
]

beforeEach(() => {
  for (const key of [tabStorageKey(), `${tabStorageKey()}:signing`, PLACE_STORAGE_KEY, APP_VALUE_KEYS.tabs, APP_VALUE_KEYS.activeTab]) deletePersistedValue(key)
  useAppStore.setState({
    grpcWebEnvironments: [{ id: 'w-qat', name: 'QAT', color: 'green', site: 'CP', variables: [{ key: 'URL', value: 'https://qat.example.com' }] }, { id: 'w-uat', name: 'UAT', color: 'green', site: 'CP', variables: [] }],
    grpcEnvironments: [], sdkEnvironments: [], grpcWebActiveEnvId: 'w-uat', grpcActiveEnvId: null, sdkActiveEnvId: null,
  })
})

describe('the Client on Penguin\'s storage', () => {
  it('brings the old Client\'s tabs back once, as its own, on the old Client\'s environment, and leaves the old keys as they were', async () => {
    const old = JSON.stringify(OLD_TABS)
    setPersistedValue(APP_VALUE_KEYS.tabs, old)
    setPersistedValue(APP_VALUE_KEYS.activeTab, 'old-2')
    render(<ClientPage />)
    expect(await screen.findByText('GetProfile')).toBeTruthy()
    expect(screen.getByText('ListGames')).toBeTruthy()
    // The status line says what came back.
    await waitFor(() => expect(screen.getAllByText('Penguin loaded. Restored 2 tab(s).').length).toBeGreaterThan(0))
    await waitFor(() => expect(getPersistedValue(tabStorageKey())).toContain('old-2'))
    expect(getPersistedValue(PLACE_STORAGE_KEY)).toBe('CP/UAT')
    expect(getPersistedValue(APP_VALUE_KEYS.tabs)).toBe(old)
    expect(getPersistedValue(APP_VALUE_KEYS.activeTab)).toBe('old-2')
  })

  it('starts on a fresh tab and the default place when there is nothing to bring back', async () => {
    render(<ClientPage />)
    await waitFor(() => expect(screen.getAllByText('Penguin loaded. Pick a package and a method.').length).toBeGreaterThan(0))
    expect(screen.getByText('New Tab')).toBeTruthy()
    await waitFor(() => expect(getPersistedValue(tabStorageKey())).not.toBeNull())
    // No method chosen: the response side says how to start, and its button opens the method search.
    const start = await screen.findByTestId('client-start')
    // A gRPC-Web package is installed: pick a method (two steps), search for one, or install another.
    expect(within(start).getByTestId('empty-steps').querySelectorAll('li')).toHaveLength(2)
    expect(within(start).getByTestId('client-start-install')).toBeTruthy()
    fireEvent.click(within(start).getByTestId('client-start-search'))
    expect(await screen.findByRole('dialog', { name: 'Penguin search' })).toBeTruthy()
  })
})
