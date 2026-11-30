import { describe, expect, it } from 'vitest'

import type { BrokerSendRow, BrokerViewAnswer, BrokerViewedMessage } from './brokerApi'
import {
  NO_COMPARE, compareReducer, diffCounts, diffMessages, sampleAddress, sampleMessage,
  type PinnedMessage,
} from './messageDiff'
import { receiptOf } from './penguinBrokerSendApi'

const message = (text: string | null, over: Partial<BrokerViewedMessage> = {}): BrokerViewedMessage => ({
  index: 0, key: null, properties: [], size: 1, sha256: 'a',
  body: text === null ? { kind: 'absent' } : { kind: 'json', value: null, text },
  ...over,
})
const body = (left: string, right: string) => diffMessages(message(left), message(right)).body

describe('two messages by JSON path', () => {
  it('names the path of what changed, was added or was removed', () => {
    expect(body('{"a":{"b":1},"c":[1,2],"gone":true}', '{"a":{"b":2},"c":[1],"new":"x"}')).toEqual([
      { path: '$.a.b', kind: 'changed', left: '1', right: '2' },
      { path: '$.c[1]', kind: 'removed', left: '2', right: null },
      { path: '$.gone', kind: 'removed', left: 'true', right: null },
      { path: '$.new', kind: 'added', left: null, right: '"x"' },
    ])
  })

  it('the order of keys and the spaces are no difference', () => {
    expect(body('{"a":1, "b":2}', '{ "b":2,"a":1 }')).toEqual([])
  })

  it('two long numbers a browser would round alike still differ', () => {
    expect(body('{"id":12345678901234567890}', '{"id":12345678901234567891}')).toEqual([
      { path: '$.id', kind: 'changed', left: '12345678901234567890', right: '12345678901234567891' },
    ])
  })

  it('a string that looks like a number is not one, and a key with odd letters keeps its path readable', () => {
    expect(body('{"a":"1"}', '{"a":1}')).toEqual([{ path: '$.a', kind: 'changed', left: '"1"', right: '1' }])
    expect(body('{"a.b":1}', '{"a.b":2}')![0]!.path).toBe('$["a.b"]')
  })

  it('text holding what the parser marks numbers with cannot pass for a number', () => {
    expect(body('{"#":"1"}', '{"#":1}')).toEqual([{ path: '$["#"]', kind: 'changed', left: '"1"', right: '1' }])
    expect(body('{"x":{"#":"5"}}', '{"x":5}')).toEqual([{ path: '$.x', kind: 'changed', left: '{"#":"5"}', right: '5' }])
  })

  it('masked says not compared, even against the same or against nothing, and even for a whole object', () => {
    expect(body('{"p":"***"}', '{"p":"***"}')).toEqual([{ path: '$.p', kind: 'masked', left: '"***"', right: '"***"' }])
    expect(body('{"p":"***"}', '{"p":"plain"}')![0]!.kind).toBe('masked')
    expect(body('{"p":"***"}', '{"p":{"deep":1}}')![0]!.kind).toBe('masked')
    expect(body('{"p":"***"}', '{}')![0]!.kind).toBe('masked')
  })

  it('a masked value inside what is missing or of another shape is not compared, and is counted', () => {
    for (const [left, right] of [
      ['{"a":{"secret":"***"}}', '{}'],
      ['{}', '{"a":{"deep":["x",{"secret":"***"}]}}'],
      ['{"a":{"secret":"***"}}', '{"a":5}'],
      ['{"a":["***"]}', '{"a":{"b":1}}'],
    ]) {
      const diff = diffMessages(message(left!), message(right!))
      expect(diff.body!.map((row) => [row.path, row.kind])).toEqual([['$.a', 'masked']])
      expect(diffCounts(diff)).toEqual({ differences: 0, notCompared: 1 })
    }
  })

  it('a key named like what every object inherits, or written with escapes, is a plain key', () => {
    expect(body('{"constructor":1}', '{}')).toEqual([{ path: '$.constructor', kind: 'removed', left: '1', right: null }])
    expect(body('{"__proto__":1}', '{}')).toEqual([{ path: '$.__proto__', kind: 'removed', left: '1', right: null }])
    expect(body('{"\\u0023":"1"}', '{"#":1}')).toEqual([{ path: '$["#"]', kind: 'changed', left: '"1"', right: '1' }])
  })

  it('a side with no JSON body has its body not compared; the key and properties still are', () => {
    const diff = diffMessages(message(null, { key: 'a' }), message('{}', { key: 'b' }))
    expect(diff.body).toBeNull()
    expect(diff.properties).toEqual([{ path: 'key', kind: 'changed', left: 'a', right: 'b' }])
  })
})

describe('properties', () => {
  const properties = (rows: Record<string, string>) => Object.entries(rows).map(([key, value]) => ({ key, value }))

  it('the ids and trace stand in their own group, whatever their case', () => {
    const diff = diffMessages(
      message('{}', { properties: properties({ 'X-Penguin-Id': 'b', traceparent: 'c', tenant: 'one' }) }),
      message('{}', { properties: properties({ 'X-Penguin-Id': 'y', traceparent: 'x', tenant: 'two' }) }),
    )
    expect(diff.properties.map((row) => row.path)).toEqual(['tenant'])
    expect(diff.identity.map((row) => row.path)).toEqual(['X-Penguin-Id', 'traceparent'])
  })

  it('a masked property is not compared', () => {
    const diff = diffMessages(
      message('{}', { properties: properties({ token: '***' }) }),
      message('{}', { properties: properties({ token: '***' }) }),
    )
    expect(diff.properties).toEqual([{ path: 'token', kind: 'masked', left: '***', right: '***' }])
    expect(diffCounts(diff)).toEqual({ differences: 0, notCompared: 1 })
  })
})

