import { describe, expect, it } from 'vitest'

import { computeServicePath, describeStatuses, type ClientCallRecord } from './clientApi'

describe('computeServicePath', () => {
  // Same cases as Penguin's service-path contract (@penguin/core computeServicePath).
  it('lowercases only the gateway prefix', () => {
    expect(computeServicePath('CMS.FrontendService.GetBanner')).toBe('/cms/CMS.FrontendService/GetBanner')
    expect(computeServicePath('demo.Demo.Go')).toBe('/demo/demo.Demo/Go')
  })
})

describe('describeStatuses', () => {
  const base: ClientCallRecord = {
    call_id: 'c', protocol: 'GRPC', package_name: 'p', package_version: '1.0.0', target_url: 'http://x',
    operation: '/demo/demo.Demo/Go', request: {}, outcome: 'COMPLETED', status: 'OK', status_code: 0, error: null,
    body: '{}', body_truncated: false, headers: {}, duration_ms: 3, created_at_ms: 0,
  }

  it('separates transport, RPC and business status', () => {
    expect(describeStatuses(base)).toEqual({ transport: 'COMPLETED', rpc: 'OK (0)', business: '—' })
    expect(describeStatuses({ ...base, status: 'gRPC 5', status_code: 5 })).toMatchObject({ rpc: 'gRPC 5' })
    const sdk = { ...base, protocol: 'SDK', status: 'SDK 404', status_code: 404, body: JSON.stringify({ baseResponse: { status: 'STATUS_PLAYER_NOT_FOUND' } }) }
    expect(describeStatuses(sdk)).toEqual({ transport: 'COMPLETED', rpc: '—', business: 'STATUS_PLAYER_NOT_FOUND' })
    expect(describeStatuses({ ...base, outcome: 'TIMED_OUT', status: 'TIMEOUT' })).toEqual({ transport: 'TIMED_OUT', rpc: '—', business: '—' })
  })
})
