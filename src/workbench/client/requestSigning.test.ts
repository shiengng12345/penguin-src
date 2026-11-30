import { describe, expect, it, vi } from 'vitest'

import type { ClientEnvironment, ClientVariable } from './clientApi'
import { emptyDefinition } from './clientTabs'
import { apiDefinition } from './clientAssist'
import { curlCommand } from './clientDesk'
import { grpcurlCommand, HMAC_PLACEHOLDERS, mcpCall } from './clientDiagnostics'
import { hmacRejection, summarizeGrpcStatusResponse } from './clientGrpcStatus'
import { requestDocModel } from './clientImportDoc'
import { signingState } from './ClientResponsePane'
import { identityLabel, identityNames, isIdentityVariable, loadSigningMemory, missingSigningVariables, ownedSigningMemory, rememberSigning, requestIdentityId, withoutShadowingVariables, saveOwnedSigningMemory, saveSigningMemory, signingForPackage, signingIdentities, signingPlace, TYPED_IDENTITY, validKeyText, validService, withVariables } from './requestSigningForm'

const signed = { ...emptyDefinition('grpc'), package: { name: '@p/x', version: '1' }, url: 'http://h:1', service_path: '/x/x.S/M', hmac_enabled: true, signing_service: 'payment', signing_key: { variable: '{{ PAYMENT_KEY }}' },
  metadata: [{ key: 'X-HMAC-Signature', value: 'typed-by-hand' }, { key: 'x-env', value: 'qat' }] }

describe('what the result says about signing', () => {
  it('says signed, never verified; says unsigned when off; claims nothing when unknown', () => {
    expect(signingState({ protocol: 'GRPC', hmac_enabled: true, signed: true })).toBe('signed')
    expect(signingState({ protocol: 'GRPC', hmac_enabled: false, signed: false })).toBe('unsigned')
    expect(signingState({ protocol: 'GRPC', hmac_enabled: true, signed: false })).toBe('unconfirmed')
    expect(signingState({ protocol: 'GRPC' })).toBeNull()
    expect(signingState({ protocol: 'GRPC_WEB', hmac_enabled: false, signed: false })).toBeNull()
    // HMAC is native gRPC only, and a call refuses it elsewhere: an SDK result says nothing about signing.
    expect(signingState({ protocol: 'SDK', hmac_enabled: false, signed: false })).toBeNull()
  })
})

describe('a rejection on the wire', () => {
  const summary = (message: string, status = 'gRPC 16') => summarizeGrpcStatusResponse({ status, status_code: 16, error: message, body: '', headers: {} } as never)

  it.each(['MISSING_HEADER', 'BAD_FORMAT', 'UNKNOWN_REQUESTER', 'TIMESTAMP_EXPIRED', 'SIGNATURE_MISMATCH'])('explains %s and keeps the details', (reason) => {
    const status = summary(`16 UNAUTHENTICATED: HMAC verification failed: ${reason}`)
    expect(status?.transport).toContain(reason)
    expect(hmacRejection(status)?.reason).toBe(reason)
    expect(hmacRejection(status)?.explanation).toBeTruthy()
  })

  it('finds the details in the body too', () => {
    const body = JSON.stringify({ code: 16, details: 'HMAC verification failed: SIGNATURE_MISMATCH' })
    expect(hmacRejection({ code: 16, message: 'x' }, body)?.reason).toBe('SIGNATURE_MISMATCH')
  })

  it('does not blame HMAC for any other UNAUTHENTICATED, or another code', () => {
    expect(hmacRejection(summary('16 UNAUTHENTICATED: token expired'))).toBeNull()
    expect(hmacRejection({ code: 7, message: 'HMAC verification failed: BAD_FORMAT' })).toBeNull()
    expect(hmacRejection({ code: 16, message: 'HMAC verification failed: SOMETHING_ELSE' })).toBeNull()
    expect(hmacRejection(null)).toBeNull()
  })
})

