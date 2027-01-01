// ⌘F inside the real App (final check F1, 2026-12-07): App prevents ⌘F in every module (the browser's own find) and
// its listener is registered first, before a Vault search box mounts. The Vault searches (Edit's, Review's, Compare's)
// take ⌘F anyway, as ArgoMap's does. The Ops module is a stand-in that opens the real VaultPane (Edit), JsonDiff and
// VaultReview on a click, the way a person opens them after arriving in the Vault module; App, its handler and the
// search boxes are real. Vault answers made-up data; any other command fails, as it does with no Tauri behind.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const stub = vi.hoisted(() => (id: string) => () => <div data-testid={id}>{id}</div>)
const vault = vi.hoisted(() => (cmd: string, args: Record<string, unknown> = {}): unknown => {
  const path = String((args.args as Record<string, unknown> | undefined)?.path ?? '')
  if (cmd === 'vault_mounts') return [{ path: 'kv', version: '2' }]
  if (cmd === 'vault_list') return path === '' ? ['app/'] : ['qat']
  if (cmd === 'vault_read') return { path, data: { A: '1', B: 'x' }, version: 3, createdTime: '2026-11-23T00:00:00Z', deleted: false, destroyed: false }
  throw new Error(`no Tauri here: ${cmd}`)
})
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => vault(cmd, args)) }))

vi.mock('@/hooks/usePackages', () => ({ usePackages: () => ({ packages: [], refresh: vi.fn(async () => undefined), uninstall: vi.fn() }) }))
vi.mock('@/hooks/useEnvironments', () => ({ useEnvironments: () => ({ environments: [], activeEnvId: null, activeEnv: null, setActiveEnvId: vi.fn(), protocol: 'grpc-web' }) }))
vi.mock('@/hooks/useRegistryAutoRefresh', () => ({ useRegistryAutoRefresh: () => undefined }))
vi.mock('@/hooks/useErrorLogUnread', () => ({ useErrorLogUnread: () => ({ unread: 0, markSeen: vi.fn() }) }))
vi.mock('@/hooks/useRuntime', () => ({ useRuntime: () => ({ status: null }) }))
vi.mock('@/lib/registry-search', () => ({ fetchRegistryPackages: vi.fn(async () => []) }))
vi.mock('@/workbench/vault', async () => {
  const { useState } = await import('react')
  const { JsonDiff } = await import('@/workbench/components/json/JsonDiff')
  const { VaultReview, VaultSheet } = await import('@/workbench/vault/VaultReview')
  const { VaultPane } = await import('@/workbench/vault/VaultPane')
  function OpsModule() {
    const [open, setOpen] = useState<'edit' | 'compare' | 'review' | null>(null)
    return (
      <div data-testid="ops-module">
        <button type="button" onClick={() => setOpen('edit')}>open edit</button>
        <button type="button" onClick={() => setOpen('compare')}>open compare</button>
        <button type="button" onClick={() => setOpen('review')}>open review</button>
        {open === 'edit' && <VaultPane place={{ site: 'CP', env: 'QAT' }} vaultUrl={null} onCompare={() => undefined} />}
        {open === 'compare' && <JsonDiff left={{ A: '1', B: 'x' }} right={{ A: '2', B: 'x' }} heads={[<span key="l">L</span>, <span key="r">R</span>]} title="Compare" />}
        {open === 'review' && (
          <VaultSheet label="Review" leaving={false} onDismiss={() => setOpen(null)}>
            <VaultReview place={{ site: 'CP', env: 'QAT' }} caps={null} mount="kv" path="app/qat" before={{ A: '1' }} after={{ A: '2' }} baseVersion={3} onSaved={() => undefined} onBack={() => undefined} onDiscard={() => undefined} />
          </VaultSheet>
        )}
      </div>
    )
  }
  return { OpsModule }
})
vi.mock('@/components/rest/RestPage', () => ({ RestPage: stub('rest-page') }))
vi.mock('@/components/onboarding/ReleaseWelcomeDialog', () => ({ ReleaseWelcomeDialog: stub('release-welcome') }))
vi.mock('@/components/shortcuts/ShortcutCheatSheet', () => ({ ShortcutCheatSheet: () => <div data-testid="shortcut-sheet" /> }))
vi.mock('@/workbench/settings/SettingsPage', () => ({ SettingsPage: stub('settings-page') }))
vi.mock('@/workbench/client/ClientModule', () => ({ ClientModule: (props: { active: boolean }) => <div data-testid="client-workbench" data-active={String(props.active)} /> }))
vi.mock('@/workbench/broker/BrokerModule', () => ({ BrokerModule: (props: { active?: boolean }) => <div data-testid="broker-workbench" data-active={String(props.active)} /> }))

import App from '@/App'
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
const inModule = async (hash: string, module: string): Promise<void> => {
  await goTo(hash)
  await waitFor(() => expect(getPersistedValue(APP_VALUE_KEYS.activeModule)).toBe(module))
}
/** ⌘F with the keyboard on the page itself; whether anything prevented its default (App does, in every module). */
const cmdF = (): boolean => {
  const event = new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true })
  document.body.dispatchEvent(event)
  return event.defaultPrevented
}

beforeEach(() => {
  setPersistedValue(APP_VALUE_KEYS.activeModule, 'client')
  useAppStore.setState({ theme: 'penguin' })
  window.history.replaceState(null, '', '/')
})

describe('⌘F in the Vault module of the real App', () => {
  it('goes to the editor\'s search (Edit), App\'s own handler running first', async () => {
    render(<App />)
    await inModule('#vault', 'vault')
    fireEvent.click(await screen.findByText('open edit'))
    fireEvent.click((await screen.findAllByTestId('vault-lane-row'))[0]!)
    fireEvent.click(screen.getAllByTestId('vault-secret-row')[0]!)
    fireEvent.click(await screen.findByTestId('vault-edit'))
    const input = within(screen.getByTestId('vault-editor-toolbar')).getByTestId('find-input')
    expect(cmdF()).toBe(true)
    expect(document.activeElement).toBe(input)
  })

  it('goes to the compare\'s search the first time, App\'s own handler running first', async () => {
    render(<App />)
    await inModule('#vault', 'vault')
    fireEvent.click(await screen.findByText('open compare'))
    const input = within(screen.getByTestId('json-diff')).getByTestId('find-input')
    expect(cmdF()).toBe(true)
    expect(document.activeElement).toBe(input)
  })

  it('goes to the review\'s search in its popup', async () => {
    render(<App />)
    await inModule('#vault', 'vault')
    fireEvent.click(await screen.findByText('open review'))
    const input = within(screen.getByTestId('vault-review')).getByTestId('find-input')
    expect(cmdF()).toBe(true)
    expect(document.activeElement).toBe(input)
  })

  it('still does after leaving the module and coming back (App registers its handler again)', async () => {
    render(<App />)
    await inModule('#vault', 'vault')
    fireEvent.click(await screen.findByText('open compare'))
    const input = within(screen.getByTestId('json-diff')).getByTestId('find-input')
    await inModule('#broker', 'broker')
    await inModule('#vault', 'vault')
    ;(document.activeElement as HTMLElement | null)?.blur()
    expect(cmdF()).toBe(true)
    expect(document.activeElement).toBe(input)
  })
})
