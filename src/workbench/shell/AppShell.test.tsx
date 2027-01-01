// The real App inside the workbench frame: the Client is the workbench's own page, kept mounted once shown; the Broker,
// Vault and Settings are the workbench's own pages too; REST mounts in its legacy wrapper. Switching goes through the rail's hash links and App's own leave checks,
// and the module-switch duties App had keep working. The modules' insides and the backend are stand-ins: what is under
// test is the frame and App's wiring.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const stub = vi.hoisted(() => (id: string) => () => <div data-testid={id}>{id}</div>)

vi.mock('@/hooks/usePackages', () => ({ usePackages: () => ({ packages: [], refresh: vi.fn(async () => undefined), uninstall: vi.fn() }) }))
vi.mock('@/hooks/useEnvironments', () => ({ useEnvironments: () => ({ environments: [], activeEnvId: null, activeEnv: null, setActiveEnvId: vi.fn(), protocol: 'grpc-web' }) }))
vi.mock('@/hooks/useRegistryAutoRefresh', () => ({ useRegistryAutoRefresh: () => undefined }))
vi.mock('@/hooks/useErrorLogUnread', () => ({ useErrorLogUnread: () => ({ unread: 0, markSeen: vi.fn() }) }))
vi.mock('@/hooks/useRuntime', () => ({ useRuntime: () => ({ status: null }) }))
vi.mock('@/lib/registry-search', () => ({ fetchRegistryPackages: vi.fn(async () => []) }))
vi.mock('@/workbench/vault', () => ({ OpsModule: stub('ops-module') }))
vi.mock('@/components/rest/RestPage', () => ({ RestPage: stub('rest-page') }))
vi.mock('@/components/onboarding/ReleaseWelcomeDialog', () => ({ ReleaseWelcomeDialog: stub('release-welcome') }))
vi.mock('@/components/shortcuts/ShortcutCheatSheet', () => ({ ShortcutCheatSheet: (props: { activeModule?: string }) => <div data-testid="shortcut-sheet" data-module={props.activeModule} /> }))
vi.mock('@/workbench/settings/SettingsPage', () => ({ SettingsPage: stub('settings-page') }))
vi.mock('@/workbench/client/ClientModule', () => ({ ClientModule: (props: { active: boolean }) => <div data-testid="client-workbench" data-active={String(props.active)} /> }))
vi.mock('@/workbench/broker/BrokerModule', () => ({ BrokerModule: (props: { active?: boolean }) => <div data-testid="broker-workbench" data-active={String(props.active)} /> }))

