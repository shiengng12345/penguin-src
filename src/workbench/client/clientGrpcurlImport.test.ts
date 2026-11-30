import { describe, expect, it } from 'vitest'
import type { ClientRequestDefinition } from './clientApi'
import { grpcurlCommand } from './clientDiagnostics'
import { applyCurl, parseCommand, parseGrpcurl } from './clientImportDoc'

const tab: ClientRequestDefinition = {
  protocol: 'grpc-web',
  package: { name: '@snsoft/x-grpc-web', version: '1.0.0' },
  url: 'https://old.example',
  metadata: [{ key: 'old', value: 'v', enabled: true }],
  body: '{}',
}

describe('parseGrpcurl', () => {
  it('reads target, method, headers and body; -plaintext is http', () => {
    const parsed = parseGrpcurl(`grpcurl -plaintext -H 'authorization: Bearer {{ TOKEN }}' -H "x-a: b" -d '{"id":1}' 10.0.0.1:50051 player.v1.Player/Get`)
    expect(parsed).toEqual({
      url: 'http://10.0.0.1:50051/player.v1.Player/Get',
      method: 'POST',
      headers: { authorization: 'Bearer {{ TOKEN }}', 'x-a': 'b' },
      body: '{\n  "id": 1\n}',
      suggestedEnvName: null,
      protocol: 'grpc',
    })
  })

  it('is https without -plaintext, takes the dotted method form, flags with values and = forms', () => {
    const parsed = parseGrpcurl([
      'grpcurl -insecure -import-path ./protos -proto a.proto -max-time=5 \\',
      '  --rpc-header=x-b:c -authority host -v \\',
      '  api.staging.example:443 pkg.Svc.Do',
    ].join('\n'))
    expect(parsed?.url).toBe('https://api.staging.example:443/pkg.Svc/Do')
    expect(parsed?.headers).toEqual({ 'x-b': 'c' })
    expect(parsed?.body).toBe('')
    expect(parsed?.suggestedEnvName).toBe('STAGING')
  })

  it('refuses what is not one call', () => {
    for (const text of [
      'curl https://a.example',
      'grpcurl -plaintext localhost:50051 list',
      'grpcurl -plaintext localhost:50051 describe pkg.Svc',
      'grpcurl -plaintext localhost:50051',
      'grpcurl -unix grpc.sock pkg.Svc/Do',
      'grpcurl -plaintext localhost:50051 NoService',
      'grpcurl -d @ localhost:50051 pkg.Svc/Do extra',
    ]) expect(parseGrpcurl(text), text).toBeNull()
  })

  it('drops the signing placeholders our own export writes', () => {
    const exported = grpcurlCommand({
      protocol: 'GRPC',
      hmac_enabled: true,
      request: { url: 'http://localhost:50051', service_path: '/pkg/pkg.Svc/Do', body: '{"a":"it\'s"}', metadata: [{ key: 'x-a', value: 'b' }] },
    })!
    const parsed = parseGrpcurl(exported)!
    expect(parsed.headers).toEqual({ 'x-a': 'b' })
    expect(JSON.parse(parsed.body)).toEqual({ a: "it's" })
    expect(parsed.url).toBe('http://localhost:50051/pkg/pkg.Svc/Do')
  })

  it('becomes a clean native gRPC tab', () => {
    const parsed = parseGrpcurl(`grpcurl -plaintext -H 'x-a: b' -d '{}' localhost:50051 pkg.Svc/Do`)!
    expect(applyCurl(tab, parsed)).toMatchObject({
      protocol: 'grpc',
      url: 'http://localhost:50051',
      service_path: '/pkg.Svc/Do',
      metadata: [{ key: 'x-a', value: 'b', enabled: true }],
      package: { name: '', version: '' },
    })
    expect(applyCurl(tab, parsed).transport).toBeUndefined()
  })
})

describe('parseCommand', () => {
  it('takes either command', () => {
    expect(parseCommand(`  grpcurl -plaintext localhost:1 a.B/C`)?.protocol).toBe('grpc')
    expect(parseCommand(`curl -X POST 'http://localhost:1/a.B/C' -d '{}'`)?.protocol).toBeUndefined()
    expect(parseCommand('wget x')).toBeNull()
  })
})
