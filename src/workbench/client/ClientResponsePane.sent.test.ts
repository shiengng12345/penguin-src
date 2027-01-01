import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import type { ClientCallRecord } from './clientApi'
import { ClientResponsePane } from './ClientResponsePane'

const noop = () => undefined
const record: ClientCallRecord = {
  call_id: 'c', protocol: 'GRPC_WEB', package_name: 'p', package_version: '1', target_url: 'http://t', operation: 'S/M', request: {},
  outcome: 'COMPLETED', status: 'OK', status_code: 0, error: null, body: '{}', body_truncated: false,
  headers: { 'x-penguin-http-status': '200', requestId: 'target-echo' }, duration_ms: 3, created_at_ms: 1,
}
const sent = { requestId: 'penguin-0190-x', 'x-penguin-id': 'penguin-0190-x', reqId: 'penguin-0190-x', source: { requestId: 'auto', 'x-penguin-id': 'auto', reqId: 'auto' } } as const
const pane = (result: ClientCallRecord) => renderToStaticMarkup(createElement(ClientResponsePane, { result, calling: false, onCopy: noop, onDiagnostics: noop }))

describe('ClientResponsePane "Sent" group', () => {
  it('shows what was sent, labelled, apart from the target response headers', () => {
    const markup = pane({ ...record, sent_identity_headers: sent })
    expect(markup).toContain('data-testid="client-sent-identity"')
    expect(markup).toContain('Sent')
    const group = markup.slice(markup.indexOf('data-testid="client-sent-identity"'))
    expect(group).toContain('>penguin-0190-x<')
    expect(group).toContain('>auto<')
    // One id under three names is one row, all three names in its tooltip.
    expect(group).toContain('title="requestId, x-penguin-id, reqId">requestId:<')
    for (const name of ['x-penguin-id', 'reqId']) expect(group).not.toContain(`>${name}:<`)
    // The target's own headers stay in their own list, untouched.
    const response = markup.slice(markup.indexOf('aria-label="Response headers"'), markup.indexOf('data-testid="client-sent-identity"'))
    expect(response).toContain('x-penguin-http-status')
    expect(response).not.toContain('penguin-0190-x')
  })

  it('keeps a row for each value, and for an own value beside an added one', () => {
    const other = pane({ ...record, sent_identity_headers: { ...sent, reqId: 'mine' } })
    expect(other).toContain('title="requestId, x-penguin-id">requestId:<')
    expect(other).toContain('>reqId:<')
    expect(pane({ ...record, sent_identity_headers: { ...sent, source: { ...sent.source, reqId: 'user' } } })).toContain('>reqId:<')
  })

  it('shows nothing for a malformed field (one parser: parseSentIdentityHeaders)', () => {
    expect(pane({ ...record, sent_identity_headers: { 'x-penguin-id': 1 } as never })).not.toContain('client-sent-identity')
  })

  it('shows nothing extra without the field, and the group alone when the target sent no headers', () => {
    expect(pane(record)).not.toContain('client-sent-identity')
    const alone = pane({ ...record, headers: {}, sent_identity_headers: sent })
    expect(alone).toContain('client-sent-identity')
    expect(alone).not.toContain('aria-label="Response headers"')
  })
})

describe('no page-side identity headers', () => {
  it('the page sends the rows as the user wrote them (the call adds x-penguin-id)', () => {
    const source = readFileSync('src/workbench/client/ClientPage.tsx', 'utf8')
    expect(source).not.toMatch(/requestIds|withRequestHeaders|generatePenguinRequestId/)
    expect(source).toContain('clientApi.execute({ ...input, call_id: callId })')
  })
})
