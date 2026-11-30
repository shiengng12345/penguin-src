import { describe, expect, it } from 'vitest'
import type { ClientPinnedPackage, ClientRequestDefinition } from './clientApi'
import { missingPackage, readRequestFile, requestFileName, requestFileText, validExactVersion, validPackageName } from './clientRequestFile'

const definition: ClientRequestDefinition = {
  protocol: 'grpc',
  package: { name: '@snsoft/player-grpc', version: '1.4.2' },
  url: '{{ URL }}',
  service_path: '/player/player.v1.Player/Get',
  method_full_name: 'player.v1.Player.Get',
  body: '{"id": 1}',
  metadata: [
    { key: 'Authorization', value: 'Bearer eyJsecret', enabled: true },
    { key: 'authorization', value: 'Bearer {{ TOKEN }}', enabled: false },
    { key: 'X-Api-Key', value: 'k-123', enabled: true },
    { key: 'x-session-id', value: 'abc', enabled: true },
    { key: 'Cookie', value: 'a=b', enabled: true },
    { key: 'x-hmac-signature', value: '[REDACTED]', enabled: true },
    { key: 'x-env-tag', value: 'qat', enabled: true },
  ],
  variables: [{ key: 'TOKEN', value: 'my-own-secret' }],
  timeout_ms: 5000,
  hmac_enabled: true,
  signing_service: 'payment',
  signing_key: { variable: '{{ HMAC_KEY }}' },
}

describe('the request file', () => {
  it('empties a credential header that mixes a literal with a reference', () => {
    const text = requestFileText({ ...definition, metadata: [{ key: 'Cookie', value: 'session=real-secret; tenant={{ TENANT }}', enabled: true }] }, 'x')
    expect(text).not.toContain('real-secret')
    expect(JSON.parse(text).definition.metadata).toEqual([{ key: 'Cookie', value: '', enabled: true }])
  })

  it('empties every header name tab storage treats as a credential', () => {
    const metadata = ['api_key', 'x-api_key', 'x-private-key', 'X-Auth-Token'].map((key) => ({ key, value: 'literal-secret', enabled: true }))
    expect(requestFileText({ ...definition, metadata }, 'x')).not.toContain('literal-secret')
  })

  it('drops a password in the address and a signing key that is not a {{ NAME }} reference', () => {
    const text = requestFileText({ ...definition, url: 'https://svc:hunter2@player.example:443/x', signing_key: { variable: 'raw-key-bytes' } }, 'Get player')
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('raw-key-bytes')
    const file = JSON.parse(text)
    expect(file.definition.url).toBe('https://player.example:443/x')
    expect(JSON.parse(requestFileText({ ...definition, url: 'https://user:abc@still-secret@example.com/p?a=b@c' }, 'x')).definition.url).toBe('https://example.com/p?a=b@c')
    expect(file.definition.signing_key).toBeUndefined()
  })

  it('holds the request and its exact package, never own or secret values', () => {
    const text = requestFileText(definition, 'Get player')
    expect(text).not.toContain('my-own-secret')
    expect(text).not.toContain('eyJsecret')
    expect(text).not.toContain('k-123')
    expect(text).not.toContain('a=b')
    expect(text).not.toContain('[REDACTED]')
    const file = JSON.parse(text)
    expect(file.format).toBe('penguin-request')
    expect(file.version).toBe(1)
    expect(file.name).toBe('Get player')
    expect(file.definition.package).toEqual({ name: '@snsoft/player-grpc', version: '1.4.2' })
    expect(file.definition.variables).toBeUndefined()
    expect(file.definition.metadata).toEqual([
      { key: 'Authorization', value: '', enabled: true },
      { key: 'authorization', value: 'Bearer {{ TOKEN }}', enabled: false },
      { key: 'X-Api-Key', value: '', enabled: true },
      { key: 'x-session-id', value: '', enabled: true },
      { key: 'Cookie', value: '', enabled: true },
      { key: 'x-env-tag', value: 'qat', enabled: true },
    ])
    expect(file.definition.signing_key).toEqual({ variable: '{{ HMAC_KEY }}' })
  })

  it('reads back what it wrote', () => {
    const read = readRequestFile(requestFileText(definition, 'Get player'))
    expect(read.ok).toBe(true)
    if (!read.ok) return
    expect(read.name).toBe('Get player')
    expect(read.definition).toMatchObject({ protocol: 'grpc', package: definition.package, url: '{{ URL }}', body: '{"id": 1}', timeout_ms: 5000, hmac_enabled: true })
    expect(read.definition.variables).toEqual([])
  })

  it('is named after the request', () => {
    expect(requestFileName('Get player / v2')).toBe('Get-player-v2.penguin.json')
    expect(requestFileName('  ')).toBe('request.penguin.json')
  })
})