import App from '@/App'
import { addNavigationGuard } from '@/workbench/components/page'
import { getPersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { APP_VALUE_KEYS } from '@/lib/persistence-keys'
import { useAppStore } from '@/lib/store'

const goTo = async (hash: string): Promise<void> => {
  await act(async () => {
    window.location.hash = hash
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await Promise.resolve()
  })
}

beforeEach(() => {
  setPersistedValue(APP_VALUE_KEYS.activeModule, 'client')
  useAppStore.setState({ theme: 'penguin' })
  window.history.replaceState(null, '', '/')
})

describe('App in the workbench frame', () => {
  it('shows the Client workbench (not the old request UI), REST as a workbench page, and remembers the module', async () => {
    render(<App />)
    const client = screen.getByTestId('client-workbench')
    expect(screen.getByTestId('workbench').contains(client)).toBe(true)
    expect(client.dataset.active).toBe('true')
    expect(screen.queryByTestId('legacy-module')).toBeNull()
    expect(window.location.hash).toBe('#penguin')

    for (const [hash, module, page] of [['#rest', 'rest', 'rest-page']] as const) {
      await goTo(hash)
      // REST is the workbench's own page since its redesign (2026-11-29): no legacy wrapper.
      await waitFor(() => expect(screen.getByTestId('rest-workbench-module').contains(screen.getByTestId(page)), page).toBe(true))
      expect(screen.queryByTestId('legacy-module')).toBeNull()
      // The address follows in the shell's passive effect (a later task than the page): wait for it too.
      await waitFor(() => expect(window.location.hash).toBe(hash))
      await waitFor(() => expect(getPersistedValue(APP_VALUE_KEYS.activeModule)).toBe(module))
      // The Client stays mounted, hidden and inactive: its tabs and calls are as they were on the way back.
      expect(screen.getByTestId('client-workbench')).toBe(client)
      expect(client.dataset.active).toBe('false')
      expect(screen.getByTestId('client-module').className).toBe('hidden')
    }
    // The Broker is the workbench's own page: no legacy wrapper.
    await goTo('#broker')
    await waitFor(() => expect(screen.getByTestId('broker-workbench').dataset.active).toBe('true'))
    expect(screen.queryByTestId('legacy-module')).toBeNull()
    expect(screen.getByTestId('workbench').contains(screen.getByTestId('broker-workbench'))).toBe(true)
    await waitFor(() => expect(getPersistedValue(APP_VALUE_KEYS.activeModule)).toBe('broker'))
    expect(client.dataset.active).toBe('false')
    // Back to the Client.
    await goTo('#penguin')
    await waitFor(() => expect(client.dataset.active).toBe('true'))
    expect(screen.queryByTestId('broker-workbench')).toBeNull()
    expect(screen.getByTestId('client-workbench')).toBe(client)
    expect(screen.queryByTestId('legacy-module')).toBeNull()
  })

  it('opens Settings as a full page from the rail\'s foot, and remembers it', async () => {
    render(<App />)
    expect(screen.getByTestId('rail-footer').querySelector('a')?.getAttribute('href')).toBe('#settings')
    await goTo('#settings')
    await waitFor(() => expect(screen.getByTestId('settings-module').contains(screen.getByTestId('settings-page'))).toBe(true))
    expect(screen.queryByTestId('legacy-module')).toBeNull()
    await waitFor(() => expect(getPersistedValue(APP_VALUE_KEYS.activeModule)).toBe('settings'))
  })

  it('a remembered module this build no longer has opens the Client', () => {
    for (const old of ['docs', 'wiki', 'extras', 'bots']) {
      setPersistedValue(APP_VALUE_KEYS.activeModule, old)
      const view = render(<App />)
      expect(screen.getByTestId('client-workbench').dataset.active, old).toBe('true')
      view.unmount()
    }
  })

  it('an old #bots link leaves the Client where it is', async () => {
    render(<App />)
    await goTo('#bots')
    // A module switch waits for the leave check (a promise): give it its turn before looking.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(screen.getByTestId('client-workbench').dataset.active).toBe('true')
    expect(getPersistedValue(APP_VALUE_KEYS.activeModule)).toBe('client')
  })

  it('⌘, opens Settings from every module, the Client included', async () => {
    render(<App />)
    fireEvent.keyDown(document, { key: ',', metaKey: true })
    // The page lands at commit; the address follows in the shell's passive effect (a later task), so wait for both.
    await waitFor(() => {
      expect(screen.getByTestId('settings-page')).toBeTruthy()
      expect(window.location.hash).toBe('#settings')
    })
  })

  it('leaves the Broker only when its unsaved work allows, through the workbench\'s own guard', async () => {
    setPersistedValue(APP_VALUE_KEYS.activeModule, 'broker')
    render(<App />)
    expect(screen.getByTestId('broker-workbench').dataset.active).toBe('true')
    let allow = false
    const remove = addNavigationGuard(() => allow)
    try {
      await goTo('#rest')
      await act(async () => { await Promise.resolve() })
      expect(screen.getByTestId('broker-workbench')).toBeTruthy()
      await waitFor(() => expect(window.location.hash).toBe('#broker'))
      allow = true
      await goTo('#rest')
      await waitFor(() => expect(screen.getByTestId('rest-workbench-module')).toBeTruthy())
      await waitFor(() => expect(window.location.hash).toBe('#rest'))
    } finally {
      remove()
    }
  })

  it('leaves the Client\'s shortcuts to the Client (none fires twice), and keeps Penguin\'s global ones elsewhere', async () => {
    render(<App />)
    // In the Client: App's dispatcher stays out of it (the Client's own cheat sheet and new tab answer).
    fireEvent.keyDown(document, { key: '/', metaKey: true })
    fireEvent.keyDown(document, { key: 'n', metaKey: true })
    fireEvent.keyDown(document, { key: 'i', metaKey: true })
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByTestId('shortcut-sheet')).toBeNull()
    // Elsewhere ⌘/ is Penguin's cheat sheet, for the module shown.
    await goTo('#rest')
    await waitFor(() => expect(screen.getByTestId('rest-workbench-module')).toBeTruthy())
    fireEvent.keyDown(document, { key: '/', metaKey: true })
    expect(await screen.findByTestId('shortcut-sheet')).toBeTruthy()
    expect(screen.getByTestId('shortcut-sheet').getAttribute('data-module')).toBe('rest')
    expect(screen.getByTestId('legacy-layer').contains(screen.getByTestId('shortcut-sheet'))).toBe(true)
    // ⌘N there is REST's own new request.
    let restNew = 0
    const onRestNew = (): void => { restNew += 1 }
    document.addEventListener('penguin:rest-new-request', onRestNew)
    fireEvent.keyDown(document, { key: 'n', metaKey: true })
    document.removeEventListener('penguin:rest-new-request', onRestNew)
    expect(restNew).toBe(1)
  })

  it('keeps the what\'s-new page and Settings reachable: the page is mounted, and the avatar menu opens the Settings page', async () => {
    render(<App />)
    expect(await screen.findByTestId('release-welcome')).toBeTruthy()
    expect(screen.getByTestId('legacy-layer').contains(screen.getByTestId('release-welcome'))).toBe(true)
    fireEvent.click(screen.getByTestId('profile-entry'))
    fireEvent.click(screen.getByTestId('menu-settings'))
    await waitFor(() => {
      expect(screen.getByTestId('settings-page')).toBeTruthy()
      expect(window.location.hash).toBe('#settings')
    })
  })

  it('Vault (Vault, Argo CD, Jenkins) is the workbench\'s own page: no legacy wrapper, no embedded web page', async () => {
    render(<App />)
    await goTo('#vault')
    await waitFor(() => expect(screen.getByTestId('vault-module').contains(screen.getByTestId('ops-module'))).toBe(true))
    expect(screen.queryByTestId('legacy-module')).toBeNull()
    expect(screen.getByTestId('workbench').contains(screen.getByTestId('ops-module'))).toBe(true)
    await waitFor(() => expect(getPersistedValue(APP_VALUE_KEYS.activeModule)).toBe('vault'))
    expect(screen.getByTestId('client-module').className).toBe('hidden')
  })
})
