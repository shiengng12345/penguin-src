// "Open in Penguin" on the Client: a call the AI made (ai_call_get) opens in a new tab with the request as sent, the
// stored answer and its 请求详情 — and nothing is sent again (no sidecar, no proxy).
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ipc = vi.hoisted(() => ({ calls: [] as string[], calls_by_id: new Map<string, unknown>() }))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    ipc.calls.push(cmd)
    if (cmd === 'ai_call_get') return ipc.calls_by_id.get(String(args.id)) ?? null
    if (cmd === 'list_installed_packages') return []
    if (cmd === 'db_list_app_values') return {}
    if (cmd.startsWith('db_list_')) return []
    if (cmd.startsWith('db_count_')) return 0
    return null
  }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))

import { noticesNow, dismissNotice } from '../components/page/noticeStore'
import { openLink, openTarget, resetOpenTargets } from '../openLink'
import { ClientPage } from './ClientPage'

const WIRE = { method: 'POST', url: 'http://qat.example:9090/player.v1.Player/GetProfile', request: [{ name: 'authorization', value: 'Bearer env-token-full' }, { name: 'x-penguin-id', value: 'penguin-7' }], response: [{ name: 'content-type', value: 'application/grpc' }], trailers: [{ name: 'grpc-status', value: '0' }] }
const GRPC_CALL = {
  id: 'call-grpc-1', at: 1_700_000_000_000, kind: 'client', client: 'claude-code 1.0',
  record: {
    protocol: 'grpc', environment: { site: 'CP', name: 'QAT' },
    input: { url: 'http://qat.example:9090', servicePath: '/player.v1.Player/GetProfile', body: '{"playerId":"p-1"}', metadata: { authorization: 'Bearer env-token-full', 'x-penguin-id': 'penguin-7' } },
    output: { code: 0, stdout: JSON.stringify({ statusCode: 0, body: { nickname: 'Ann', level: 12 }, headers: { 'content-type': 'application/grpc' }, wire: WIRE }), stderr: '' },
    view: { packageName: '@snsoft/player-grpc', recordedBy: 'call_method' },
  },
}
const SEND_COMMANDS = ['node_sidecar_run', 'http_proxy', 'client_http_call', 'rest_send_request', 'client_call']

beforeEach(() => {
  ipc.calls.length = 0
  ipc.calls_by_id.clear()
  ipc.calls_by_id.set(GRPC_CALL.id, GRPC_CALL)
  resetOpenTargets()
  dismissNotice()
})

describe('a Client call the AI made, opened from a link', () => {
  it('opens a new tab with the request as sent, the stored answer and 请求详情, and sends nothing', async () => {
    render(<ClientPage />)
    await waitFor(() => expect(screen.getAllByText('Penguin loaded. Pick a package and a method.').length).toBeGreaterThan(0))
    act(() => { expect(openLink('penguin://open/client?call=call-grpc-1')).toBe(true) })
    // The stored answer, parsed as a live call's would be.
    const response = await screen.findByLabelText('Response body')
    await waitFor(() => expect(response.textContent).toContain('"nickname": "Ann"'))
    expect(screen.getAllByText('GetProfile').length).toBeGreaterThan(0)
    expect(screen.getByDisplayValue('Bearer env-token-full')).toBeTruthy()
    // 请求详情 shows the headers as sent, in full.
    fireEvent.click(screen.getByTestId('client-wire-open'))
    const rows = screen.getAllByTestId('client-wire-header').map((row) => row.textContent)
    expect(rows).toEqual([expect.stringContaining('Bearer env-token-full'), expect.stringContaining('penguin-7')])
    expect(within(screen.getByRole('dialog')).getAllByText(/GetProfile/).length).toBeGreaterThan(0)
    expect(ipc.calls.filter((cmd) => SEND_COMMANDS.includes(cmd))).toEqual([])
    expect(ipc.calls).toContain('ai_call_get')
  })

  it('a call Penguin no longer keeps is said in a toast, and no tab opens', async () => {
    render(<ClientPage />)
    await waitFor(() => expect(screen.getAllByText('Penguin loaded. Pick a package and a method.').length).toBeGreaterThan(0))
    act(() => openTarget({ module: 'client', call: 'gone-1' }))
    await waitFor(() => expect(noticesNow().some((notice) => notice.tone === 'error' && notice.text.includes('no longer kept'))).toBe(true))
    expect(screen.queryByLabelText('Response body')).toBeNull()
    expect(ipc.calls.filter((cmd) => SEND_COMMANDS.includes(cmd))).toEqual([])
  })
})
