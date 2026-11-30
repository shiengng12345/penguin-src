import { callInput } from './clientRequest'
import { describe, expect, it } from 'vitest'

import type { ClientFieldInfo, ClientRequestDefinition } from './clientApi'
import { executionKey } from './clientTabs'
import {
  apiDefinition,
  isStreaming,
  fieldRows,
  generateDefaultJson,
  interpolate,
  isLoopbackUrl,
  validateBody,
  variableNames, addressMissing, addressValue, isAddressVariable, withAddress, EMPTY_BODY, bodyForEditor, followSelectedVersion, variableEmpty, DEFAULT_URL } from './clientAssist'

const fields: ClientFieldInfo[] = [
  { name: 'playerId', type: 'string', repeated: false, optional: false },
  { name: 'count', type: 'int64', repeated: false, optional: false },
  { name: 'ratio', type: 'double', repeated: false, optional: true },
  { name: 'active', type: 'bool', repeated: false, optional: true },
  { name: 'level', type: 'Level', repeated: false, optional: false, enumValues: ['LOW', 'HIGH'] },
  { name: 'tags', type: 'string', repeated: true, optional: false },
  {
    name: 'page',
    type: 'Page',
    repeated: false,
    optional: false,
    fields: [{ name: 'size', type: 'int32', repeated: false, optional: false }],
  },
]

describe('variables', () => {
  it('replaces case-insensitively and keeps unknown keys', () => {
    const variables = [{ key: 'URL', value: 'http://a:1' }, { key: 'tag', value: 'qat' }]
    expect(interpolate('{{url}}/x?t={{ TAG }}&m={{MISSING}}', variables)).toBe('http://a:1/x?t=qat&m={{MISSING}}')
    expect(variableNames('{{A}} {{ b }} {{a}}')).toEqual(['A', 'b'])
  })

  it('flags server-loopback targets', () => {
    for (const url of ['http://localhost:8080', 'http://127.0.0.1:1', 'http://[::1]:9', 'http://api.localhost']) {
      expect(isLoopbackUrl(url)).toBe(true)
    }
    expect(isLoopbackUrl('http://api.internal:8080')).toBe(false)
    expect(isLoopbackUrl('{{URL}}')).toBe(false)
  })
})

describe('parameter assistant', () => {
  it('lists fields and builds a default body', () => {
    expect(fieldRows(fields).map((row) => row.path)).toContain('page.size')
    expect(generateDefaultJson(fields)).toEqual({ playerId: '', count: 0, level: 'LOW', tags: [], page: { size: 0 } })
  })

  it('accepts a valid body with placeholders', () => {
    const body = '{"playerId":"{{PLAYER}}","count":"9007199254740993","level":"HIGH","tags":["x"],"page":{"size":{{SIZE}}}}'
    expect(validateBody(fields, body)).toEqual([])
  })

  it('reports type errors, enum names, unknown and missing fields', () => {
    const issues = validateBody(fields, '{"playerId":1,"count":1.5,"level":"MID","tags":"x","page":{"size":true},"extra":1,"active":"yes"}')
    const byPath = Object.fromEntries(issues.map((issue) => [issue.path, issue]))
    expect(byPath.playerId?.severity).toBe('error')
    expect(byPath.count?.message).toContain('integer')
    expect(byPath.level?.message).toContain('LOW, HIGH')
    expect(byPath.tags?.message).toBe('must be a list')
    expect(byPath['page.size']?.severity).toBe('error')
    expect(byPath.extra?.severity).toBe('warning')
    expect(byPath.active?.severity).toBe('error')
    expect(validateBody(fields, '{"count":0,"level":"LOW","tags":[],"page":{"size":1}}')[0]).toEqual({
      path: 'playerId',
      message: 'is missing (the default value will be sent)',
      severity: 'warning',
    })
    expect(validateBody(fields, '{"count": 12345678901234567890, "playerId":"", "level":"LOW","tags":[],"page":{"size":1}}')[0]?.message).toContain('2^53')
    expect(validateBody(fields, '{oops')[0]?.message).toContain('invalid JSON')
  })
})

