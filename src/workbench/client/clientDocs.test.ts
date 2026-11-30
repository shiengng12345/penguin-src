import { describe, expect, it } from 'vitest'

import { docImageLines, docImageScale, docImageSections, DocTooLongForImage, wrapDocLine } from './clientDocImage'
import { applyCurl, buildDocText, buildFullProto, namePieces, requestDocModel, urlPieces } from './clientImportDoc'
import { filterProtoBlocks, fuzzyPositions, parseProtoBlocks } from './clientProtoSearch'

const char = (text: string) => text.length * 7

describe('fuzzyPositions', () => {
  it('matches the characters in order, case ignored', () => {
    expect(fuzzyPositions('cfe', 'cloudflareEnabled')).toEqual([0, 5, 9])
    expect(fuzzyPositions('CFE', 'cloudflareEnabled')).toEqual([0, 5, 9])
    expect(fuzzyPositions('efc', 'cloudflareEnabled')).toBeNull()
    expect(fuzzyPositions('zz', 'pizza')).toEqual([2, 3])
    expect(fuzzyPositions('aa', 'a')).toBeNull()
  })
})

const PROTO = buildFullProto('Req', [
  { name: 'cloudflareEnabled', type: 'bool', repeated: false, optional: false },
  { name: 'playerId', type: 'string', repeated: false, optional: true },
  { name: 'config', type: 'map', repeated: false, optional: false, map: { keyType: 'string', valueType: 'string' } },
  { name: 'kind', type: 'Kind', repeated: false, optional: false, enumValues: ['KIND_ALPHA', 'KIND_BETA'] },
  { name: 'page', type: 'PageInfo', repeated: true, optional: false, fields: [{ name: 'size', type: 'int32', repeated: false, optional: false }] },
])

describe('the proto search', () => {
  const blocks = parseProtoBlocks(PROTO)
  const texts = (query: string) => filterProtoBlocks(blocks, query).map((line) => line.text)

  it('shows only matching lines inside their header and closing brace, across blocks', () => {
    expect(texts('cfe')).toEqual(['message Req {', '  bool cloudflareEnabled = 1;', '}'])
    expect(texts('size')).toEqual(['message PageInfo {', '  int32 size = 1;', '}'])
    expect(texts('beta')).toEqual(['enum Kind {', '  KIND_BETA = 1;', '}'])
    expect(texts('kinda')).toEqual(['enum Kind {', '  KIND_ALPHA = 0;', '  KIND_BETA = 1;', '}'])
    expect(texts('kindal')).toEqual(['enum Kind {', '  KIND_ALPHA = 0;', '}'])
    expect(texts('qqq')).toEqual([])
  })

  it('searches the key name, not its type or number', () => {
    expect(texts('bool')).toEqual([])
    expect(texts('int32')).toEqual([])
    expect(texts('map')).toEqual([])
  })

  it('a message or enum name shows its whole block', () => {
    expect(texts('pageinfo')).toEqual(['message PageInfo {', '  int32 size = 1;', '}'])
  })

  it('marks the matched characters of the name', () => {
    const line = filterProtoBlocks(blocks, 'cfe').find((candidate) => candidate.marks.length > 0)!
    expect(line.marks.map((at) => line.text[at]).join('').toLowerCase()).toBe('cfe')
  })

  it('stays quick on a big definition', () => {
    const fields = Array.from({ length: 50_000 }, (_, index) => ({ name: `field_${index}_name`, type: 'string', repeated: false, optional: false }))
    const big = parseProtoBlocks(buildFullProto('Big', fields))
    const start = performance.now()
    expect(filterProtoBlocks(big, 'f9nm').length).toBeGreaterThan(2)
    expect(performance.now() - start).toBeLessThan(500)
  })
})