describe('Documentation and Copy', () => {
  it('show placeholders, and a typed generated header never', () => {
    const curl = curlCommand(signed, [])!
    for (const [name, value] of HMAC_PLACEHOLDERS) expect(curl).toContain(`${name}: ${value}`)
    expect(curl).not.toContain('typed-by-hand')
    expect(curl).toContain('x-env: qat')
        const doc = requestDocModel(signed, null, [], null)
    expect(doc.headers.map((header) => header.key)).toEqual(['x-env', ...HMAC_PLACEHOLDERS.map(([name]) => name)])
    expect(JSON.stringify(doc)).not.toContain('typed-by-hand')
    const grpcurl = grpcurlCommand({ protocol: 'GRPC', hmac_enabled: true, request: { url: 'http://h:1', service_path: '/x.S/M', body: '{}', metadata: [{ key: 'x-hmac-signature', value: 'old' }] } })!
    expect(grpcurl).toContain('x-hmac-signature: [REDACTED]')
    expect(grpcurl).not.toContain('old')
  })

  it('leave an unsigned request as it was', () => {
    const off = { ...signed, hmac_enabled: false }
    expect(curlCommand(off, [])).toContain('typed-by-hand')
    expect(curlCommand(off, [])).not.toContain('[REDACTED]')
    expect(requestDocModel(off, null, [], null).headers.map((header) => header.key)).toEqual(['X-HMAC-Signature', 'x-env'])
  })

  it('MCP copies no generated header (Penguin\'s MCP call_method does not sign)', () => {
    const call = mcpCall(apiDefinition(signed), 'QAT')
    expect(call.arguments).toMatchObject({ environmentName: 'QAT', headers: { 'x-env': 'qat' } })
    expect(JSON.stringify(call)).not.toContain('typed-by-hand')
  })
})

