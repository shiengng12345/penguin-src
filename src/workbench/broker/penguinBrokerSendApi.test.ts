// Sending and the sends ledger over Penguin's send commands: what one press asks Rust, in what order, and what the
// pages get back. Only `invoke` is stood in, answering with Rust's own wire shapes (send-ledger.wire.json, written
// by the Rust test `the_send_answers_and_the_ledger_keep_their_wire_shape`).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import wire from '../../../src-tauri/tests/fixtures/broker/console-p1/send-ledger.wire.json'

type Handler = (args: Record<string, unknown>) => unknown
const ipc = vi.hoisted(() => ({ handlers: new Map<string, Handler>(), calls: [] as Array<[string, Record<string, unknown>]> }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    ipc.calls.push([command, args])
    const handler = ipc.handlers.get(command)
    if (handler === undefined) throw new Error(`no stand-in for ${command}`)
    return handler(args)
  }),
}))

import { brokerApi, type BrokerSendInput } from './brokerApi'
import { SEND_COMMANDS, receiptOf, rowOf, type LedgerRow } from './penguinBrokerSendApi'

const KEY = '019a0000-0000-7000-8000-000000000001'
const INPUT: BrokerSendInput = {
  connection_id: 'c1',
  idempotency_key: KEY,
  topic: 'persistent://shop/orders/created',
  content_type: 'json',
  body: '{"id":18446744073709551615}',
  key: 'order-77',
  properties: [{ key: 'traceparent', value: '00-ab-cd-01' }],
}
const stand = (command: string, handler: Handler): void => { ipc.handlers.set(command, handler) }
const commands = (): string[] => ipc.calls.map(([command]) => command)
const argsOf = (command: string) => ipc.calls.filter(([name]) => name === command).map(([, args]) => args)
const unwrap = <T>(result: { ok: true; data: T } | { ok: false }): T => {
  if (!result.ok) throw new Error(`expected an answer: ${JSON.stringify(result)}`)
  return result.data
}

beforeEach(() => {
  ipc.handlers.clear()
  ipc.calls.length = 0
  stand(SEND_COMMANDS.prepare, () => wire.prepared)
  stand(SEND_COMMANDS.execute, () => wire.executed)
})
afterEach(() => { vi.useRealTimers() })