describe('the assistant\'s checks', () => {
  const base = {
    protocol: 'sdk' as const,
    package: { name: '@snsoft/js-sdk', version: '1.0.0' },
    url: 'http://x',
    body: '{}',
    metadata: [{ key: 'Authorization', value: '', enabled: true, stripped: true }, { key: 'x-a', value: '1' }],
    variables: [{ key: 'TOKEN', value: '', stripped: true } as never],
  }

  it('sends no presentation-only fields to the API', () => {
    const clean = apiDefinition(base as never)
    expect(JSON.stringify(clean)).not.toContain('stripped')
    expect(clean.metadata[1]).toEqual({ key: 'x-a', value: '1' })
  })

  it('drops the connection id tabs stored long ago still carry', () => {
    expect(apiDefinition({ ...base, connection_id: 'conn-1' } as never)).not.toHaveProperty('connection_id')
  })

  it('treats streaming methods as unsupported', () => {
    expect(isStreaming({ requestStream: true })).toBe(true)
    expect(isStreaming({ responseStream: true })).toBe(true)
    expect(isStreaming({})).toBe(false)
  })

  it('accepts whole list / object placeholders', () => {
    expect(validateBody(fields, '{"playerId":"p","count":1,"level":"LOW","tags":{{TAGS}},"page":{{PAGE}}}')).toEqual([])
  })
})

describe('an empty body', () => {
  it('shows on three lines and goes out as {} for every protocol', () => {
    expect(EMPTY_BODY).toBe('{\n  \n}')
    expect(JSON.parse(EMPTY_BODY)).toEqual({})
    for (const protocol of ['grpc', 'grpc-web', 'sdk'] as const) {
      expect(apiDefinition({ protocol, package: { name: '', version: '' }, url: 'http://x', body: EMPTY_BODY, metadata: [], timeout_ms: 1 }).body).toBe('{}')
    }
  })

  it('takes over only a body of exactly {}', () => {
    expect(bodyForEditor('{}')).toBe(EMPTY_BODY)
    for (const body of ['{ }', '{"a":1}', '', '{\n}']) expect(bodyForEditor(body)).toBe(body)
  })
})

describe('addresses', () => {
  it('resolves a variable the same with any inner spaces', () => {
    for (const url of ['{{URL}}', '{{ URL }}', '{{   URL   }}', '{{\tURL }}', '{{ url }}']) {
      expect(interpolate(url, [{ key: 'URL', value: 'https://x.example.com' }])).toBe('https://x.example.com')
    }
    expect(variableNames('{{ A }}/{{A}}/{{  B  }}')).toEqual(['A', 'B'])
  })

  it('sends the address as written, whatever the protocol', () => {
    const out = (protocol: 'grpc' | 'grpc-web' | 'sdk', url: string) => apiDefinition({ protocol, package: { name: '', version: '' }, url, body: '{}', metadata: [], timeout_ms: 1 }).url
    for (const url of ['{{URL}}', '{{  GRPC_URL }}', '{{ OTHER }}/v2', 'https://typed.example.com']) {
      for (const protocol of ['grpc', 'grpc-web', 'sdk'] as const) expect(out(protocol, url)).toBe(url)
    }
    expect(DEFAULT_URL).toBe('{{ URL }}')
  })

  it('finds an address that starts with a variable without a value, for any name', () => {
    const url = [{ key: 'URL', value: 'https://x.example.com' }]
    expect(addressMissing('{{ GRPC_URL }}', url)).toBe(true)
    expect(addressMissing('{{ GRPC_URL }}', [...url, { key: 'GRPC_URL', value: ' ' }])).toBe(true)
    expect(addressMissing('{{ GRPC_URL }}', [{ key: 'grpc_url', value: 'http://i:1' }])).toBe(false)
    expect(addressMissing('https://{{ PREFIX }}api.example', [{ key: 'PREFIX', value: '' }])).toBe(true)
    expect(addressMissing('https://{{ PREFIX }}api.example', [{ key: 'PREFIX', value: 'q-' }])).toBe(false)
    expect(addressMissing('{{ URL }}/v2', url)).toBe(false)
    expect(addressMissing('{{ URL }}', [])).toBe(true)
    expect(addressMissing('{{ OTHER }}', [])).toBe(true)
    // A secret or slot is filled elsewhere; a typed address is not this rule's business; a name anywhere in it is.
    expect(addressMissing('{{ GRPC_URL }}', [{ key: 'GRPC_URL' }])).toBe(false)
    expect(addressMissing('https://t.example.com', [])).toBe(false)
    expect(addressMissing('https://t.example.com/{{ PATH }}', [])).toBe(true)
    expect(addressMissing('https://t.example.com/{{ PATH }}', [{ key: 'PATH', value: 'v2' }])).toBe(false)
  })

  it('one rule for every colour: a value, a secret or a slot is filled; blank or unknown is empty', () => {
    const variables = [{ key: 'URL', value: 'https://x.example.com' }, { key: 'BLANK', value: '  ' }, { key: 'TOKEN' }]
    expect(variableEmpty('url', variables)).toBe(false)
    expect(variableEmpty('TOKEN', variables)).toBe(false)
    expect(variableEmpty('BLANK', variables)).toBe(true)
    expect(variableEmpty('NOPE', variables)).toBe(true)
  })

  it('edits an address without touching other variables, and never copies one into the other', () => {
    const old = [{ key: 'URL', value: 'https://x.example.com' }, { key: 'TOKEN', secret_reference_id: 'r' }]
    const make = (added: { key: string; value: string }) => added
    expect(addressValue(old, 'GRPC_URL')).toBe('')
    expect(withAddress(old, 'GRPC_URL', '', make)).toEqual(old)
    expect(withAddress(old, 'GRPC_URL', 'http://i:1', make)).toEqual([{ key: 'GRPC_URL', value: 'http://i:1' }, ...old])
    expect(withAddress(old, 'URL', 'https://y.example.com', make)[0]).toEqual({ key: 'URL', value: 'https://y.example.com' })
    expect(isAddressVariable({ key: 'URL', secret_reference_id: 'r' } as { key: string })).toBe(false)
  })
})