describe('map fields', () => {
  it('keep their key and value types, and the value message or enum', () => {
    const proto = buildFullProto('Req', [
      { name: 'config', type: 'map', repeated: false, optional: false, map: { keyType: 'string', valueType: 'string' } },
      { name: 'order', type: 'map', repeated: false, optional: false, map: { keyType: 'string', valueType: 'Order', valueFields: [{ name: 'id', type: 'string', repeated: false, optional: false }] } },
      { name: 'state', type: 'map', repeated: false, optional: false, map: { keyType: 'int32', valueType: 'State', valueEnumValues: ['ON'] } },
      { name: 'loose', type: 'map', repeated: false, optional: false },
    ])
    expect(proto).toContain('  map<string, string> config = 1;')
    expect(proto).toContain('  map<string, Order> order = 2;')
    expect(proto).toContain('message Order {\n  string id = 1;\n}')
    expect(proto).toContain('enum State {\n  ON = 0;\n}')
    // An SDK type with no key and value in its declaration has nothing more to say.
    expect(proto).toContain('  map loose = 4;')
  })
})

const DEFINITION = {
  protocol: 'grpc-web' as const,
  package: { name: '@snsoft/auth-grpc-web', version: '3.4.1' },
  url: '{{URL}}',
  service_path: '/auth/auth.v2.S/Login',
  body: '{"phone":"1"}',
  metadata: [
    { key: 'Authorization', value: 'Bearer {{TAG}}' },
    { key: 'x-tag', value: '{{TAG}}' },
    { key: 'x-missing', value: '{{MISSING}}' },
    { key: 'off', value: 'hidden', enabled: false },
  ],
  variables: [],
}
const METHOD = { name: 'Login', fullName: 'auth.v2.S.Login', requestType: 'LoginReq', responseType: 'LoginRes', requestFields: [{ name: 'phone', type: 'string', repeated: false, optional: false }], responseFields: [] }
// A name with no value stays as written.
const VARIABLES = [{ key: 'URL', value: 'https://h' }, { key: 'TAG', value: 'uat' }]