describe('one press of Send', () => {
  it('prepares the message under its idempotency key, then sends exactly what was prepared', async () => {
    const answer = unwrap(await brokerApi.send({}, INPUT))
    expect(commands()).toEqual([SEND_COMMANDS.prepare, SEND_COMMANDS.execute])
    expect(argsOf(SEND_COMMANDS.prepare)[0]).toEqual({
      requestId: KEY,
      request: {
        connectionId: 'c1',
        topic: { tenant: 'shop', namespace: 'orders', topic: 'created', persistent: true },
        // The body goes as the person wrote it: its long number keeps every digit.
        payload: '{"id":18446744073709551615}',
        payloadEncoding: 'json',
        key: 'order-77',
        keyEncoding: 'utf8',
        properties: [{ key: 'traceparent', value: '00-ab-cd-01' }],
        eventTimeMs: null,
      },
    })
    // The confirmation goes straight back: nothing on the page stands between the two.
    expect(argsOf(SEND_COMMANDS.execute)[0]).toEqual({ request: { requestId: KEY, confirmationToken: 'one-time-token' } })
    expect(answer).toMatchObject({
      // A plain send's topic is the one the person chose: no other "where it really went".
      outcome: 'ACKED', ledger_id: KEY, topic: null, code: null, traceparent: '00-ab-cd-01',
      identity: { 'x-penguin-id': 'penguin-019a0000-0000-7000-8000-00000000000a', source: { 'x-penguin-id': 'auto' } },
    })
    // A u64 ledger id stays digits.
    expect(answer.receipt).toEqual({
      protocol: 'pulsar', producer_name: 'penguin-panel-<session>-019a0000-0000-7000-8000-000000000001', sequence_id: '41',
      ledger_id: '18446744073709551615', entry_id: '7', partition: null, batch_index: null,
    })
  })

  it('a text body goes as UTF-8, and no key is no key', async () => {
    await brokerApi.send({}, { ...INPUT, content_type: 'text', body: 'plain words', key: null, properties: undefined, topic: 'orders' })
    expect(argsOf(SEND_COMMANDS.prepare)[0]).toMatchObject({
      request: {
        topic: { tenant: 'public', namespace: 'default', topic: 'orders', persistent: true },
        payload: 'plain words', payloadEncoding: 'utf8', key: null, properties: [],
      },
    })
  })

  it('the same press again is answered with the row it was sent under, and nothing is sent', async () => {
    stand(SEND_COMMANDS.prepare, () => wire.replayed)
    const answer = unwrap(await brokerApi.send({}, INPUT))
    expect(commands()).toEqual([SEND_COMMANDS.prepare])
    expect(answer).toMatchObject({ outcome: 'REPLAYED', ledger_id: KEY, code: null })
    expect(answer.receipt).toMatchObject({ ledger_id: '118', entry_id: '7', sequence_id: '41' })
  })

  it('a refusal before anything left is REFUSED in its code, with no row and no execute', async () => {
    stand(SEND_COMMANDS.prepare, () => wire.refused)
    const answer = unwrap(await brokerApi.send({}, INPUT))
    expect(commands()).toEqual([SEND_COMMANDS.prepare])
    expect(answer).toMatchObject({ outcome: 'REFUSED', ledger_id: null, code: 'KEY_CONTENT_CONFLICT', receipt: null, identity: null, topic: null })
  })

  it('a key whose send is unknown or still going is answered on that send\'s row, never as refused before anything went out', async () => {
    const refusing = (code: string) => () => ({ ...wire.refused, requestId: KEY, error: { code, message: 'm', retryable: false, mayHavePublished: code === 'OUTCOME_UNKNOWN' } })
    stand(SEND_COMMANDS.prepare, refusing('OUTCOME_UNKNOWN'))
    expect(unwrap(await brokerApi.send({}, INPUT))).toMatchObject({ outcome: 'UNKNOWN', ledger_id: KEY, code: 'OUTCOME_UNKNOWN', reason: 'm', receipt: null })
    stand(SEND_COMMANDS.prepare, refusing('ALREADY_SENDING'))
    expect(unwrap(await brokerApi.send({}, INPUT))).toMatchObject({ outcome: 'REFUSED', ledger_id: KEY, code: 'ALREADY_SENDING', reason: 'm', receipt: null })
    expect(commands()).toEqual([SEND_COMMANDS.prepare, SEND_COMMANDS.prepare])
  })

  it('a receipt that never came is UNKNOWN, on its ledger row', async () => {
    stand(SEND_COMMANDS.execute, () => wire.unknown)
    const answer = unwrap(await brokerApi.send({}, INPUT))
    // Its identity is on its ledger row's page, with the rest of what went out.
    expect(answer).toMatchObject({ outcome: 'UNKNOWN', ledger_id: KEY, code: 'unknownSendOutcome', receipt: null, identity: null, topic: null })
  })

  it('refused after the confirmation is NOT_SENT, on its ledger row', async () => {
    stand(SEND_COMMANDS.execute, () => ({ ...wire.unknown, status: 'rejected', error: { code: 'topicNotFound', message: 'gone', retryable: false, mayHavePublished: false } }))
    expect(unwrap(await brokerApi.send({}, INPUT))).toMatchObject({ outcome: 'NOT_SENT', ledger_id: KEY, code: 'topicNotFound', reason: 'gone' })
  })

  it('another send on this connection a moment ago is RATE_LIMITED at once, never tried again; the confirmation is cancelled', async () => {
    stand(SEND_COMMANDS.execute, () => ({ ...wire.unknown, status: 'awaitingConfirmation', error: { code: 'rateLimited', message: 'too soon', retryable: true, mayHavePublished: false } }))
    stand(SEND_COMMANDS.cancel, () => ({ ...wire.unknown, status: 'cancelledBeforeSend', error: null }))
    expect(unwrap(await brokerApi.send({}, INPUT))).toMatchObject({ outcome: 'REFUSED', code: 'rateLimited', reason: 'too soon', receipt: null })
    expect(commands()).toEqual([SEND_COMMANDS.prepare, SEND_COMMANDS.execute, SEND_COMMANDS.cancel])
    expect(argsOf(SEND_COMMANDS.cancel)).toEqual(argsOf(SEND_COMMANDS.execute))
  })

  it('a declared schema or a topic that is no topic is refused here, and nothing reaches Rust', async () => {
    const declared = unwrap(await brokerApi.send({}, { ...INPUT, declared_schema: { kind: 'JSON', definition: '{}' } }))
    expect(declared).toMatchObject({ outcome: 'REFUSED', code: 'declaredSchema' })
    expect(await brokerApi.send({}, { ...INPUT, topic: 'a/b' })).toMatchObject({ ok: false, code: 'invalidTopic' })
    expect(ipc.calls).toEqual([])
  })

  it('no answer from Rust is no answer: a failure, never an outcome', async () => {
    stand(SEND_COMMANDS.execute, () => { throw new Error('ipc lost') })
    expect(await brokerApi.send({}, INPUT)).toMatchObject({ ok: false, message: 'ipc lost' })
  })
})

