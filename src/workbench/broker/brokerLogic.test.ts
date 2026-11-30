import { describe, expect, it } from 'vitest'

import type { BrokerConnection, BrokerTopicState } from './brokerApi'
import {
  adminDetailOf, connectionChoice, formatDigits, lines, subscriptionRows, listedRows, maskRows, maskRules, maskedParts,
  namedRows, nativeValue, partitionParent, sends, sendStatusKey, sendTone, shortTopic, wholeNumber,
} from './brokerLogic'

describe('names', () => {
  it('a topic reads by its last part; only digits make a partition', () => {
    expect(shortTopic('persistent://t/n/orders')).toBe('orders')
    expect(partitionParent('persistent://t/n/orders-partition-12')).toBe('persistent://t/n/orders')
    const notPartitions = ['persistent://t/n/orders', 'persistent://t/n/o-partition-', 'persistent://t/n/o-partition-x']
    for (const topic of notPartitions) expect(partitionParent(topic)).toBeNull()
  })

  it('a Pulsar inside its page: stopped by its stop time, read-only as Penguin keeps it, admin reads by its admin address', () => {
    const row: BrokerConnection = {
      id: 'c', name: 'QAT', environment: 'qat', service_url: 'pulsar://h:6650', admin_url: null, status: 'ACTIVE', read_only: true, last_status: 'unknown',
      version: 1, stopped_at_ms: 5, mask_rules: [], send_token_version: 0, read_token_version: 0, default_namespace: 'public/default', send_any_topic: true,
    }
    // Nothing a page inside a Pulsar reads names a site or an environment kind of Penguin's own.
    expect(connectionChoice(row)).toEqual({ id: 'c', name: 'QAT', stopped: true, readOnly: true, anyTopic: true, adminReads: false, defaultNamespace: 'public/default' })
    expect(connectionChoice({ ...row, stopped_at_ms: null, admin_url: 'http://h:8080' })).toMatchObject({ stopped: false, adminReads: true })
    // A send starts only on a Pulsar that is neither stopped nor read-only.
    expect(sends(connectionChoice(row))).toBe(false)
    expect(sends(connectionChoice({ ...row, stopped_at_ms: null }))).toBe(false)
    expect(sends(connectionChoice({ ...row, stopped_at_ms: null, read_only: false }))).toBe(true)
  })
})

describe('native values', () => {
  it('what the broker did not send, or sent as a sentinel, is unsupported and never zero', () => {
    expect(nativeValue('msgInCounter', undefined)).toEqual({ kind: 'unsupported' })
    expect(nativeValue('msgInCounter', null)).toEqual({ kind: 'unsupported' })
    expect(nativeValue('msgInCounter', -1)).toEqual({ kind: 'unsupported', raw: '-1' })
    expect(nativeValue('msgInCounter', { nested: 1 })).toEqual({ kind: 'unsupported' })
  })

  it('a 64-bit counter stays the broker\'s digits, grouped but never rounded', () => {
    expect(nativeValue('msgInCounter', '18446744073709551615')).toEqual({ kind: 'digits', text: '18446744073709551615' })
    expect(formatDigits('18446744073709551615')).toBe('18,446,744,073,709,551,615')
    expect(nativeValue('type', '18446744073709551615')).toEqual({ kind: 'text', text: '18446744073709551615' })
    expect(nativeValue('msgInCounter', '-1')).toEqual({ kind: 'text', text: '-1' })
  })

  it('a real zero stays a zero, and a time of zero means never', () => {
    expect(nativeValue('msgInCounter', 0)).toEqual({ kind: 'number', value: 0 })
    expect(nativeValue('lastAckedTimestamp', 0)).toEqual({ kind: 'never' })
    expect(nativeValue('lastAckedTimestamp', 1_700_000_000_000)).toEqual({ kind: 'time', ms: 1_700_000_000_000 })
    expect(nativeValue('isDurable', false)).toEqual({ kind: 'bool', value: false })
    expect(nativeValue('type', 'Shared')).toEqual({ kind: 'text', text: 'Shared' })
  })

  it('subscriptions keep their name beside their numbers', () => {
    const state = (consumers: unknown) => ({
      native: { subscriptions: { a: { msgBacklog: 1 } } },
      summary: { subscriptions: { support: 'supported', value: [{ name: 'a', consumers }] } },
    }) as unknown as BrokerTopicState
    expect(subscriptionRows(state({ support: 'supported', value: 2 }))?.[0]?.consumers).toBe(2)
    expect(subscriptionRows(state({ support: 'unsupported' }))?.[0]?.consumers).toBeUndefined()
    expect(namedRows({ a: { msgBacklog: 1 } })).toEqual([{ name: 'a', msgBacklog: 1 }])
    expect(namedRows({})).toEqual([])
  })

  it('rows that are not records are not shown as rows: the list reads as unsupported', () => {
    expect(listedRows([{ producerName: 'p' }])).toEqual([{ producerName: 'p' }])
    for (const malformed of [undefined, 'x', { producerName: 'p' }, [{ producerName: 'p' }, null], [1]]) {
      expect(listedRows(malformed)).toBeNull()
    }
    for (const malformed of [undefined, [1], { a: null }, { a: 3 }]) expect(namedRows(malformed)).toBeNull()
  })
})