describe('Request as Doc', () => {
  const model = requestDocModel(DEFINITION as never, METHOD, VARIABLES as never, null)

  it('Copy Text has the format', () => {
    const divider = '─'.repeat(50)
    expect(buildDocText(model).split('\n')).toEqual([
      divider,
      'Protocol:  GRPC-WEB',
      'Package:   @snsoft/auth-grpc-web@3.4.1',
      'Service:   auth.v2.S',
      'Method:    auth.v2.S.Login',
      divider,
      '',
      'URL:       {{URL}}',
      'Resolved:  https://h',
      'Path:      /auth/auth.v2.S/Login',
      'Full URL:  https://h/auth/auth.v2.S/Login',
      '',
      divider,
      'HEADERS',
      divider,
      'Authorization: Bearer uat',
      'x-tag: uat',
      'x-missing: {{MISSING}}',
      '',
      divider,
      'REQUEST BODY',
      divider,
      '{',
      '  "phone": "1"',
      '}',
    ])
  })

  it('the view, the text and the image never carry a disabled header', () => {
    const image = docImageSections(model).flatMap((section) => section.lines).join('\n')
    for (const text of [JSON.stringify(model), buildDocText(model), image]) {
      expect(text).toContain('x-tag')
      expect(text).not.toContain('hidden')
    }
  })

  it('a URL wraps only after / ? and &, and loses nothing', () => {
    const url = 'http://fpms-nt.platform88.me:80/player/player.internal.Svc/Call?a=1&b=2'
    expect(urlPieces(url)).toEqual(['http://', 'fpms-nt.platform88.me:80/', 'player/', 'player.internal.Svc/', 'Call?', 'a=1&', 'b=2'])
    expect(urlPieces(url).join('')).toBe(url)
    expect(namePieces('@snsoft/a-b@1.2').join('')).toBe('@snsoft/a-b@1.2')
  })

  it('the JS-SDK uses the path and full URL', () => {
    const sdk = requestDocModel({ ...DEFINITION, protocol: 'sdk', service_name: 'Player', method_name: 'ping' } as never, { ...METHOD, fullName: 'Player.ping' }, VARIABLES as never, null)
    expect(sdk.path).toBe('/player/Player/ping')
    expect(sdk.fullUrl).toBe('https://h/player/Player/ping')
  })

  it('the image draws every section, the response as received when there is one, never proto text', () => {
    const withResponse = requestDocModel(DEFINITION as never, METHOD, VARIABLES as never, { status: 'OK', status_code: 0, duration_ms: 7, headers: { a: 'b' }, body: '{"x":1}', error: null } as never)
    const titles = docImageSections(withResponse).map((section) => section.title)
    expect(titles).toEqual(['INFO', 'URL', 'HEADERS', 'REQUEST BODY', 'RESPONSE — OK (7ms)'])
    expect(docImageSections(withResponse).at(-1)!.lines).toEqual(['{', '  "x": 1', '}'])
    expect(docImageSections(model).map((section) => section.title)).toEqual(['INFO', 'URL', 'HEADERS', 'REQUEST BODY'])
  })

  it('wraps a long line without dropping a character, cheaply', () => {
    const long = 'x'.repeat(1000)
    const pieces = wrapDocLine(long, 300, 650, char)
    expect(pieces.join('')).toBe(long)
    expect(pieces[0]!.length).toBe(42)
    expect(pieces[1]!.length).toBe(92)
    let calls = 0
    wrapDocLine('y'.repeat(1_000_000), 650, 650, (text) => { calls += 1; return char(text) })
    expect(calls).toBeLessThan(200_000)
  })

  it('colours a short key and wraps its value under it', () => {
    const [first, second] = docImageLines([`Full URL:   ${'u'.repeat(200)}`], char)
    expect(first![0]).toMatchObject({ text: 'Full URL:', color: 'accent' })
    expect(first![1]!.color).toBe('fg')
    expect(second![0]!.text.length).toBeGreaterThan(0)
    expect(docImageLines(['  indented: value'], char)[0]![0]!.color).toBe('fg')
  })

  it('shrinks a tall image to the browsers’ limit and refuses one too long to read', () => {
    expect(docImageScale(1000)).toBe(2)
    expect(docImageScale(16_384)).toBe(1)
    expect(() => docImageScale(40_000)).toThrow(DocTooLongForImage)
  })
})

describe('the Connect transport in documents, imports and Activity', () => {
  const definition = { protocol: 'grpc-web' as const, package: { name: 'p', version: '1' }, url: 'http://h', service_path: '/a.S/M', body: '{}', metadata: [] }
  const curl = (headers: Record<string, string>) => ({ url: 'http://h/a.S/M', method: 'POST', headers, body: '{}', suggestedEnvName: null })

  it('the request document says Connect', () => {
    expect(requestDocModel({ ...definition, transport: 'connect' }, null, [], null).protocol).toBe('CONNECT')
    expect(requestDocModel(definition, null, [], null).protocol).toBe('GRPC-WEB')
  })

  it('a copied Connect cURL imports as Connect, without the two headers the client sets itself', () => {
    const imported = applyCurl(definition, curl({ 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-a': 'b' }))
    expect(imported.transport).toBe('connect')
    expect(imported.metadata.map((entry) => entry.key)).toEqual(['x-a'])
    expect(applyCurl({ ...definition, transport: 'connect' }, curl({})).transport).toBe('connect')
    expect(applyCurl(definition, curl({ 'Content-Type': 'application/json' }))).toMatchObject({ metadata: [{ key: 'Content-Type' }] })
    expect(applyCurl(definition, curl({})).transport).toBeUndefined()
    expect(applyCurl({ ...definition, protocol: 'grpc' }, curl({ 'Connect-Protocol-Version': '1' })).transport).toBeUndefined()
  })
})
