import { describe, expect, it } from 'vitest'

import type {
  BrokerSendAnswer, BrokerSendInput, BrokerSendRow, BrokerSendRowAnswer,
} from './brokerApi'
import {
  asksAboutTopic, asksBeforeNewKey, isUndecided, keepsKey, namedViolations, sendFlight,
  sendFlowReducer, sendStatus, startSendFlow, stillRefused, type SendEvent, type SendFlow, type SendStatus,
} from './sendFlow'

const answer = (over: Partial<BrokerSendAnswer>): BrokerSendAnswer => ({
  outcome: 'ACKED',
  ledger_id: 'l',
  receipt: null,
  code: null,
  reason: null,
  topic: null,
  identity: null,
  event_id: null,
  traceparent: null,
  violations: [],
  rows: [],
  ...over,
})
const REQUEST: BrokerSendInput = {
  connection_id: 'c',
  topic: 't',
  idempotency_key: 'k1',
  content_type: 'json',
  body: '{}',
}
const ROW = { id: 'l', resolution: 'ABANDONED' } as BrokerSendRow
const answered = (over: Partial<BrokerSendAnswer>): SendEvent =>
  ({ type: 'answered', answer: answer(over), request: REQUEST, nextKey: 'k2' })
const play = (...events: SendEvent[]): SendFlow => events.reduce(sendFlowReducer, startSendFlow('k1'))