describe('the form rules', () => {
  it('takes a service in the ASCII the header carries, with something to name an alias from', () => {
    expect(validService('admin')).toBe(true)
    for (const bad of ['', ' admin', 'admin ', 'two words', '调用方', '{{X}}', 'x'.repeat(129), '---']) expect(validService(bad)).toBe(false)
  })

  it('takes a key as the Go client does: 64 lowercase hex, nothing else', () => {
    expect(validKeyText('0a'.repeat(32))).toBe(true)
    for (const bad of ['0A'.repeat(32), '0a'.repeat(31), 'g'.repeat(64), `${'0a'.repeat(32)} `]) expect(validKeyText(bad)).toBe(false)
  })

  it('names an identity after its service, whatever the proto', () => {
    expect(identityNames('admin')).toEqual({ service: 'HMAC_ADMIN_SERVICE', key: 'HMAC_ADMIN_KEY' })
    expect(identityNames('user-admin.v2').service).toBe('HMAC_USER_ADMIN_V2_SERVICE')
    expect(identityNames('auth').service).toBe('HMAC_AUTH_SERVICE')
    expect(identityNames('9lives').key).toBe('HMAC_9LIVES_KEY')
    // 64 characters at most, however long the service is.
    expect(identityNames('x'.repeat(128)).service.length).toBeLessThanOrEqual(64)
  })

  it('reads an identity by its service, in any environment, an older one by its variables', () => {
    const names = identityNames('admin')
    expect(identityLabel(names, [[], [{ key: 'hmac_admin_service', value: 'admin-qat' }]])).toBe('admin-qat')
    expect(identityLabel(names, [])).toBe('admin')
    expect(identityLabel({ service: 'DEMO_HMAC_SERVICE', key: 'DEMO_HMAC_KEY' }, [[{ key: 'DEMO_HMAC_SERVICE', value: 'kept' }]])).toBe('DEMO_HMAC_SERVICE · DEMO_HMAC_KEY')
    expect(isIdentityVariable('HMAC_ADMIN_KEY')).toBe(true)
    for (const other of ['HMAC_KEY', 'HMAC_SERVICE', 'DEMO_HMAC_KEY', 'TOKEN', null]) expect(isIdentityVariable(other)).toBe(false)
  })

  it('replaces two variables where they stand and leaves every other as it was, whatever the case', () => {
    const current = [{ key: 'URL', value: 'u' }, { key: 'hmac_admin_key', value: 'old' }, { key: 'TOKEN', value: 't' }]
    expect(withVariables(current, [{ key: 'HMAC_ADMIN_SERVICE', value: 'admin' }, { key: 'HMAC_ADMIN_KEY', value: 'new' }]))
      .toEqual([{ key: 'URL', value: 'u' }, { key: 'HMAC_ADMIN_KEY', value: 'new' }, { key: 'TOKEN', value: 't' }, { key: 'HMAC_ADMIN_SERVICE', value: 'admin' }])
  })

  describe('identities on one site and environment', () => {
    const mine = (variables: ClientVariable[], site = 'CP'): ClientEnvironment => ({ id: `m-${site}`, name: null, site_code: site, environment_code: 'QAT', color: 'green', version: 1, variables })
    const place = (own: ClientVariable[]) => signingPlace([mine(own)], 'CP/QAT')!
    const identities = (own: ClientVariable[], more = {}, others: ClientEnvironment[] = []) =>
      signingIdentities(more, place(own), [mine(own), ...others])

    it('has no place without a site and environment', () => {
      expect(signingPlace([mine([])], '')).toBeNull()
      expect(signingPlace([mine([])], 'org:o')).toBeNull()
      expect(signingPlace([], 'NP/UAT')).toMatchObject({ label: 'NP · UAT', mine: undefined })
    })

    it('holds many identities, each with its own state: a blank service or key is not set', () => {
      const list = identities([
        { key: 'HMAC_ADMIN_SERVICE', value: 'admin' }, { key: 'HMAC_ADMIN_KEY', value: 'ab'.repeat(32) },
        { key: 'hmac_cashier_service', value: 'cashier' }, { key: 'HMAC_CASHIER_KEY', value: ' ' },
        { key: 'HMAC_ORPHAN_KEY', value: 'k' },
        { key: 'HMAC_BLANK_SERVICE', value: '  ' },
        { key: 'URL', value: 'x' }, { key: 'HMAC_KEY', value: 'not-an-identity' },
      ])
      expect(list.map((identity) => [identity.label, identity.service, identity.key])).toEqual([
        ['admin', 'admin', { variable: '{{ HMAC_ADMIN_KEY }}' }],
        ['blank', '', null],
        ['cashier', 'cashier', null],
        ['orphan', '', { variable: '{{ HMAC_ORPHAN_KEY }}' }],
      ])
      expect(JSON.stringify(list)).not.toContain('ab'.repeat(32))
    })

    it('the request\'s identity is listed even where this pair lacks it, and offers the name used elsewhere', () => {
      const uat = mine([{ key: 'HMAC_ADMIN_SERVICE', value: 'admin-1' }, { key: 'HMAC_ADMIN_KEY', value: 'ab'.repeat(32) }], 'NP')
      const list = identities([], { signing_service: '{{ HMAC_ADMIN_SERVICE }}', signing_key: { variable: '{{ HMAC_ADMIN_KEY }}' } }, [uat])
      expect(list).toHaveLength(1)
      // Never the other pair's values: only the name to offer.
      expect(list[0]).toMatchObject({ label: 'admin-1', service: '', key: null, suggestedService: 'admin-1' })
    })

    it('an older setup appears by its variables and a setup typed into the request by its name', () => {
      const older = identities([{ key: 'AUTH_HMAC_SERVICE', value: 'kept' }, { key: 'AUTH_HMAC_KEY', value: 'k' }])
      expect(older.map((identity) => identity.label)).toEqual(['AUTH_HMAC_SERVICE · AUTH_HMAC_KEY'])
      expect(older[0]).toMatchObject({ service: 'kept', key: { variable: '{{ AUTH_HMAC_KEY }}' } })
      const typed = identities([{ key: 'K', value: 'k' }], { signing_service: 'admin', signing_key: { variable: '{{ K }}' } })
      expect(typed[0]).toMatchObject({ id: TYPED_IDENTITY, label: 'admin', service: 'admin', key: { variable: '{{ K }}' }, canEditKey: false })
      expect(requestIdentityId({ signing_service: 'admin' })).toBe(TYPED_IDENTITY)
      expect(requestIdentityId({})).toBeNull()
    })
  })

  it('MCP carries the environment by name and no value of the identity', () => {
    const on = { ...signed, signing_service: '{{ HMAC_ADMIN_SERVICE }}', signing_key: { variable: '{{ HMAC_ADMIN_KEY }}' } }
    const call = mcpCall(apiDefinition(on), 'QAT')
    expect(call.arguments).toMatchObject({ environmentName: 'QAT' })
    expect(JSON.stringify(call)).not.toContain('HMAC_ADMIN_KEY')
  })

  it('the signing memory of one storage key is never read or saved for another', () => {
    const memory = { '@p/x': { hmac_enabled: true, signing_service: 'admin' } }
    expect(ownedSigningMemory({ owner: 'key-a', memory }, 'key-a')).toBe(memory)
    expect(ownedSigningMemory({ owner: 'key-a', memory }, 'key-b')).toEqual({})
    expect(ownedSigningMemory({ owner: 'key-a', memory }, null)).toEqual({})
    // A save in the render that switches keys: what it holds is not this key's.
    const storage = { getItem: () => null, setItem: vi.fn(), removeItem: () => undefined, key: () => null, length: 0 }
    saveOwnedSigningMemory(storage, 'key-b', { owner: 'key-a', memory })
    expect(storage.setItem).not.toHaveBeenCalled()
    saveOwnedSigningMemory(storage, 'key-b', { owner: 'key-b', memory })
    expect(storage.setItem).toHaveBeenCalledTimes(1)
    // Nothing yet for this key: nothing to write.
    saveOwnedSigningMemory(storage, 'key-b', { owner: 'key-b', memory: {} })
    expect(storage.setItem).toHaveBeenCalledTimes(1)
  })

  it('remembers a key variable by name, never a literal in its place', () => {
    const remembered = (variable: string) => rememberSigning({}, { ...signed, signing_key: { variable } })['@p/x']!.signing_key
    expect(remembered('{{ AUTH_HMAC_KEY }}')).toEqual({ variable: '{{ AUTH_HMAC_KEY }}' })
    expect(remembered('s3cret-literal')).toBeUndefined()
  })

  it('blocks on a variable this pair lacks, and not when off', () => {
    const on = { ...signed, signing_service: '{{ AUTH_HMAC_SERVICE }}', signing_key: { variable: '{{ AUTH_HMAC_KEY }}' } }
    expect(missingSigningVariables(on, ['auth_hmac_service'], [])).toEqual(['AUTH_HMAC_KEY'])
    expect(missingSigningVariables(on, [], [])).toEqual(['AUTH_HMAC_SERVICE', 'AUTH_HMAC_KEY'])
    expect(missingSigningVariables(on, ['AUTH_HMAC_SERVICE'], ['AUTH_HMAC_KEY'])).toEqual([])
    // The key only from the pair's values; the service from the list it is given.
    expect(missingSigningVariables(on, ['AUTH_HMAC_SERVICE', 'AUTH_HMAC_KEY'], [])).toEqual(['AUTH_HMAC_KEY'])
    expect(missingSigningVariables(on, [], ['AUTH_HMAC_SERVICE', 'AUTH_HMAC_KEY'])).toEqual(['AUTH_HMAC_SERVICE'])
    expect(missingSigningVariables({ ...on, hmac_enabled: false }, [], [])).toEqual([])
    // A typed service name needs no value; the key is always one of the pair's.
    expect(missingSigningVariables(signed, [], [])).toEqual(['PAYMENT_KEY'])
    expect(missingSigningVariables(signed, [], ['PAYMENT_KEY'])).toEqual([])
    // A partial pair is refused.
    const pair = { ...signed, signing_service: '{{ HMAC_ADMIN_SERVICE }}', signing_key: { variable: '{{ HMAC_ADMIN_KEY }}' } }
    expect(missingSigningVariables(pair, ['HMAC_ADMIN_SERVICE'], [])).toEqual(['HMAC_ADMIN_KEY'])
    expect(missingSigningVariables(pair, [], ['HMAC_ADMIN_KEY'])).toEqual(['HMAC_ADMIN_SERVICE'])
  })
})

