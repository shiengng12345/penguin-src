import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import type { ClientCallRecord, ClientPinnedPackage, ClientService } from './clientApi'
import { setLanguage } from '../lib/i18n'
import { ClientStatusBar } from './ClientChrome'
import { compactHeaders, curlCommand, isErrorResult, responseBodyText, statusLabel } from './clientDesk'
import { ClientResponsePane, tokenizeJson } from './ClientResponsePane'
import { ClientSidebar, packageKey, shortPackageName } from './ClientSidebar'

const noop = () => undefined

describe('ClientStatusBar', () => {
  it('shows Online, Shortcuts, the message and the version', () => {
    const markup = renderToStaticMarkup(createElement(ClientStatusBar, { message: 'Penguin loaded.', error: false, onShortcuts: noop }))
    expect(markup).toContain('Online')
    expect(markup).toContain('Shortcuts')
    expect(markup).toContain('title="Keyboard shortcuts (⌘/)"')
    expect(markup).toContain('Penguin loaded.')
    expect(markup.replace(/<[^>]+>/g, '')).toContain('v0.1.0 · Penguin')
  })
})

describe('ClientSidebar', () => {
  const packages: ClientPinnedPackage[] = [
    { protocol: 'grpc-web', package: { name: '@snsoft/auth-grpc-web', version: '3.4.1-20261005145136' } },
    { protocol: 'grpc-web', package: { name: '@snsoft/admin-grpc-web', version: '2.1.0' } },
    { protocol: 'sdk', package: { name: '@snsoft/js-sdk', version: '1.0.0' } },
  ]
  const services: ClientService[] = [
    { name: 'AuthService', fullName: 'auth.v2.AuthService', methods: [{ name: 'Login', fullName: 'auth.v2.AuthService.Login', requestType: 'A', responseType: 'B', requestFields: [], responseFields: [] }] },
    { name: 'FrontendAuthService', fullName: 'auth.v2.FrontendAuthService', methods: [] },
  ]
  it('counts packages and services apart in the footer, in both languages', () => {
    const footer = (pkgs: typeof packages, list: ClientService[]) => renderToStaticMarkup(createElement(ClientSidebar, {
      protocol: 'grpc-web', packages: pkgs, services: { [packageKey(pkgs[0]!)]: list }, selectedPackage: null, selectedMethod: null,
      onAddPackage: noop, onExpandPackage: noop, onSelectMethod: noop,
    }))
    const grpcWeb = packages.filter((pkg) => pkg.protocol === 'grpc-web')
    try {
      expect(footer(grpcWeb.slice(0, 1), services.slice(0, 1))).toContain('1 package · 1 service<')
      expect(footer(grpcWeb.slice(0, 1), services)).toContain('1 package · 2 services<')
      expect(footer(grpcWeb, services.slice(0, 1))).toContain('2 packages · 1 service<')
      setLanguage('zh')
      expect(footer(grpcWeb.slice(0, 1), services.slice(0, 1))).toContain('1 个包 · 1 个服务<')
      expect(footer(grpcWeb, services)).toContain('2 个包 · 2 个服务<')
    } finally {
      setLanguage('en')
    }
  })

  it('lists the protocol’s packages with versions and counts, Packages tab only, and the footer', () => {
    const markup = renderToStaticMarkup(createElement(ClientSidebar, {
      protocol: 'grpc-web', packages, services: { [packageKey(packages[0]!)]: services }, selectedPackage: null, selectedMethod: null,
      onAddPackage: noop, onExpandPackage: noop, onSelectMethod: noop,
    }))
    expect(markup).toContain('gRPC-Web Packages')
    expect(markup).toContain('aria-label="Add package"')
    expect(markup).toContain('data-testid="client-package-count">2')
    expect(markup).not.toContain('Collections')
    // Sorted by name, scope dropped, version under the name.
    expect(markup.indexOf('admin-grpc-web')).toBeLessThan(markup.indexOf('auth-grpc-web'))
    expect(markup).toContain('v3.4.1-20261005145136')
    expect(markup).toContain('2 packages · 2 services')
    expect(markup).not.toContain('js-sdk')
    expect(shortPackageName('@snsoft/auth-grpc-web')).toBe('auth-grpc-web')
  })

  it('opens the selected method’s package and service and highlights the method', () => {
    const markup = renderToStaticMarkup(createElement(ClientSidebar, {
      protocol: 'grpc-web', packages, services: { [packageKey(packages[0]!)]: services }, selectedPackage: packageKey(packages[0]!), selectedMethod: 'auth.v2.AuthService.Login',
      onAddPackage: noop, onExpandPackage: noop, onSelectMethod: noop,
    }))
    // Effects do not run in a static render: the tree starts collapsed.
    expect(markup).toContain('aria-expanded="false"')
    expect(markup).toContain('data-selected="true"')
  })
})