describe('Penguin\'s check before anything is sent (send_check.rs)', () => {
  /** Rust's warnings refusal: what stops the owner's press until the go-on, as `send_prepare_checked` answers it. */
  const WARNED = {
    ...wire.blocked,
    error: { ...wire.blocked.error, code: 'SEND_CHECK_WARNINGS', message: 'Not sent yet: 3 warnings to look at first (see check).' },
    check: {
      warnings: [
        { rule: 'placeholder.angleWord', at: { in: 'body', pointer: '/at' }, found: '<HH:mm>' },
        { rule: 'placeholder.todo', at: { in: 'key' }, found: 'TODO' },
        { rule: 'property.traceparent', at: { in: 'property', name: 'traceparent' }, found: '00-ab-cd-01' },
      ],
      notes: ['noContract'],
      ackDigest: 'warnings-digest',
    },
  }

  it('a blocked prepare answers REFUSED with its findings and never executes', async () => {
    stand(SEND_COMMANDS.prepare, () => wire.blocked)
    const answer = unwrap(await brokerApi.send({}, INPUT))
    expect(commands()).toEqual([SEND_COMMANDS.prepare])
    expect(answer).toMatchObject({
      outcome: 'REFUSED', ledger_id: null, code: 'SEND_CHECK_BLOCKED', reason: wire.blocked.error.message,
      receipt: null, identity: null, topic: null, check: wire.blocked.check,
    })
    // Blocking first, then the warnings refused with them: where each is and by which rule.
    expect(answer.violations).toEqual([
      { path: '/id', keyword: 'placeholder.wholeAngle', level: 'block', where: 'body', found: '<新 UUID>' },
      { path: '/at', keyword: 'placeholder.angleWord', level: 'warn', where: 'body', found: '<HH:mm>' },
    ])
  })

  it('a warnings refusal answers REFUSED with its findings and never executes', async () => {
    stand(SEND_COMMANDS.prepare, () => WARNED)
    const answer = unwrap(await brokerApi.send({}, INPUT))
    expect(commands()).toEqual([SEND_COMMANDS.prepare])
    expect(answer).toMatchObject({ outcome: 'REFUSED', ledger_id: null, code: 'SEND_CHECK_WARNINGS', receipt: null, check: WARNED.check })
    // The key and a property are named as such, never as a place in the body.
    expect(answer.violations).toEqual([
      { path: '/at', keyword: 'placeholder.angleWord', level: 'warn', where: 'body', found: '<HH:mm>' },
      { path: '', keyword: 'placeholder.todo', level: 'warn', where: 'key', found: 'TODO' },
      { path: 'traceparent', keyword: 'property.traceparent', level: 'warn', where: 'property', found: '00-ab-cd-01' },
    ])
  })

  it('a contract finding speaks with its schema keyword\'s words, and keeps what the schema expects', async () => {
    const contract = { rule: 'contract.pattern', at: { in: 'body', pointer: '/payload/code' }, expected: '^[0-9]{6}$' }
    stand(SEND_COMMANDS.prepare, () => ({ ...wire.blocked, check: { blocking: [contract], ackDigest: 'contract-digest' } }))
    expect(unwrap(await brokerApi.send({}, INPUT)).violations).toEqual([
      { path: '/payload/code', keyword: 'pattern', level: 'block', where: 'body', expected: '^[0-9]{6}$' },
    ])
  })

  it('an owner ack is passed as ownerAck', async () => {
    await brokerApi.send({}, INPUT)
    await brokerApi.send({}, { ...INPUT, owner_ack: wire.blocked.check.ackDigest })
    const [plain, goOn] = argsOf(SEND_COMMANDS.prepare)
    // Only the owner's go-on carries one: a plain press never does.
    expect(plain!.ownerAck).toBeUndefined()
    expect(goOn).toEqual({ requestId: KEY, request: plain!.request, ownerAck: wire.blocked.check.ackDigest })
  })
})

