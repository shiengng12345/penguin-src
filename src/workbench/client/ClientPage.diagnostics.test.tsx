// Copy diagnostics on the page itself: what lands in the dialog (and on the clipboard) is the whitelist only, even for
// a result holding a typed Authorization, a signature, a hand-typed id and personal data. Only `invoke` is stood in.
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const stored = vi.hoisted(() => new Map<string, string>())

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    if (cmd === 'list_installed_packages') return []
    if (cmd === 'db_set_app_value') { stored.set(String(args.key), String(args.value)); return null }
    if (cmd === 'db_delete_app_value') { stored.delete(String(args.key)); return null }
    if (cmd === 'db_list_app_values') return Object.fromEntries(stored)
    if (cmd.startsWith('db_list_')) return []
    if (cmd.startsWith('db_count_')) return 0
    return null
  }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))

import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { ClientPage } from './ClientPage'
import { tabStorageKey } from './clientTabs'

const LEAKY_TAB = {
  id: 't-leak',
  definition: {
    protocol: 'grpc-web', package: { name: '@snsoft/player-grpc-web', version: '8.25.0' }, url: 'https://api.example.test/x?token=url-secret-1',
    service_path: '/player/Auth/Login', method_full_name: 'player.Auth.Login', body: '{"name":"陈小明"}', metadata: [], variables: [],
  },
  environmentId: 'LOCAL/UAT',
  result: {
    call_id: 'c-leak', protocol: 'GRPC_WEB', package_name: '@snsoft/player-grpc-web', package_version: '8.25.0', target_url: 'https://api.example.test/x?token=url-secret-1',
    operation: '/player/Auth/Login',
    request: { metadata: [{ key: 'Authorization', value: 'Bearer typed-secret-token' }, { key: 'x-hmac-signature', value: 'v1:sig-abcdef123456' }], body: '{"phone":"+60123456789"}' },
    outcome: 'FAILED', status: 'UNAUTHENTICATED', status_code: 16, error: 'bad token Bearer typed-secret-token for 陈小明',
    body: '{"player":{"name":"陈小明","phone":"+60123456789"}}', body_truncated: false,
    headers: { 'x-hmac-signature': 'v1:resp-sig-998877', 'content-type': 'application/grpc-web+proto' }, duration_ms: 12, created_at_ms: 1_700_000_000_000,
    sent_identity_headers: { requestId: 'typed-req-778899', 'x-penguin-id': 'typed-req-778899', reqId: null, source: { requestId: 'user', 'x-penguin-id': 'user', reqId: 'user' } },
  },
  // Not what this tab now holds: the place is not vouched for.
  resultFor: 'stale',
}

beforeEach(() => {
  deletePersistedValue(tabStorageKey())
  setPersistedValue(tabStorageKey(), JSON.stringify({ version: 1, activeTabId: 't-leak', tabs: [LEAKY_TAB] }))
})

describe('Copy diagnostics on the page', () => {
  it('copies only the whitelist', async () => {
    render(<ClientPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Diagnostics' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy diagnostics' }))
    const report = await waitFor(() => screen.getByLabelText('Diagnostics report').textContent ?? '')
    expect(report).toContain('/player/Auth/Login')
    expect(report).toContain('UNAUTHENTICATED (16)')
    expect(report).toContain('12 ms')
    for (const secret of ['Authorization', 'Bearer', 'typed-secret-token', 'sig-abcdef123456', 'resp-sig-998877', 'typed-req-778899', '陈小明', '+60123456789', 'url-secret-1', 'api.example.test', 'bad token', 'LOCAL', 'UAT']) {
      expect(report, secret).not.toContain(secret)
    }
  })
})