describe('a package remembers its last setting', () => {
  const player = { name: '@snsoft/player-grpc', version: '1.0.0' }
  const wallet = { name: '@snsoft/wallet-grpc', version: '1.0.0' }
  const onPlayer = { ...signed, package: player, signing_service: '{{ AUTH_HMAC_SERVICE }}', signing_key: { variable: '{{ AUTH_HMAC_KEY }}' } }

  it('a new tab for the package takes it; another package does not', () => {
    const memory = rememberSigning({}, onPlayer)
    const fresh = emptyDefinition('grpc')
    expect(signingForPackage(fresh, player, memory)).toEqual({ hmac_enabled: true, signing_service: '{{ AUTH_HMAC_SERVICE }}', signing_key: { variable: '{{ AUTH_HMAC_KEY }}' } })
    expect(signingForPackage(fresh, wallet, memory)).toEqual({ hmac_enabled: false })
    expect(signingForPackage(onPlayer, player, {}).hmac_enabled).toBe(true)
    expect(signingForPackage(onPlayer, wallet, memory)).toEqual({ hmac_enabled: false })
  })

  it('remembers off too', () => {
    const memory = rememberSigning(rememberSigning({}, onPlayer), { ...onPlayer, hmac_enabled: false })
    expect(memory[player.name]!.hmac_enabled).toBe(false)
  })

  it('keeps only references: anything else in the object, a key above all, is dropped', () => {
    const smuggled = { ...onPlayer, signing_key: { variable: '{{ K }}', key: 'a'.repeat(64) } as never, body: 'b', url: 'u' }
    const text = JSON.stringify(rememberSigning({}, smuggled))
    expect(text).not.toContain('aaaa')
    expect(text).not.toContain('"body"')
    const items = new Map<string, string>()
    const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key) } as never
    saveSigningMemory(storage, 'tabs', rememberSigning({}, smuggled))
    items.set('tabs:signing', items.get('tabs:signing')!.replace('"variable"', '"key":"aaaa","variable"'))
    expect(JSON.stringify(loadSigningMemory(storage, 'tabs'))).not.toContain('aaaa')
    expect(loadSigningMemory(storage, 'tabs')[player.name]!.signing_key).toEqual({ variable: '{{ K }}' })
    // A setting that named a stored secret is not a key reference.
    items.set('tabs:signing', JSON.stringify({ [player.name]: { hmac_enabled: true, signing_service: 'admin', signing_key: { secret_value_id: 'old' } } }))
    expect(loadSigningMemory(storage, 'tabs')[player.name]).toEqual({ hmac_enabled: true, signing_service: 'admin' })
  })
})

describe('a request variable that would hide the saved setting', () => {
  it('goes, and the others stay', () => {
    const kept = withoutShadowingVariables(
      [{ key: 'auth_hmac_service', value: 'old' }, { key: 'AUTH_HMAC_KEY', value: 'old' }, { key: 'OTHER', value: 'x' }],
      { signing_service: '{{ AUTH_HMAC_SERVICE }}', signing_key: { variable: '{{ AUTH_HMAC_KEY }}' } },
    )
    expect(kept).toEqual([{ key: 'OTHER', value: 'x' }])
    expect(withoutShadowingVariables(undefined, { signing_service: 'admin' })).toBeUndefined()
  })
})
