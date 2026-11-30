// 请求详情: every header the call sent (each marked with who added it) and got back, in full, filtered, raw and copied.
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : null)) }))

import type { ClientCallRecord } from './clientApi'
import { ClientWireDialog, headerSource } from './ClientWireDialog'

const RESULT: ClientCallRecord = {
  call_id: 'c1', protocol: 'GRPC', package_name: '@fixture/demo', package_version: '1.0.0', target_url: 'http://127.0.0.1:9/demo.Demo/Go', operation: '/demo.Demo/Go',
  request: { metadata: [{ key: 'authorization', value: 'Bearer typed-token' }, { key: 'platform-id', value: '8' }] },
  outcome: 'FAILED', status: 'gRPC 7', status_code: 7, error: 'denied', body: '{}', body_truncated: false, headers: {}, duration_ms: 369, created_at_ms: 1_700_000_000_000,
  sent_identity_headers: { requestId: 'penguin-1', 'x-penguin-id': 'penguin-1', reqId: 'penguin-1', source: { requestId: 'auto', 'x-penguin-id': 'auto', reqId: 'auto' } },
  hmac_enabled: true, signed: true,
  wire: {
    method: 'POST', url: 'http://127.0.0.1:9/demo.Demo/Go',
    request: [
      { name: ':path', value: '/demo.Demo/Go' },
      { name: 'content-type', value: 'application/grpc' },
      { name: 'authorization', value: 'Bearer typed-token' },
      { name: 'platform-id', value: '8' },
      { name: 'x-penguin-id', value: 'penguin-1' },
      { name: 'x-hmac-signature', value: '2f9c0da81e' },
    ],
    response: [{ name: 'x-envoy-upstream-service-time', value: '12' }],
    trailers: [{ name: 'grpc-status', value: '7' }, { name: 'grpc-message', value: 'permission denied' }],
  },
}

describe('请求详情', () => {
  it('marks who added each request header: yours, a default unchanged, signing, Penguin, the transport', () => {
    const defaults = [{ key: 'platform-id', value: '8' }]
    const source = (name: string) => headerSource(RESULT.wire!.request.find((h) => h.name === name)!, RESULT, defaults)
    expect(['authorization', 'platform-id', 'x-penguin-id', 'x-hmac-signature', 'content-type', ':path'].map(source)).toEqual(['you', 'default', 'auto', 'signing', 'transport', 'transport'])
    // A default changed by hand is yours.
    expect(headerSource({ name: 'platform-id', value: '8' }, RESULT, [{ key: 'platform-id', value: '9' }])).toBe('you')
  })

  it('shows every header in full, the response headers and trailers, a filter, raw text and copy', () => {
    const copy = vi.fn()
    render(<ClientWireDialog result={RESULT} onClose={() => undefined} onCopy={copy} />)
    const rows = () => screen.getAllByTestId('client-wire-header').map((row) => row.textContent)
    expect(rows()).toHaveLength(6)
    expect(rows()[2]).toContain('Bearer typed-token')
    expect(screen.getByTestId('client-wire-tab-request').textContent).toContain('(6)')
    fireEvent.change(screen.getByTestId('client-wire-filter'), { target: { value: 'hmac' } })
    expect(rows()).toEqual([expect.stringContaining('x-hmac-signature2f9c0da81e')])
    fireEvent.click(screen.getByTestId('client-wire-raw'))
    expect(screen.getByTestId('client-wire-raw-text').textContent).toBe('x-hmac-signature: 2f9c0da81e')
    fireEvent.click(screen.getByTestId('client-wire-copy'))
    expect(copy).toHaveBeenCalledWith('x-hmac-signature: 2f9c0da81e', expect.any(String))
    fireEvent.click(screen.getByTestId('client-wire-tab-trailers'))
    fireEvent.change(screen.getByTestId('client-wire-filter'), { target: { value: '' } })
    expect(screen.getByTestId('client-wire-raw-text').textContent).toBe('grpc-status: 7\ngrpc-message: permission denied')
    fireEvent.click(screen.getByTestId('client-wire-tab-overview'))
    expect(within(screen.getByTestId('client-wire-overview')).getByText('369ms')).toBeTruthy()
  })

  it('an older record without headers says so', () => {
    render(<ClientWireDialog result={{ ...RESULT, wire: undefined }} onClose={() => undefined} onCopy={() => undefined} />)
    expect(screen.getByTestId('client-wire-none')).toBeTruthy()
    expect(screen.queryByTestId('client-wire-tab-request')).toBeNull()
  })
})
