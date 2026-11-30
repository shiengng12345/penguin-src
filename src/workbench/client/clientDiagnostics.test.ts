import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { setLanguage } from '../lib/i18n'
import type { ClientCallRecord } from './clientApi'
import { diagnosticsReport, grpcurlCommand, mcpCall, shellQuote } from './clientDiagnostics'

const record: ClientCallRecord = {
  call_id: 'c1', protocol: 'GRPC', package_name: '@snsoft/CMS-grpc', package_version: '8.1.0', target_url: 'http://svc:9000',
  operation: '/cms/CMS.S/M',
  request: {
    url: 'http://svc:9000', service_path: '/cms/CMS.S/M', body: '{"a":"it\'s"}',
    metadata: [{ key: 'x-api-key', value: 'k1' }, { key: 'authorization', value: 'Bearer typed' }, { key: 'x-penguin-id', value: 'penguin-c1' }],
  },
  outcome: 'COMPLETED', status: 'OK', status_code: 0, error: null, body: '{"ok":true}', body_truncated: false,
  headers: { 'content-type': 'application/grpc' }, duration_ms: 7, created_at_ms: 1,
}

describe('diagnostics from the open tab (no call history)', () => {
  beforeEach(() => setLanguage('zh'))

  it('reports only the whitelist, in Chinese', () => {
    const report = diagnosticsReport(record)
    expect(report).toBe([
      'Penguin 调用诊断',
      '接口：/cms/CMS.S/M',
      '结果：COMPLETED · OK (0)',
      '耗时：7 ms',
      '发送时间：1970-01-01T00:00:00.001Z',
      '为保护敏感信息，未包含请求头、请求体、响应内容、错误原文和地址。',
    ].join('\n'))
  })

  it('builds grpcurl for native gRPC only', () => {
    expect(grpcurlCommand(record)).toBe(
      `grpcurl -plaintext -H 'x-api-key: k1' -H 'authorization: Bearer typed' -d '{"a":"it'\\''s"}' 'svc:9000' 'cms/CMS.S/M'`,
    )
    expect(grpcurlCommand({ ...record, protocol: 'SDK' })).toBeNull()
    expect(grpcurlCommand({ ...record, request: { ...record.request, url: 'https://svc' } })).toContain(" 'svc:443' ")
  })

  it('quotes for the shell', () => {
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`)
  })

  it('offers the same call through Penguin\'s MCP call_method, on the tab\'s environment by name', () => {
    const definition = {
      protocol: 'grpc' as const, package: { name: '@snsoft/cms-grpc', version: '8.1.0' }, url: '{{ GRPC_URL }}', service_path: '/cms/cms.S/M', method_full_name: 'cms.S.M',
      body: '{"id":18446744073709551615}', metadata: [{ key: 'x-env-tag', value: '{{ TAG }}', enabled: true }, { key: 'Authorization', value: '', enabled: false }],
    }
    expect(mcpCall(definition, 'QAT')).toEqual({
      tool: 'call_method',
      arguments: { protocol: 'grpc', environmentName: 'QAT', packageName: '@snsoft/cms-grpc', serviceName: 'cms.S', methodName: 'M', servicePath: '/cms/cms.S/M', body: '{"id":18446744073709551615}', headers: { 'x-env-tag': '{{ TAG }}' } },
    })
    // No environment chosen: the address as written.
    expect(mcpCall({ ...definition, metadata: [] }, null).arguments).toMatchObject({ url: '{{ GRPC_URL }}' })
    expect(mcpCall({ ...definition, protocol: 'sdk', service_name: 'Player', method_name: 'get', service_path: undefined, method_full_name: undefined }, 'QAT').arguments).toMatchObject({ protocol: 'sdk', serviceName: 'Player', methodName: 'get' })
    // A signed request says so, and MCP refuses it (signing is app-local), never sending it unsigned.
    const signed = mcpCall({ ...definition, hmac_enabled: true, metadata: [{ key: 'x-hmac-signature', value: 'v1:typed', enabled: true }] }, 'QAT').arguments
    expect(signed).toMatchObject({ hmac: true })
    expect(signed.headers).toBeUndefined()
    expect(mcpCall(definition, 'QAT').arguments.hmac).toBeUndefined()
  })
})

describe('the copied report leaks nothing (safe diagnostics)', () => {
  beforeEach(() => setLanguage('zh'))
  afterEach(() => setLanguage('zh'))

  const leaky: ClientCallRecord = {
    ...record,
    target_url: 'https://api.example.test/v1/login?token=url-secret-1',
    operation: '/auth/Auth/Login?session=op-secret-2',
    request: {
      url: 'https://api.example.test/v1/login?token=url-secret-1', service_path: '/auth/Auth/Login',
      body: '{"name":"陈小明","phone":"+60123456789","idCard":"880101-14-5566","email":"ming@example.test"}',
      metadata: [
        { key: 'Authorization', value: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret-token' },
        { key: 'x-hmac-signature', value: 'v1:sig-abcdef123456' },
        { key: 'requestId', value: 'typed-req-778899' },
        { key: 'x-penguin-id', value: 'typed-req-778899' },
      ],
    },
    outcome: 'FAILED', status: 'UNAUTHENTICATED', status_code: 16,
    error: 'invalid token Bearer eyJhbGciOiJIUzI1NiJ9.secret-token for 陈小明',
    body: '{"player":{"name":"陈小明","phone":"+60123456789"}}',
    headers: { 'set-cookie': 'sid=cookie-secret-3', 'x-hmac-signature': 'v1:resp-sig-998877' },
    sent_identity_headers: {
      requestId: 'typed-req-778899', 'x-penguin-id': 'typed-req-778899', reqId: null,
      source: { requestId: 'user', 'x-penguin-id': 'user', reqId: 'user' },
    },
    hmac_enabled: true, signed: true,
  }
  const secrets = ['Bearer', 'eyJhbGciOiJIUzI1NiJ9', 'secret-token', 'sig-abcdef123456', 'resp-sig-998877', 'typed-req-778899', '陈小明', '+60123456789',
    '880101-14-5566', 'ming@example.test', 'cookie-secret-3', 'url-secret-1', 'op-secret-2', 'api.example.test', 'invalid token', 'Authorization', 'x-hmac-signature', 'set-cookie']

  it('leaves out headers, bodies, raw error text, URLs and a hand-typed id, in both languages', () => {
    for (const language of ['zh', 'en'] as const) {
      setLanguage(language)
      const report = diagnosticsReport(leaky, { site: 'MY', environment: 'QAT' })
      for (const secret of secrets) expect(report, `${language}: ${secret}`).not.toContain(secret)
      expect(report).toContain('/auth/Auth/Login')
      expect(report).toContain('UNAUTHENTICATED (16)')
    }
  })

  it('names the request id only when Penguin generated it', () => {
    const auto = diagnosticsReport({
      ...leaky,
      sent_identity_headers: { requestId: 'pg-auto-1', 'x-penguin-id': 'pg-auto-1', reqId: 'pg-auto-1', source: { requestId: 'auto', 'x-penguin-id': 'auto', reqId: 'auto' } },
    })
    expect(auto).toContain('请求 ID（Penguin 生成）：pg-auto-1')
    // Malformed or missing: nothing.
    expect(diagnosticsReport({ ...leaky, sent_identity_headers: { bogus: true } as never })).not.toContain('请求 ID')
    expect(diagnosticsReport(record)).not.toContain('请求 ID')
  })

  it('names site × environment only when the caller vouches for it', () => {
    expect(diagnosticsReport(leaky, { site: '马来西亚', environment: 'QAT' })).toContain('站点 × 环境：马来西亚 × QAT')
    expect(diagnosticsReport(leaky, null)).not.toContain('站点')
    expect(diagnosticsReport(leaky)).not.toContain('站点')
  })
})

// The reference shots' own records (diagnostics-dialog: the success record with `request: {}`; diagnostics-grpcurl: the
// signed native record). Given the same record, the dialog text is the reference's, line for line, so any pixel
// difference in those dialogs comes from the record, never from this code.
describe('the reference records give the reference text', () => {
  const base: ClientCallRecord = {
    call_id: '00000000-0000-4000-8000-000000000001', protocol: 'GRPC_WEB', package_name: '@snsoft/demo-grpc-web', package_version: '1.0.0',
    target_url: 'http://127.0.0.1:8080', operation: '/demo/demo.Auth/SendSmsCode', request: {}, outcome: 'COMPLETED', status: 'OK', status_code: 0,
    error: null, body: '{"data":{"playerId":"p-1"}}', body_truncated: false, headers: { 'content-type': 'application/grpc-web+proto', 'grpc-status': '0' },
    duration_ms: 42, created_at_ms: 1,
  }

  it('diagnostics report', () => {
    setLanguage('en')
    try {
      expect(diagnosticsReport(base)).toBe([
        'Penguin call diagnostics',
        'Operation: /demo/demo.Auth/SendSmsCode',
        'Result: COMPLETED · OK (0)',
        'Duration: 42 ms',
        'Sent at: 1970-01-01T00:00:00.001Z',
        'Headers, request and response bodies, raw error text and addresses are left out to protect sensitive data.',
      ].join('\n'))
    } finally {
      setLanguage('zh')
    }
  })

  it('grpcurl command', () => {
    const signed: ClientCallRecord = {
      ...base, protocol: 'GRPC', package_name: '@snsoft/demo-grpc', hmac_enabled: true, signed: true,
      request: { url: 'http://127.0.0.1:8081', service_path: '/demo/demo.Auth/SendSmsCode', metadata: [{ key: 'x-env-tag', value: 'qat', enabled: true }], body: '{"phone":"+60123456789"}' },
    }
    expect(grpcurlCommand(signed)).toBe(
      `grpcurl -plaintext -H 'x-env-tag: qat' -H 'x-requester-id: <service name>' -H 'x-hmac-timestamp: <generated at send>' -H 'x-hmac-signature: [REDACTED]' -d '{"phone":"+60123456789"}' '127.0.0.1:8081' 'demo/demo.Auth/SendSmsCode'`,
    )
  })
})