describe('what each server answer means for the flow', () => {
  const CASES: Array<[string, SendEvent[], SendStatus, 'k1' | 'k2']> = [
    ['nothing pressed yet', [], 'idle', 'k1'],
    ['on its way', [{ type: 'send_started' }], 'sending', 'k1'],
    ['an ACK takes a new key for the next message', [answered({})], 'ACKED', 'k2'],
    ['a replay is definite too', [answered({ outcome: 'REPLAYED' })], 'REPLAYED', 'k2'],
    ['an UNKNOWN keeps the key, so a second press cannot send twice',
      [answered({ outcome: 'UNKNOWN' })], 'UNKNOWN', 'k1'],
    ['a message that did not leave', [answered({ outcome: 'NOT_SENT' })], 'NOT_SENT', 'k2'],
    ['a refusal before anything went out', [answered({ outcome: 'REFUSED', code: 'NO_GRANT' })], 'REFUSED', 'k2'],
    ['a lost answer keeps the key', [{ type: 'no_answer', message: 'x' }], 'NO_ANSWER', 'k1'],
    ['a possible duplicate keeps the key for Send anyway',
      [answered({ outcome: 'REFUSED', code: 'POSSIBLE_DUPLICATE' })], 'POSSIBLE_DUPLICATE', 'k1'],
    ['a missing topic keeps the key for the confirmation',
      [answered({ outcome: 'REFUSED', code: 'TOPIC_MISSING' })], 'REFUSED', 'k1'],
    // This press sent nothing, but the key's earlier send may be in the topic: never "refused".
    ['a press while the key\'s send is still going is its own outcome, and keeps the key',
      [answered({ outcome: 'REFUSED', code: 'ALREADY_SENDING' })], 'ALREADY_SENDING', 'k1'],
    ['a press under a key whose send is unknown is unknown, whatever outcome it rode in',
      [answered({ outcome: 'REFUSED', code: 'OUTCOME_UNKNOWN' })], 'UNKNOWN', 'k1'],
  ]

  it.each(CASES)('%s', (_name, events, status, key) => {
    const flow = play(...events)
    expect(sendStatus(flow)).toBe(status)
    expect(flow.idempotencyKey).toBe(key)
  })

  it('every code that may mean a message is out keeps the key', () => {
    const maybeOut = [
      'OUTCOME_UNKNOWN', 'OUTCOME_CHANGED', 'ALREADY_SENDING', 'KEY_CONTENT_CONFLICT', 'POSSIBLE_DUPLICATE',
    ]
    for (const code of maybeOut) {
      expect(keepsKey({ outcome: 'REFUSED', code })).toBe(true)
    }
    expect(keepsKey({ outcome: 'REFUSED', code: 'NO_GRANT' })).toBe(false)
  })

  it('pressing again on an UNKNOWN leaves its panel on screen and says why nothing went', () => {
    const refused = answered({ outcome: 'REFUSED', code: 'OUTCOME_UNKNOWN', reason: 'decided by a person' })
    const flow = play(answered({ outcome: 'UNKNOWN' }), { type: 'send_started' }, refused)
    expect(sendStatus(flow)).toBe('UNKNOWN')
    expect(flow.note).toEqual({ reason: 'decided by a person', code: 'OUTCOME_UNKNOWN' })
    expect(flow.idempotencyKey).toBe('k1')
  })

  it('a decision closes the UNKNOWN, and the next message takes a new key', () => {
    const flow = play(answered({ outcome: 'UNKNOWN' }), { type: 'decided', row: ROW, nextKey: 'k2' })
    expect(flow.decided).toEqual({ l: ROW })
    expect(flow.idempotencyKey).toBe('k2')
    expect(asksBeforeNewKey(flow)).toBe(false)
  })

  it('a new key asks first only while the screen shows the send may be out', () => {
    expect(asksBeforeNewKey(play(answered({ outcome: 'UNKNOWN' })))).toBe(true)
    expect(asksBeforeNewKey(play(answered({ outcome: 'REFUSED', code: 'ALREADY_SENDING' })))).toBe(true)
    expect(asksBeforeNewKey(play({ type: 'no_answer', message: 'x' }))).toBe(false)
    expect(asksBeforeNewKey(play(answered({})))).toBe(false)
  })

  it('a topic the server cannot find asks a person, and the request is kept as sent', () => {
    for (const code of ['TOPIC_MISSING', 'TOPIC_NOT_CHECKED']) {
      const flow = play(answered({ outcome: 'REFUSED', code }))
      expect(asksAboutTopic(flow)).toBe(true)
      expect(flow.request).toBe(REQUEST)
    }
    expect(asksAboutTopic(play(answered({})))).toBe(false)
  })

  it('a busy server keeps the key, shows no lost answer and leaves the flight at the start', () => {
    const flow = play({ type: 'send_started' }, { type: 'validation_busy', message: 'busy' })
    expect(flow).toMatchObject({ busy: null, idempotencyKey: 'k1', failure: null, answer: null })
    expect(flow.note).toEqual({ reason: 'busy', code: 'VALIDATION_BUSY' })
    expect(sendFlight(sendStatus(flow))).toEqual({ place: 'start', ending: 'none' })
    expect(sendFlowReducer(flow, { type: 'send_started' }).note).toBeNull()
  })

  it('a busy server leaves an earlier receipt on screen, with the busy words beside it', () => {
    const acked = play(answered({ receipt: { ledger_id: 1 } }))
    const flow = sendFlowReducer(acked, { type: 'validation_busy', message: 'busy' })
    expect(sendStatus(flow)).toBe('ACKED')
    expect(flow.answer?.receipt).toEqual({ ledger_id: 1 })
    expect(flow.note?.code).toBe('VALIDATION_BUSY')
    expect(flow.idempotencyKey).toBe('k2')
  })

  it('a busy server leaves an open UNKNOWN and an earlier lost answer in view', () => {
    const busy = { type: 'validation_busy', message: 'busy' } as const
    expect(isUndecided(play(answered({ outcome: 'UNKNOWN' }), busy))).toBe(true)
    expect(play({ type: 'no_answer', message: 'lost' }, busy).failure).toBe('lost')
  })

  it('a schema that cannot name a field leaves no row with an empty path', () => {
    const notListed = { path: '', keyword: 'not_listed' }
    const root = { path: '', keyword: 'type' }
    expect(namedViolations([notListed])).toEqual([])
    expect(namedViolations([root])).toEqual([root])
  })

  it('a refusal pressed on an UNKNOWN keeps what it names about the address', () => {
    const admin_detail = { list: 'brokers' as const, host: 'h', words: 'w' }
    const refused = answered({ outcome: 'REFUSED', code: 'OUTCOME_UNKNOWN', reason: 'r', admin_detail })
    expect(play(answered({ outcome: 'UNKNOWN' }), refused).note)
      .toEqual({ reason: 'r', code: 'OUTCOME_UNKNOWN', admin_detail })
  })

  it('a check refusal takes a new key', () => {
    for (const code of ['SEND_CHECK_BLOCKED', 'SEND_CHECK_WARNINGS']) {
      // It sent nothing and claimed no key in Rust; a corrected message goes under the new one.
      const flow = play(answered({ outcome: 'REFUSED', ledger_id: null, code }))
      expect(flow.idempotencyKey, code).toBe('k2')
      // The go-on resends the refused request itself, under its own key.
      expect(flow.request, code).toBe(REQUEST)
    }
  })

  it('a go-on past the check is offered only while the message on screen is the refused one', () => {
    const flow = play(answered({ outcome: 'REFUSED', ledger_id: null, code: 'SEND_CHECK_BLOCKED' }))
    // Under the target's next key it is still that message.
    expect(stillRefused(flow, { ...REQUEST, idempotency_key: 'k2' })).toBe(true)
    for (const edited of [{ body: '{"id":"fixed"}' }, { key: 'k' }, { properties: [{ key: 'p', value: 'v' }] }]) {
      expect(stillRefused(flow, { ...REQUEST, ...edited }), JSON.stringify(edited)).toBe(false)
    }
    // Nothing that would send, or nothing refused.
    expect(stillRefused(flow, null)).toBe(false)
    expect(stillRefused(startSendFlow('k1'), REQUEST)).toBe(false)
  })

  it('a go-on that ends unknown, or with no answer, stays on the key it went under: pressing again cannot send a second copy', () => {
    const refused = answered({ outcome: 'REFUSED', ledger_id: null, code: 'SEND_CHECK_BLOCKED' })
    // The go-on resends the refused request (key k1) while the target has moved on to k2.
    const goOn = { ...REQUEST, owner_ack: 'digest' }
    const started: SendEvent = { type: 'send_started', key: 'k1' }
    // Under way, the target names the key in flight (the queue view's ticket takes it).
    expect(play(refused, started).idempotencyKey).toBe('k1')
    const after = (event: SendEvent): SendFlow => play(refused, started, event)
    expect(after({ type: 'answered', answer: answer({ outcome: 'UNKNOWN' }), request: goOn, nextKey: 'k3' }).idempotencyKey).toBe('k1')
    expect(after({ type: 'answered', answer: answer({ outcome: 'REFUSED', code: 'ALREADY_SENDING' }), request: goOn, nextKey: 'k3' }).idempotencyKey).toBe('k1')
    expect(after({ type: 'no_answer', message: 'lost' }).idempotencyKey).toBe('k1')
    // Sent: the next message takes a new key, as after any definite answer.
    expect(after({ type: 'answered', answer: answer({}), request: goOn, nextKey: 'k3' }).idempotencyKey).toBe('k3')
  })

})