describe('reading a request file (untrusted input)', () => {
  const file = (patch: Record<string, unknown>, definitionPatch: Record<string, unknown> = {}) =>
    JSON.stringify({ ...JSON.parse(requestFileText(definition, 'x')), ...patch, definition: { ...JSON.parse(requestFileText(definition, 'x')).definition, ...definitionPatch } })

  it('refuses what is not our file', () => {
    expect(readRequestFile('not json')).toMatchObject({ ok: false, reason: 'notJson' })
    expect(readRequestFile('[]')).toMatchObject({ ok: false, reason: 'notRequestFile' })
    expect(readRequestFile(file({ format: 'other' }))).toMatchObject({ ok: false, reason: 'notRequestFile' })
    expect(readRequestFile(file({ version: 2 }))).toMatchObject({ ok: false, reason: 'notRequestFile' })
    expect(readRequestFile(' '.repeat(256 * 1024 + 1))).toMatchObject({ ok: false, reason: 'tooLarge' })
  })

  it('refuses a package that is not an exact name and version', () => {
    for (const pkg of [
      { name: '@snsoft/x', version: '^1.0.0' },
      { name: '@snsoft/x', version: 'latest' },
      { name: '@snsoft/x', version: '1.0' },
      { name: '@snsoft/x', version: 'file:../x' },
      { name: 'UPPER', version: '1.0.0' },
      { name: '@Scope/x', version: '1.0.0' },
      { name: '../x', version: '1.0.0' },
      { name: '', version: '1.0.0' },
      { name: '@snsoft/x', version: 1 },
      'x@1.0.0',
    ]) expect(readRequestFile(file({}, { package: pkg })), JSON.stringify(pkg)).toMatchObject({ ok: false, reason: 'invalid' })
  })

  it('refuses unknown or mistyped fields', () => {
    for (const patch of [
      { protocol: 'http' },
      { url: 'file:///etc/passwd' },
      { body: { id: 1 } },
      { metadata: [{ key: 'a', value: 1 }] },
      { metadata: 'a: b' },
      { timeout_ms: -1 },
      { transport: 'websocket' },
      { signing_key: { variable: '{{ K }}', value: 'raw' } },
      { connection_id: 'x' },
      { variables: [{ key: 'K', value: 'v' }] },
      { script: 'alert(1)' },
    ]) expect(readRequestFile(file({}, patch)), JSON.stringify(patch)).toMatchObject({ ok: false, reason: 'invalid' })
    expect(readRequestFile(file({ extra: true }))).toMatchObject({ ok: false, reason: 'invalid' })
  })

  it('takes an address that is a variable or http(s)', () => {
    expect(readRequestFile(file({}, { url: 'http://10.0.0.1:50051' })).ok).toBe(true)
    expect(readRequestFile(file({}, { url: '{{ URL }}/base' })).ok).toBe(true)
  })
})

describe('the package rules match ClientPackageRef::is_valid', () => {
  it('names', () => {
    for (const ok of ['x', 'a-b.c_d', '@snsoft/CMS-grpc', '@snsoft/offlineCasino-grpc-web']) expect(validPackageName(ok), ok).toBe(true)
    for (const bad of ['', '.x', '_x', 'X', '@snsoft', '@snsoft/', '@snsoft/a/b', '@Sn/x', 'a b', 'x'.repeat(215)]) expect(validPackageName(bad), bad).toBe(false)
  })
  it('versions', () => {
    for (const ok of ['1.0.0', '10.20.30', '1.0.0-feature.1', '1.0.0+build-7']) expect(validExactVersion(ok), ok).toBe(true)
    for (const bad of ['', '1', '1.0', '1.0.x', 'v1.0.0', '1.0.0 ', '^1.0.0', '1.0.0-a/b', '1'.repeat(65)]) expect(validExactVersion(bad), bad).toBe(false)
  })
})

describe('missingPackage', () => {
  const pkg = (name: string, version: string, protocol: ClientPinnedPackage['protocol'] = 'grpc'): ClientPinnedPackage => ({ protocol, package: { name, version } })

  it('is nothing when that exact version is installed', () => {
    expect(missingPackage(definition, [pkg('@snsoft/player-grpc', '1.4.2')])).toBeNull()
  })

  it('names the exact version, and the installed one it would switch', () => {
    expect(missingPackage(definition, [])).toEqual({ name: '@snsoft/player-grpc', version: '1.4.2', switchFrom: null })
    expect(missingPackage(definition, [pkg('@snsoft/player-grpc', '1.5.0'), pkg('@snsoft/other', '1.4.2')]))
      .toEqual({ name: '@snsoft/player-grpc', version: '1.4.2', switchFrom: { version: '1.5.0' } })
    // Another protocol's package of the same name is not the one it switches.
    expect(missingPackage(definition, [pkg('@snsoft/player-grpc', '1.0.0', 'grpc-web')]))
      .toEqual({ name: '@snsoft/player-grpc', version: '1.4.2', switchFrom: null })
  })

  it('is nothing for a request with no package yet', () => {
    expect(missingPackage({ ...definition, package: { name: '', version: '' } }, [])).toBeNull()
  })
})