// The receipt as the send history really gives it (`rowOf` builds it with `receiptOf`): its ids are digits.
const row = (over: Partial<BrokerSendRow>): BrokerSendRow => ({
  id: 'r', state: 'ACKED', connection_id: 'c', topic: 't', receipt: receiptOf('ledger=1;entry=2;partition=-1;batchIndex=-1', null, 'p', '0'), ...over,
}) as BrokerSendRow

describe('the last ACKED sample', () => {
  it('is read at its partition, and a receipt with no place is no address', () => {
    expect(sampleAddress(row({}))).toEqual({ topic: 't', ledgerId: 1, entryId: 2 })
    expect(sampleAddress(row({ receipt: receiptOf('ledger=118;entry=7;partition=3;batchIndex=-1', 3, 'p', '0') })))
      .toEqual({ topic: 't-partition-3', ledgerId: 118, entryId: 7 })
    expect(sampleAddress(row({ receipt: null }))).toBeNull()
  })

  it('takes only the digits a receipt carries: no number, no sign, nothing past what the read holds exactly', () => {
    for (const [ledger, entry] of [[1, 2], ['-1', '2'], ['1', ' 2'], ['1', '2.0'], ['18446744073709551615', '2']]) {
      expect(sampleAddress(row({ receipt: { ledger_id: ledger, entry_id: entry, partition: null } }))).toBeNull()
    }
  })

  const entry = (messages: BrokerViewedMessage[], limits: Array<Record<string, string>> = []) =>
    ({ result: 'ENTRY', entry: { entry_id: '1:2', messages, limits } }) as unknown as BrokerViewAnswer

  it('a message that cannot be read is unread', () => {
    expect(sampleMessage({ result: 'NOT_FOUND', entry: null } as unknown as BrokerViewAnswer, row({}))).toEqual({ problem: 'unread' })
    expect(sampleMessage(entry([]), row({}))).toEqual({ problem: 'unread' })
  })

  it('takes the receipt\'s place in the batch', () => {
    const two = message('{}', { index: 1 })
    const answer = entry([message('{}'), two])
    expect(sampleMessage(answer, row({ receipt: { batch_index: 1 } }))).toEqual({ message: two, entryId: '1:2' })
  })

  it('a place in a batch that cannot be told does not compare', () => {
    const noPlace = row({})
    expect(sampleMessage(entry([message('{}'), message('{}', { index: 1 })]), noPlace)).toEqual({ problem: 'batch_unknown' })
    expect(sampleMessage(entry([message('{}')], [{ kind: 'batch_capped' }]), noPlace)).toEqual({ problem: 'batch_unknown' })
    expect(sampleMessage(entry([message('{}')]), row({ receipt: { batch_index: 4 } }))).toEqual({ problem: 'batch_unknown' })
  })

  it('a single message with no place is that message', () => {
    const one = message('{}')
    expect(sampleMessage(entry([one]), row({}))).toEqual({ message: one, entryId: '1:2' })
  })
})

describe('what is pinned', () => {
  const pin: PinnedMessage = { entryId: '1:2', message: message('{}') }
  const pinned = compareReducer(NO_COMPARE, { type: 'pinned', pinned: pin })
  const against = { kind: 'message', entryId: '1:3', message: message('{}') } as const

  it('revocation clears the pin and the comparison, and says so', () => {
    const compared = compareReducer(pinned, { type: 'compared', forPin: pin, against })
    expect(compared.against).toBe(against)
    expect(compareReducer(compared, { type: 'revoked' })).toEqual({ pinned: null, against: null, revoked: true })
  })

  it('a read that comes back afterwards takes the notice away, and leaves a pin alone', () => {
    expect(compareReducer(compareReducer(pinned, { type: 'revoked' }), { type: 'read' })).toEqual(NO_COMPARE)
    expect(compareReducer(pinned, { type: 'read' })).toBe(pinned)
  })

  it('an answer for a pin taken away since lands nowhere', () => {
    const gone = compareReducer(pinned, { type: 'revoked' })
    expect(compareReducer(gone, { type: 'compared', forPin: pin, against })).toBe(gone)
    const repinned = compareReducer(pinned, { type: 'pinned', pinned: { ...pin } })
    expect(compareReducer(repinned, { type: 'compared', forPin: pin, against }).against).toBeNull()
  })

  it('pinning another one drops the last comparison', () => {
    const compared = compareReducer(pinned, { type: 'compared', forPin: pin, against })
    expect(compareReducer(compared, { type: 'pinned', pinned: { ...pin } }).against).toBeNull()
  })
})

describe('a right that goes, said again', () => {
  it('changes nothing the second time', () => {
    const once = compareReducer(NO_COMPARE, { type: 'revoked' })
    expect(once.revoked).toBe(true)
    expect(compareReducer(once, { type: 'revoked' })).toBe(once)
  })
})
