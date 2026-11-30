// A stored AI call as a tab, per protocol: gRPC-Web's request from the proxy record and the decoded answer
// call_method added; the JS-SDK's from its sidecar input and stdout.
import { describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }))

import { aiCallTab } from './clientAiCall'

describe('aiCallTab', () => {
  it('gRPC-Web: the proxy request split into address and path, the decoded answer, the headers as 请求详情', async () => {
    const tab = await aiCallTab({
      id: 'c1', at: 5, kind: 'client', client: 'ai',
      record: {
        protocol: 'grpc-web', environment: { site: 'CP', name: 'UAT' },
        request: { url: 'https://uat.example/player.v1.Player/Get', method: 'POST', headers: { authorization: 'Bearer t-1' }, bodyBase64: 'AAAA' },
        answer: { status: 200, headers: { 'grpc-status': '0' }, body: '', body_base64: '', error: null },
        view: { servicePath: '/player.v1.Player/Get', body: '{"id":1}', packageName: '@snsoft/player-grpc-web', response: { status: 'OK', statusCode: 0, body: '{"ok":true}', headers: {}, duration: 9 } },
      },
    })
    expect(tab.environmentId).toBe('CP/UAT')
    expect(tab.definition).toMatchObject({ protocol: 'grpc-web', url: 'https://uat.example', service_path: '/player.v1.Player/Get', body: '{"id":1}', package: { name: '@snsoft/player-grpc-web' } })
    expect(tab.definition.metadata).toEqual([{ key: 'authorization', value: 'Bearer t-1', enabled: true }])
    expect(tab.result).toMatchObject({ outcome: 'COMPLETED', status: 'OK', body: '{"ok":true}', protocol: 'GRPC_WEB' })
    expect(tab.result.wire?.request).toEqual([{ name: 'authorization', value: 'Bearer t-1' }])
    expect(tab.result.wire?.response).toEqual([{ name: 'grpc-status', value: '0' }])
  })

  it('JS-SDK: service and method from the input, the answer through the SDK parser; a failed sidecar is a failed call', async () => {
    const tab = await aiCallTab({
      id: 'c2', at: 5, kind: 'client', client: 'ai',
      record: { protocol: 'sdk', environment: null, input: { url: 'https://sdk.example', serviceName: 'Wallet', methodName: 'balance', body: '{}', metadata: [{ key: 'token', value: 'x', enabled: true }] }, output: { code: 0, stdout: 'log line\n{"statusCode":200,"body":"{\\"amount\\":3}","headers":{}}', stderr: '' } },
    })
    expect(tab.definition).toMatchObject({ service_name: 'Wallet', method_name: 'balance' })
    expect(tab.result).toMatchObject({ operation: 'Wallet.balance', outcome: 'COMPLETED', body: '{"amount":3}' })
    const failed = await aiCallTab({ id: 'c3', at: 5, kind: 'client', client: 'ai', record: { protocol: 'grpc', input: { url: 'u', servicePath: '/a.B/C' }, output: { error: 'spawn failed' } } })
    expect(failed.result).toMatchObject({ outcome: 'FAILED', error: 'spawn failed' })
  })
})