describe('a decision on an UNKNOWN', () => {
  const unknown = answered({ outcome: 'UNKNOWN' })

  it('holds the target while it runs, and lets go when it is decided', () => {
    const running = play(unknown, { type: 'resolve_started', ledgerId: 'l' })
    expect(running.busy).toBe('resolving')
    expect(sendStatus(running)).toBe('UNKNOWN')
    const done = sendFlowReducer(running, { type: 'decided', row: ROW, nextKey: 'k2' })
    expect(done).toMatchObject({ busy: null, decided: { l: ROW }, idempotencyKey: 'k2' })
  })

})

describe('a send to two versions', () => {
  const row = (version: string, over: Partial<BrokerSendRowAnswer> = {}): BrokerSendRowAnswer => ({
    event_version: version,
    topic: `T.${version}`,
    outcome: 'UNKNOWN',
    ledger_id: `l-${version}`,
    receipt: null,
    code: null,
    reason: null,
    ...over,
  })
  const both = answered({ outcome: 'UNKNOWN', ledger_id: 'l-v1', topic: 'T.v1', rows: [row('v1'), row('v2')] })
  const decide = (id: string): SendEvent => ({ type: 'decided', row: { ...ROW, id }, nextKey: 'k2' })

  it('a decision closes only its row; the next open one speaks; a decided UNKNOWN is still no arrival', () => {
    const one = play(both, decide('l-v1'))
    expect(one.decided).toHaveProperty('l-v1')
    expect(isUndecided(one)).toBe(true)
    expect(one.answer!.ledger_id).toBe('l-v2')
    expect(one.idempotencyKey).toBe('k1')
    const all = sendFlowReducer(one, decide('l-v2'))
    expect(isUndecided(all)).toBe(false)
    expect(all.idempotencyKey).toBe('k2')
    expect(sendFlight(sendStatus(all)).place).toBe('middle')
  })

})