describe('a request follows the installed version', () => {
  const definition = { protocol: 'grpc-web', package: { name: '@snsoft/player-grpc-web', version: '8.25.0' } } as never
  const entry = (_source: 'selected', version: string, name = '@snsoft/player-grpc-web', protocol = 'grpc-web') => ({ protocol, package: { name, version } }) as never
  const version = (packages: never[]) => (followSelectedVersion(definition, packages) as unknown as { package: { version: string } }).package.version

  it('takes the installed version of the same package and protocol, and nothing else', () => {
    expect(version([entry('selected', '8.25.2')])).toBe('8.25.2')
    expect(version([entry('selected', '9.0.0', '@snsoft/other-grpc-web')])).toBe('8.25.0')
    expect(version([entry('selected', '9.0.0', '@snsoft/player-grpc-web', 'grpc')])).toBe('8.25.0')
    expect(version([])).toBe('8.25.0')
  })

  it('a request opened from a file keeps its exact version, in a send, a preview and a check', () => {
    const exact = followSelectedVersion(definition, [entry('selected', '8.25.2')], true) as unknown as { package: { version: string } }
    expect(exact.package.version).toBe('8.25.0')
    const input = callInput({ ...(definition as object), url: 'http://x', body: '{}', metadata: [] } as never, null, [entry('selected', '8.25.2')], true)
    expect(input.definition.package.version).toBe('8.25.0')
  })

  it('the tab keeps the version it sent, and its result key names it (701dea3e)', () => {
    const stored: ClientRequestDefinition = { protocol: 'grpc-web', package: { name: '@snsoft/player-grpc-web', version: '8.25.0' }, url: 'http://x.example', body: '{}', metadata: [], timeout_ms: 1 }
    const tab = { definition: stored, environmentId: null }
    const sending = { ...tab, definition: followSelectedVersion(stored, [entry('selected', '8.25.2')]) }
    expect(sending.definition.package.version).toBe('8.25.2')
    expect(executionKey(sending, [], apiDefinition)).toContain('"8.25.2"')
    expect(executionKey(sending, [], apiDefinition)).not.toBe(executionKey(tab, [], apiDefinition))
    expect(apiDefinition(sending.definition).package.version).toBe('8.25.2')
  })
})
