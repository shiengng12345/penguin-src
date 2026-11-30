import { describe, expect, it } from 'vitest'

import { adminProblem, choose, expiryOf, guessAdminUrls, isAdminUrl, kindOf, pulsarHost, readPaste, serviceProblem, tokenFacts } from './pulsarPaste'

const b64 = (value: object): string => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
const jwt = (claims: object): string => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.c2lnbmF0dXJl`

describe('reading a paste', () => {
  it('tells a service address, an admin address and a token apart, in one paste or several', () => {
    const token = jwt({ sub: 'fixture-app', exp: 2_000_000_000 })
    expect(readPaste(`url: pulsar+ssl://broker.example.invalid:6651\nadmin=https://broker.example.invalid:8443/\nAuthorization: Bearer ${token}`)).toEqual([
      { kind: 'service', value: 'pulsar+ssl://broker.example.invalid:6651' },
      { kind: 'admin', value: 'https://broker.example.invalid:8443' },
      { kind: 'token', value: token },
    ])
    expect(readPaste('hello world')).toEqual([])
    expect(kindOf('pulsar://h')).toBe('service')
    expect(kindOf('not-a-thing')).toBeNull()
    // A long opaque token that is not a JWT is still a token.
    expect(kindOf('Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA')).toBe('token')
  })

  it('never cuts an address at a word inside it (admin, service, token, url)', () => {
    expect(readPaste('https://pulsar-admin.example.invalid')).toEqual([{ kind: 'admin', value: 'https://pulsar-admin.example.invalid' }])
    expect(readPaste('pulsar://pulsar-service.example.invalid:6650')).toEqual([{ kind: 'service', value: 'pulsar://pulsar-service.example.invalid:6650' }])
    expect(readPaste('https://admin.pulsar.example.invalid:8443')).toEqual([{ kind: 'admin', value: 'https://admin.pulsar.example.invalid:8443' }])
    expect(readPaste('pulsar+ssl://service.example.invalid:6651')).toEqual([{ kind: 'service', value: 'pulsar+ssl://service.example.invalid:6651' }])
    expect(readPaste('pulsar://token-svc.example.invalid:6650')).toEqual([{ kind: 'service', value: 'pulsar://token-svc.example.invalid:6650' }])
    const signedAdmin = `${jwt({ sub: 'x' }).slice(0, -12)}ab-admin_cd`
    expect(readPaste(signedAdmin)).toEqual([{ kind: 'token', value: signedAdmin }])
  })

  it('takes a value from behind its label, and never a host, a UUID, a path or a class name as a token', () => {
    const token = jwt({ sub: 'fixture-app' })
    expect(readPaste('pulsar.qat.example.invalid')).toEqual([])
    expect(readPaste('019a0000-0000-7000-8000-0000000000aa')).toEqual([])
    expect(readPaste('/Users/someone/Library/Application_Support/pulsar')).toEqual([])
    expect(readPaste('PLAYER_CREDIT_CHANGE_LOG_TOPIC_NAME')).toEqual([])
    expect(readPaste(`PULSAR_TOKEN=${token}`)).toEqual([{ kind: 'token', value: token }])
    expect(readPaste('PULSAR_URL=pulsar://h.example.invalid:6650')).toEqual([{ kind: 'service', value: 'pulsar://h.example.invalid:6650' }])
    // Pulsar's own client.conf.
    expect(readPaste([
      'webServiceUrl=https://h.example.invalid:8443/',
      'brokerServiceUrl=pulsar+ssl://h.example.invalid:6651/',
      'authPlugin=org.apache.pulsar.client.impl.auth.AuthenticationToken',
      `authParams=token:${token}`,
    ].join('\n'))).toEqual([
      { kind: 'admin', value: 'https://h.example.invalid:8443' },
      { kind: 'service', value: 'pulsar+ssl://h.example.invalid:6651/' },
      { kind: 'token', value: token },
    ])
  })

  it('a token labelled for reading is the read token; another unlabelled one is reported, not swapped in', () => {
    const [send, read] = [jwt({ sub: 'fixture-sender' }), jwt({ sub: 'fixture-reader' })]
    expect(readPaste(`send: ${send}\nread: ${read}`)).toEqual([{ kind: 'token', value: send }, { kind: 'readToken', value: read }])
    expect(readPaste(`PULSAR_READ_TOKEN=${read}`)).toEqual([{ kind: 'readToken', value: read }])
    expect(readPaste(`读取令牌：${read}`)).toEqual([{ kind: 'readToken', value: read }])
    expect(readPaste(`{"serviceUrl":"pulsar://h.example.invalid:6650","readToken":"${read}"}`))
      .toEqual([{ kind: 'service', value: 'pulsar://h.example.invalid:6650' }, { kind: 'readToken', value: read }])
    expect(readPaste(`${send}\n${read}`).map((one) => one.kind)).toEqual(['token', 'token'])
  })

  it('never takes a topic path, a relative path or a SHOUTED_NAME with digits for a token, and a JWT wins over an opaque string', () => {
    for (const name of ['public/default/payment-events-2024', 'fixture-payments/orders/order-created-v2', 'PULSAR_TOPIC_V2_PAYMENTS_ORDERS', 'k8s-cluster-payments-prod-2024', 'tenant/ns/Order2CreatedEvents', 'public/default/OrderCreatedV2'])
      expect([name, kindOf(name)]).toEqual([name, null])
    // Still tokens: a random run (base64url or standard, with a + or a single /) and a long hex string.
    for (const token of ['Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA', 'sk_' + 'live_51H8xYzAbCdEfGhIjKlMn0pQr', 'a1B2+c3D4/e5F6g7H8i9J0k1L2m3', '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'])
      expect([token, kindOf(token)]).toEqual([token, 'token'])
    const jwtToken = jwt({ sub: 'fixture-app' })
    // The runbook block that used to put the topic in the token field.
    const block = readPaste(`topic: public/default/payment-events-2024\ntoken: ${jwtToken}`)
    expect(block).toEqual([{ kind: 'token', value: jwtToken }])
    // An opaque string pasted before a JWT: the JWT is used, the other one is only counted.
    const both = readPaste(`Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA\n${jwtToken}`)
    expect([[...choose(both)], both.length]).toEqual([[['token', jwtToken]], 2])
    // Otherwise the first of each kind.
    const [one, two] = [jwt({ sub: 'fixture-one' }), jwt({ sub: 'fixture-two' })]
    expect([...choose(readPaste(`pulsar://a.example.invalid ${one} pulsar://b.example.invalid ${two}`))])
      .toEqual([['service', 'pulsar://a.example.invalid'], ['token', one]])
  })

  it('reads a JWT\'s subject and expiry locally, and nothing from what is not a JWT', () => {
    expect(tokenFacts(jwt({ sub: 'fixture-app', exp: 10 }))).toEqual({ subject: 'fixture-app', expiresAt: 10 })
    expect(tokenFacts(jwt({ role: 'reader' }))).toEqual({ subject: 'reader', expiresAt: null })
    expect(tokenFacts('a.b.c')).toBeNull()
    expect(tokenFacts('plain')).toBeNull()
  })

  it('finds the host, says what is wrong with an address the client could not use, and guesses the admin on the same host', () => {
    expect(pulsarHost('pulsar+ssl://b.example:7000')).toEqual({ tls: true, host: 'b.example', port: '7000' })
    expect(pulsarHost('pulsar://[::1]:6650/')).toEqual({ tls: false, host: '::1', port: '6650' })
    expect(pulsarHost('pulsar://a,b')).toBeNull()
    expect(pulsarHost('pulsar://h:66500')).toBeNull()
    expect(pulsarHost('http://a')).toBeNull()
    expect([serviceProblem('pulsar://a:6650,b:6650'), serviceProblem('pulsar://h:66500'), serviceProblem('pulsar://h x'), serviceProblem('http://a'), serviceProblem('pulsar://h'), serviceProblem('')])
      .toEqual(['list', 'port', 'host', 'scheme', null, null])
    expect([isAdminUrl('http://h:8080'), isAdminUrl('https://h:8443/'), isAdminUrl('http://h:8080/some/path'), isAdminUrl('http://h x'), isAdminUrl('http://h:99999')])
      .toEqual([true, true, false, false, false])
    // The admin field says what is wrong too: a path (Penguin adds /admin/v2 itself), a port, a host, a list, a scheme.
    expect(['http://127.0.0.1:8080/admin/v2', 'http://h:99999', 'http://h x', 'http://a:8080,b:8080', 'pulsar://h:8080', 'https://h:8443/', ''].map(adminProblem))
      .toEqual(['path', 'port', 'host', 'list', 'scheme', null, null])
    expect(serviceProblem('pulsar://h:6650/admin')).toBe('path')
    // Pasted with its API path, an admin address is kept without it.
    expect(readPaste('http://127.0.0.1:8080/admin/v2 https://h.example.invalid:8443/admin/v2/')).toEqual([
      { kind: 'admin', value: 'http://127.0.0.1:8080' }, { kind: 'admin', value: 'https://h.example.invalid:8443' },
    ])
    // In the clear one guess; over TLS https on the host itself first (hosted Pulsars), then 8443. Only the owner's host.
    expect(guessAdminUrls('pulsar://127.0.0.1:6650')).toEqual(['http://127.0.0.1:8080'])
    expect(guessAdminUrls('pulsar+ssl://b.example:7000')).toEqual(['https://b.example', 'https://b.example:8443'])
    expect(guessAdminUrls('pulsar+ssl://[::1]:6651')).toEqual(['https://[::1]', 'https://[::1]:8443'])
    expect(guessAdminUrls('')).toEqual([])
    expect(guessAdminUrls('pulsar://a,b')).toEqual([])
  })

  it('words an expiry in days', () => {
    const now = 1_800_000_000_000
    expect(expiryOf(now / 1000 + 3 * 86400, now)).toEqual({ tone: 'warn', when: 'in', days: 3 })
    expect(expiryOf(now / 1000 + 40 * 86400, now)).toEqual({ tone: 'ok', when: 'in', days: 40 })
    expect(expiryOf(now / 1000 + 3600, now)).toEqual({ tone: 'warn', when: 'today', days: 0 })
    expect(expiryOf(now / 1000 - 2 * 86400, now)).toEqual({ tone: 'bad', when: 'ago', days: 2 })
  })
})