describe('the animation reads the same state', () => {
  it.each<[SendStatus, string, string]>([
    ['idle', 'start', 'none'],
    ['sending', 'middle', 'none'],
    ['ACKED', 'end', 'arrived'],
    ['REPLAYED', 'end', 'arrived'],
    ['UNKNOWN', 'middle', 'unknown'],
    ['NO_ANSWER', 'middle', 'no_answer'],
    ['NOT_SENT', 'start', 'not_sent'],
    ['REFUSED', 'start', 'refused'],
    ['POSSIBLE_DUPLICATE', 'start', 'refused'],
    ['ALREADY_SENDING', 'middle', 'already_sending'],
  ])('%s rests at %s and ends as %s', (status, place, ending) => {
    expect(sendFlight(status)).toEqual({ place, ending })
  })

  it('nothing but an ACK ever reaches the end', () => {
    const statuses: SendStatus[] = [
      'idle', 'sending', 'UNKNOWN', 'NOT_SENT', 'REFUSED', 'NO_ANSWER', 'POSSIBLE_DUPLICATE', 'ALREADY_SENDING',
    ]
    for (const status of statuses) expect(sendFlight(status).place).not.toBe('end')
  })
})


describe("a refusal from Penguin's send path", () => {
  it('leaves nothing on the way and takes a new key, unless the key itself is what it is about', () => {
    const refused = (code: string): SendFlow => [
      { type: 'send_started' },
      { type: 'answered', answer: answer({ outcome: 'REFUSED', ledger_id: null, code, reason: 'why' }), request: REQUEST, nextKey: 'k2' },
    ].reduce((state, event) => sendFlowReducer(state, event as SendEvent), startSendFlow('k1'))
    // Refused before a confirmation: the key holds nothing, so the next message takes a new one.
    for (const code of ['readOnlyBlocked', 'targetNotAllowed', 'topicNotFound', 'declaredSchema']) {
      expect(refused(code)).toMatchObject({ busy: null, idempotencyKey: 'k2' })
      expect(sendStatus(refused(code))).toBe('REFUSED')
      expect(sendFlight('REFUSED').place).toBe('start')
    }
    // About the key and what it already holds: kept, so pressing again cannot send a second copy.
    for (const code of ['KEY_CONTENT_CONFLICT', 'ALREADY_SENDING', 'OUTCOME_UNKNOWN']) {
      expect(refused(code).idempotencyKey).toBe('k1')
    }
    expect(asksBeforeNewKey(refused('ALREADY_SENDING'))).toBe(true)
  })
})