describe('refusals', () => {
  it('an address detail comes only from its own field, and a malformed one is none', () => {
    const detail = { list: 'brokers', host: 'broker-3.internal', words: 'the broker broker-3.internal is not trusted' }
    expect(adminDetailOf({ admin_detail: detail })).toEqual(detail)
    expect(adminDetailOf({ admin_detail: { words: 'w', list: 'other', host: 3 } }))
      .toEqual({ list: null, host: null, words: 'w' })
    expect(adminDetailOf({ other: 1 })).toBeNull()
    expect(adminDetailOf({ admin_detail: { list: 'brokers' } })).toBeNull()
    expect(adminDetailOf(undefined)).toBeNull()
  })
})

describe('masked values', () => {
  it('stand apart in the text, and only whole masked values do', () => {
    expect(maskedParts('{\n  "password": "***",\n  "note": "a***b"\n}')).toEqual([
      { text: '{\n  "password": ', masked: false },
      { text: '"***"', masked: true },
      { text: ',\n  "note": "a***b"\n}', masked: false },
    ])
  })
})

describe('form values', () => {
  it('lists and rules', () => {
    expect(lines(' a\n\n b \n')).toEqual(['a', 'b'])
    const rows = [
      { kind: 'exact', key: ' password ' },
      { kind: 'contains', key: 'token' },
      { kind: 'exact', key: ' ' },
    ] as const
    expect(maskRules([...rows])).toEqual([{ exact: 'password' }, { contains: 'token' }])
    expect(maskRows([{ exact: 'a' }, { contains: 'b' }]))
      .toEqual([{ kind: 'exact', key: 'a' }, { kind: 'contains', key: 'b' }])
  })

  it('whole numbers', () => {
    expect(wholeNumber('12', 1)).toBe(12)
    expect(wholeNumber('0', 1)).toBeNull()
    expect(wholeNumber('0', 0)).toBe(0)
    for (const text of ['', '-1', '1.5', 'a', '99999999999999999999']) expect(wholeNumber(text, 0)).toBeNull()
  })

  it('a decision says more than the state', () => {
    expect(sendStatusKey({ state: 'UNKNOWN', resolution: null })).toBe('UNKNOWN')
    expect(sendStatusKey({ state: 'UNKNOWN', resolution: 'ABANDONED' })).toBe('ABANDONED')
    expect(sendTone('UNKNOWN')).toBe('warning')
    expect(sendTone('ACKED')).toBe('success')
    expect(sendTone('VOIDED')).toBe('neutral')
  })
})
