import { describe, expect, it } from 'vitest'

import { summarizeGrpcStatusResponse } from './clientGrpcStatus'

const ok = { status: 'OK', status_code: 200, headers: {}, error: null }

describe('the gRPC status chip', () => {
  it('trusts a successful RPC over a business `code` in the body', () => {
    expect(summarizeGrpcStatusResponse({ ...ok, body: '{"code":7,"message":"business"}' })).toBeNull()
    expect(summarizeGrpcStatusResponse({ ...ok, body: '{"code":200}' })).toBeNull()
  })

  it('uses grpc-status first, then the RPC status, and the body only when the RPC failed', () => {
    expect(summarizeGrpcStatusResponse({ ...ok, headers: { 'grpc-status': '5' }, body: '' })?.code).toBe(5)
    expect(summarizeGrpcStatusResponse({ status: 'gRPC 12', status_code: 0, headers: {}, body: '', error: 'unimplemented' })?.code).toBe(12)
    expect(summarizeGrpcStatusResponse({ status: 'ERROR', status_code: 0, headers: {}, body: '{"code":14}', error: 'unavailable' })?.code).toBe(14)
    // A failed RPC whose body `code` is not a gRPC code shows no gRPC status.
    expect(summarizeGrpcStatusResponse({ status: 'ERROR', status_code: 0, headers: {}, body: '{"code":200}', error: 'boom' })).toBeNull()
  })

  it('reads a Connect result like any other: an OK shows none, an error its code and message', () => {
    expect(summarizeGrpcStatusResponse({ ...ok, headers: { 'x-penguin-protocol': 'connect+proto' }, body: '{"text":"x"}' })).toBeNull()
    const failed = summarizeGrpcStatusResponse({ status: 'gRPC 5', status_code: 404, headers: { 'grpc-status': '5', 'grpc-message': 'no such thing' }, body: '{"code":5,"message":"no such thing"}', error: 'no such thing' })
    expect(failed).toMatchObject({ code: 5, name: 'NOT_FOUND', message: 'no such thing' })
  })
})