describe('the sends ledger', () => {
  it('lists through Rust with the page\'s filters, newest first, each row as the pages read it', async () => {
    stand(SEND_COMMANDS.list, () => wire.page)
    const page = unwrap(await brokerApi.listSends({}, { state: 'UNKNOWN', undecided: true, connection_id: 'c1', after: 'x', limit: 200 }))
    expect(argsOf(SEND_COMMANDS.list)[0]).toEqual({
      query: { state: 'UNKNOWN', undecided: true, connectionId: 'c1', topic: undefined, after: 'x', limit: 200 },
    })
    expect(page.next_after).toBeNull()
    const [sent, unknown] = page.items
    expect(sent).toMatchObject({
      id: KEY, idempotency_key: KEY, state: 'ACKED', connection_id: 'c1', connection_version: 1, size_bytes: 8,
      has_pending_bytes: false, safe_error: null, resolution: null, created_at_ms: 5, updated_at_ms: 5,
      identity: { 'x-penguin-id': 'penguin-first', source: { 'x-penguin-id': 'auto' } },
    })
    expect(sent!.receipt).toMatchObject({ ledger_id: '118', sequence_id: '41' })
    // An UNKNOWN has no receipt, and its reason is in the page's words.
    expect(unknown).toMatchObject({ state: 'UNKNOWN', receipt: null, safe_error: 'Result unknown: it may or may not have arrived. It will not be sent again.' })
  })

  it('"All states" asks Rust for no state, never an empty one it would refuse', async () => {
    stand(SEND_COMMANDS.list, () => wire.page)
    unwrap(await brokerApi.listSends({}, { state: '', limit: 25 }))
    expect(argsOf(SEND_COMMANDS.list)[0]).toEqual({
      query: { state: undefined, undecided: undefined, connectionId: undefined, topic: undefined, after: undefined, limit: 25 },
    })
  })

  it('one row, or not found', async () => {
    stand(SEND_COMMANDS.get, (args) => (args.requestId === KEY ? wire.page.items[0] : null))
    expect(unwrap(await brokerApi.getSend({}, KEY)).id).toBe(KEY)
    expect(await brokerApi.getSend({}, 'nobody')).toMatchObject({ ok: false, status: 404, code: 'NOT_FOUND' })
  })

  it('a decision is written by Rust, and a refused one keeps Rust\'s code', async () => {
    stand(SEND_COMMANDS.resolve, () => wire.resolved)
    const row = unwrap(await brokerApi.resolveSend({}, wire.resolved.requestId, 'ABANDONED'))
    expect(argsOf(SEND_COMMANDS.resolve)[0]).toEqual({ requestId: wire.resolved.requestId, resolution: 'ABANDONED' })
    expect(row).toMatchObject({ state: 'UNKNOWN', resolution: 'ABANDONED', updated_at_ms: 20 })
    stand(SEND_COMMANDS.resolve, () => { throw { code: 'CONFLICT', message: 'this send was already resolved', retryable: false } })
    expect(await brokerApi.resolveSend({}, KEY, 'ABANDONED')).toMatchObject({ ok: false, status: 409, message: 'this send was already resolved' })
  })
})

describe('a receipt', () => {
  it('is the broker\'s native fields, a partition and a batch index only when there is one', () => {
    expect(receiptOf('ledger=9;entry=3;partition=2;batchIndex=4;batchSize=5;ackSet=;firstChunk=', 2, 'p', '0')).toEqual({
      protocol: 'pulsar', producer_name: 'p', sequence_id: '0', ledger_id: '9', entry_id: '3', partition: 2, batch_index: 4,
    })
    expect(receiptOf(null, null, null, null)).toBeNull()
  })

  it('a row only carries one when it was sent', () => {
    const unknown = wire.page.items[1] as LedgerRow
    expect(rowOf({ ...unknown, messageId: 'ledger=1;entry=2' }).receipt).toBeNull()
  })
})