const record: ClientCallRecord = {
  call_id: 'c1', protocol: 'GRPC_WEB', package_name: 'p', package_version: '1', target_url: 'http://x', operation: '/a/a.S/M', request: {},
  outcome: 'COMPLETED', status: 'OK', status_code: 200, error: null, body: '{"baseResponse":{"status":"INVALID_PARAM"}}', body_truncated: false,
  headers: { 'x-penguin-http-status': '200', 'x-penguin-http-version': 'HTTP/2.0', 'x-penguin-id': 'z', 'content-type': 'application/grpc-web+proto', date: 'now' },
  duration_ms: 9083, created_at_ms: 1,
}

describe('ClientResponsePane', () => {
  it('shows the status chip and duration, compact headers with “Show all headers (N)”, and the pretty body', () => {
    const markup = renderToStaticMarkup(createElement(ClientResponsePane, { result: record, calling: false, onCopy: noop, onDiagnostics: noop }))
    expect(markup).toMatch(/data-testid="client-status-chip"[^>]*>OK 200</)
    expect(markup.replace(/<[^>]+>/g, '')).toContain('9083ms')
    expect(markup).toContain('data-testid="client-duration"')
    expect(markup).toContain('Show all headers (5)')
    expect(markup).toContain('x-penguin-http-status:')
    expect(markup).not.toContain('content-type:')
    expect(markup.replace(/<[^>]+>/g, '')).toContain('&quot;status&quot;: &quot;INVALID_PARAM&quot;')
    expect(markup).toContain('aria-label="Find in response"')
    expect(markup).toContain('aria-label="Copy response"')
    expect(markup).toContain('aria-label="Diagnostics"')
    for (const id of ['client-transport-status', 'client-rpc-status', 'client-business-status']) expect(markup).toContain(`data-testid="${id}"`)
  })

  it('marks errors, and waits for a first response', () => {
    const failed = renderToStaticMarkup(createElement(ClientResponsePane, { result: { ...record, outcome: 'FAILED', status: 'UNAVAILABLE', status_code: 14, error: 'down' }, calling: false, onCopy: noop, onDiagnostics: noop }))
    expect(failed).toContain('data-error="true"')
    expect(failed).toContain('UNAVAILABLE 14')
    expect(failed).not.toContain('Copy diagnostics')
    const empty = renderToStaticMarkup(createElement(ClientResponsePane, { result: null, calling: false, onCopy: noop, onDiagnostics: noop }))
    expect(empty).toContain('Response will appear here')
    expect(empty).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it('shows a failed gRPC status: one chip, Error details, no chip row and no repeated error line', () => {
    // The owner's live case (2026-10-27): native gRPC 12 through an HTTP 404.
    const failed: ClientCallRecord = {
      ...record, protocol: 'GRPC', status: 'gRPC 12', status_code: 12, error: '12 UNIMPLEMENTED: Received HTTP status code 404',
      body: '{"code":12,"details":"Received HTTP status code 404","metadata":{}}', headers: { 'x-penguin-correlation': '{"call_id":"c1"}' },
    }
    const markup = renderToStaticMarkup(createElement(ClientResponsePane, { result: failed, calling: false, onCopy: noop, onDiagnostics: noop }))
    const text = markup.replace(/<[^>]+>/g, '')
    expect(markup).toMatch(/data-testid="client-status-chip"[^>]*>gRPC UNIMPLEMENTED \(12\)</)
    expect(text).not.toContain('gRPC 12 12')
    expect(markup).toContain('data-testid="client-error-details"')
    expect(text).toContain('The operation is not implemented')
    expect(text).not.toContain('12 UNIMPLEMENTED: Received HTTP status code 404')
    // Transport / RPC / business: in the chip's tooltip and description, not a visible row.
    expect(markup).toMatch(/title="Transport COMPLETED · RPC gRPC 12 · Business — \(only what the response says\)/)
    expect(markup).toMatch(/<dl id="client-call-details" class="sr-only"/)
    // The long correlation header waits behind "Show all headers (1)".
    expect(markup).toContain('Show all headers (1)')
    expect(markup).not.toContain('x-penguin-correlation:')
    // Body toolbar: find + Copy + ⋯ only (the raw view is in the menu).
    expect(markup).not.toContain('Decoded')
  })

  it('keeps an error-only answer readable and shows all headers with ours last', () => {
    expect(responseBodyText({ body: '', error: 'The sidecar did not answer', status: 'TIMEOUT', status_code: 0 })).toBe('{\n  "error": "The sidecar did not answer",\n  "status": "TIMEOUT"\n}')
    expect(responseBodyText({ body: '{"a":1}', error: 'x', status: 'OK', status_code: 200 })).toBe('{"a":1}')
    expect(compactHeaders({ 'x-penguin-correlation': '{}', 'x-penguin-id': 'p', date: 'd' }, true).map(([key]) => key)).toEqual(['x-penguin-id', 'date', 'x-penguin-correlation'])
  })

  it('colours the JSON body without changing a character (tokens join back to the text)', () => {
    for (const text of ['{\n  "a": [1, -2.5e3, true, null, "x\\"y"]\n}', 'not json at all {', '']) {
      expect(tokenizeJson(text).map((token) => token.text).join('')).toBe(text)
    }
    expect(tokenizeJson('{"k": "v"}').filter((token) => token.type === 'key').map((token) => token.text)).toEqual(['"k"'])
  })

  it('labels and splits', () => {
    expect(statusLabel({ status: 'OK', status_code: 200 })).toBe('OK 200')
    expect(statusLabel({ status: 'TIMEOUT', status_code: 0 })).toBe('TIMEOUT')
    expect(isErrorResult({ outcome: 'COMPLETED', status: 'OK', error: null })).toBe(false)
    expect(isErrorResult({ outcome: 'TIMED_OUT', status: 'TIMEOUT', error: 'x' })).toBe(true)
    expect(compactHeaders({ 'x-penguin-http-status': '200', 'x-penguin-http-version': 'HTTP/2.0', 'x-penguin-id': 'i', d: '4' }, false)).toHaveLength(3)
    expect(compactHeaders({ a: '1', b: '2', c: '3', d: '4' }, true)).toHaveLength(4)
  })
})

describe('Copy as cURL', () => {
  const definition = {
    protocol: 'grpc-web' as const, package: { name: 'p', version: '1' }, url: '{{URL}}/', service_path: '/auth/auth.v2.S/Login', body: '{\n  "a": 1\n}',
    metadata: [
      { key: 'x-env-tag', value: '{{TAG}}', enabled: true },
      { key: 'x-off', value: 'no', enabled: false },
      { key: 'x-missing', value: '{{NOPE}}', enabled: true },
      { key: 'Authorization', value: 'Bearer {{TAG}}', enabled: true },
    ],
  }
  it('posts to URL + path with the enabled, resolved headers and the minified body', () => {
    expect(curlCommand(definition, [{ key: 'URL', value: 'https://h' }, { key: 'TAG', value: 'qat' }])).toBe(
      `curl -X POST 'https://h/auth/auth.v2.S/Login' \\\n  -H 'Content-Type: application/json' \\\n  -H 'x-env-tag: qat' \\\n  -H 'Authorization: Bearer qat' \\\n  -d '{"a":1}'`,
    )
    expect(curlCommand({ ...definition, protocol: 'sdk' }, [])).toBeNull()
  })
  it('Connect carries the protocol-version header and the Connect path; gRPC-Web does not', () => {
    const connect = curlCommand({ ...definition, transport: 'connect', service_path: '/auth.v2.S/Login' }, [{ key: 'URL', value: 'https://h' }])!
    expect(connect).toContain("'https://h/auth.v2.S/Login'")
    expect(connect).toContain("-H 'Connect-Protocol-Version: 1'")
    expect(curlCommand(definition, [{ key: 'URL', value: 'https://h' }])).not.toContain('Connect-Protocol-Version')
    expect(curlCommand({ ...definition, protocol: 'grpc', transport: 'connect' }, [])).not.toContain('Connect-Protocol-Version')
  })
})
