// How the Add Pulsar check's answers read (the tests run in English). Worded from the gate that failed, never only
// from the outcome; "can read" only when reading was shown; the broker's own text never in a step's line.
import { describe, expect, it } from 'vitest'

import { hostPort, stageWords, verdictOf, type DraftCheck, type DraftStage } from './pulsarCheck'

const HOST: DraftStage = { key: 'host', state: 'ok', code: 'reached', detail: 'pulsar.qat.example.invalid:6651' }
const TLS: DraftStage = { key: 'tls', state: 'ok', code: 'secured' }
const LOGIN: DraftStage = { key: 'login', state: 'ok', code: 'accepted', detail: 'fixture-app' }
const check = (patch: Partial<DraftCheck>): DraftCheck => ({
  stages: [HOST], outcome: 'ok', host: 'pulsar.qat.example.invalid', port: 6651, subject: 'fixture-app', tenants: [], adminUrl: 'https://pulsar.qat.example.invalid', adminAnswered: true,
  brokerVersion: '4.2.4', canSend: null, canRead: null, timeoutMs: 30_000, ...patch,
})
const said = (one: DraftCheck): string[] => { const v = verdictOf(one); return [v.big, v.small, v.fix?.text ?? ''] }

describe('the check, in words', () => {
  it('a Pulsar that wants a token, and none was given: never "the token is wrong"', () => {
    expect(said(check({ outcome: 'rejected', stages: [HOST, TLS, { key: 'login', state: 'bad', code: 'tokenRequired' }] })))
      .toEqual(['A token is needed', 'The address is fine; this Pulsar wants a token to log in', 'Paste this Pulsar\'s token and test again.'])
  })

  it('the admin API refusing the token after the login worked is said as that, not as a failed login', () => {
    const [big, small] = said(check({ outcome: 'rejected', stages: [HOST, TLS, LOGIN, { key: 'tenants', state: 'bad', code: 'adminRejected', detail: 'Authentication failed. The server rejected…' }] }))
    expect([big, small]).toEqual(['The admin address refuses the token', 'The login worked on the service address; the admin address refuses this token'])
  })

  it('the admin address refusing a token this computer\'s clock calls expired keeps gate 3\'s login, and says whose clock', () => {
    expect(said(check({ outcome: 'expired', stages: [HOST, TLS, LOGIN, { key: 'tenants', state: 'bad', code: 'adminExpired' }] }))).toEqual([
      'The token has expired',
      'Logged in on the service address; the admin address refuses the token, which by this computer\'s clock has expired',
      'Paste a new token. If it has not really expired, check this computer\'s clock.',
    ])
  })

  it('the admin address\'s TLS failing is not the service address\'s', () => {
    expect(said(check({ outcome: 'tls', stages: [HOST, TLS, LOGIN, { key: 'tenants', state: 'bad', code: 'adminTls' }] }))[1])
      .toBe('The service address\'s encryption is fine; the admin address\'s TLS handshake failed')
  })

  it('an address Rust cannot use says host or port, and no token advice', () => {
    expect(said(check({ outcome: 'invalid', stages: [{ key: 'host', state: 'bad', code: 'badUrl' }] })))
      .toEqual(['The address is not usable', 'The service address\'s host or port is wrong', 'The address looks like pulsar://host:6650 or pulsar+ssl://host:6651: a port from 1 to 65535, one host only.'])
  })

  it('not reached: the gate by its name and a short reason; the full reason stays in the step, with the real timeout', () => {
    const net = check({ outcome: 'unreachable', stages: [{ key: 'host', state: 'bad', code: 'timeout', detail: 'pulsar.qat.example.invalid:6651' }] })
    expect(said(net).slice(0, 2)).toEqual(['Not connected', 'Stopped at “Find the host”: the host does not answer'])
    expect(stageWords(net.stages[0]!, net)).toBe('No answer from pulsar.​qat.​example.​invalid:6651 within 30 seconds')
    const refused = check({ outcome: 'unreachable', stages: [{ key: 'host', state: 'bad', code: 'refused', detail: 'h:6650' }] })
    expect(said(refused)[2]).toBe('Check the port, and that the Pulsar there is running.')
  })

  it('an IPv6 host is named in brackets, as an address writes it, so its colons never read as the port\'s', () => {
    // The bare address, and a gate-1 detail without brackets (as Rust wrote it before 2026-11-28): the line still brackets it.
    const v6 = check({ outcome: 'unreachable', host: '::1', port: 6651, stages: [{ key: 'host', state: 'bad', code: 'refused', detail: '::1:6651' }] })
    expect(stageWords(v6.stages[0]!, v6)).toBe('[::1]:6651 refused: nothing is listening there')
    expect([hostPort('::1', '6650'), hostPort('10.0.0.7', 6650), hostPort('pulsar.example.invalid', 6651)]).toEqual(['[::1]:6650', '10.0.0.7:6650', 'pulsar.example.invalid:6651'])
  })

  it('a hang-up at the login is never put down to the network', () => {
    expect(said(check({ outcome: 'rejected', stages: [HOST, TLS, { key: 'login', state: 'bad', code: 'hungUp' }] })).slice(0, 2))
      .toEqual(['Not logged in', 'The host is there; the login was cut off'])
  })

  it('the first gate names the port only, and the broker\'s own text never joins a line', () => {
    expect(stageWords(HOST, check({}))).toBe('Found it, port 6651 is open')
    const admin: DraftStage = { key: 'tenants', state: 'bad', code: 'adminFailed', detail: 'Authentication failed. The server rejected this request as unauthenticated' }
    expect(stageWords(admin, check({}))).toBe('The admin address answered with an error')
    expect(stageWords({ key: 'tls', state: 'bad', code: 'binaryFailed' }, check({}))).toBe('The handshake failed')
  })

  it('each side of the last gate says only what is known', () => {
    const access: DraftStage = { key: 'access', state: 'warn', code: 'rights' }
    const at = (canSend: boolean | null, canRead: boolean | null, outcome: DraftCheck['outcome']): string[] => {
      const one = check({ outcome, canSend, canRead, stages: [HOST, TLS, LOGIN, { key: 'tenants', state: 'warn', code: 'notAllowed' }, access] })
      return [...said(one).slice(0, 2), stageWords(access, one)]
    }
    expect(at(true, false, 'limited')).toEqual(['Not enough permission', 'Connected, but not every permission is there: see “Can it send and read”', 'Permissions: cannot read, can send'])
    expect(at(null, null, 'unverified')).toEqual(['Connected', 'Sending and reading cannot be verified: the first use will tell', 'Permissions: reading not verified, sending not verified (nothing is sent to find out)'])
    expect(at(true, null, 'unverified').slice(0, 2)).toEqual(['Connected, can send', 'Reading is not verified: the first read will tell'])
    expect(at(null, true, 'unverified').slice(0, 2)).toEqual(['Connected, can read', 'Sending is not verified: the first send will tell'])
    expect(at(false, true, 'readOnly')[0]).toBe('Can read, not send')
    // A read token alone: it never sends, and the fix says where a sending token goes.
    const reader = check({ outcome: 'readOnly', canSend: false, canRead: true, stages: [HOST, TLS, LOGIN, { key: 'tenants', state: 'ok', code: 'listed' }, { key: 'access', state: 'warn', code: 'noSendToken' }] })
    expect(stageWords(reader.stages[4]!, reader)).toBe('Only a reading token: can read, cannot send')
    expect(said(reader)[2]).toBe('Only sending will be unavailable. To send, put a token that may send in “Token” above.')
    // A read token alone whose reading could not be shown (the usual app token: the tenant list needs admin rights).
    // Read-only by the owner's rule, nothing refused: never "not enough permission", never "can read".
    const unshown = check({ outcome: 'readOnlyUnverified', canSend: false, canRead: null, stages: [HOST, TLS, LOGIN, { key: 'tenants', state: 'warn', code: 'notAllowed' }, { key: 'access', state: 'warn', code: 'noSendToken' }] })
    expect([...said(unshown), stageWords(unshown.stages[4]!, unshown)]).toEqual([
      'Connected, read-only',
      'Reading is not verified: the first read will tell',
      'Sending will be unavailable, and whether it may read shows on the first read. To send, put a token that may send in “Token” above.',
      'Only a reading token: reading not verified, cannot send',
    ])
    expect(verdictOf(unshown).tone).toBe('ro')
    // A read token alone that is refused reading is short of permission, and the fix does not say only sending is lost.
    expect(said({ ...unshown, outcome: 'limited', canRead: false })).toEqual([
      'Not enough permission', 'Connected, but not every permission is there: see “Can it send and read”', 'For the side that is refused, use a token that has the permission, or ask for it.',
    ])
  })
})
