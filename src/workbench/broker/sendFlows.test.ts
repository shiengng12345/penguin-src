import { describe, expect, it } from 'vitest'

import type { BrokerSendAnswer, BrokerSendRow } from './brokerApi'
import type { SendEvent } from './sendFlow'
import {
  flowAt, flowOfLedger, flowsAwaitingLedger, flowsElsewhere, flowsUnsettled, sendFlowsReducer, startSendFlows,
  type SendFlows,
} from './sendFlows'

const A = 'qat\norders'
const B = 'qat\npayments'
const UNKNOWN: BrokerSendAnswer = {
  outcome: 'UNKNOWN',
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
}
const NONE = startSendFlows('k1')
const at = (flows: SendFlows, address: string, event: SendEvent, spare = 'spare'): SendFlows =>
  sendFlowsReducer(flows, { type: 'flow', at: address, spare, event })
const sent = (flows: SendFlows, address: string, spare?: string): SendFlows =>
  at(flows, address, { type: 'send_started' }, spare)
const answered = (flows: SendFlows, address: string, answer: BrokerSendAnswer): SendFlows =>
  at(flows, address, { type: 'answered', answer, request: null, nextKey: 'next' })

describe('the sends a page has made', () => {
  it('a target with no send yet shows the fresh key, and has nothing to show elsewhere', () => {
    expect(flowAt(NONE, A).idempotencyKey).toBe('k1')
    expect(flowsElsewhere(NONE, B)).toEqual([])
  })

  it('no two targets ever start under one key: the first to send takes the fresh one', () => {
    const flows = sent(NONE, A, 'k2')
    expect(flowAt(flows, A).idempotencyKey).toBe('k1')
    expect(flowAt(flows, B).idempotencyKey).toBe('k2')
    // A second event at A takes no key: B still gets the one it was shown.
    expect(flowAt(at(flows, A, { type: 'no_answer', message: 'lost' }, 'k3'), B).idempotencyKey).toBe('k2')
  })

  it('a send keeps its flow at the target it went to, whatever the page is on now', () => {
    const flows = sent(NONE, A)
    expect(flowAt(flows, A).busy).toBe('sending')
    expect(flowAt(flows, B).busy).toBeNull()
  })

  it('an answer for one target lands there and only there, and shows from any other target', () => {
    const flows = answered(sent(NONE, A), A, UNKNOWN)
    expect(flowAt(flows, A).answer).toBe(UNKNOWN)
    expect(flowAt(flows, B).answer).toBeNull()
    expect(flowsElsewhere(flows, B).map(([address]) => address)).toEqual([A])
    expect(flowsElsewhere(flows, A)).toEqual([])
  })

  it('a result from another target shows until the person is done with it', () => {
    const flows = answered(sent(NONE, A, 'k2'), A, UNKNOWN)
    const done = sendFlowsReducer(flows, { type: 'dismissed', at: A })
    expect(flowsElsewhere(done, B)).toEqual([])
    expect(flowAt(done, A).idempotencyKey).toBe('k2')
  })

  it('a key asked for before any send is kept by that target', () => {
    const flows = at(NONE, A, { type: 'new_key', nextKey: 'chosen' }, 'k2')
    expect(flowAt(flows, A).idempotencyKey).toBe('chosen')
    expect(flowAt(flows, B).idempotencyKey).toBe('k2')
    expect(flowsElsewhere(flows, B)).toEqual([])
  })
})

describe('what only this page knows', () => {
  const unsettled = (flows: SendFlows): string[] => flowsUnsettled(flows, []).map(([address]) => address)

  it('on its way, with no answer, or an UNKNOWN; an ACK is settled', () => {
    expect(unsettled(sent(NONE, A))).toEqual([A])
    expect(unsettled(at(sent(NONE, A), A, { type: 'no_answer', message: 'lost' }))).toEqual([A])
    expect(unsettled(answered(sent(NONE, A), A, { ...UNKNOWN, outcome: 'ACKED' }))).toEqual([])
  })

  it('an UNKNOWN stays here until a read of the ledger has returned its row, or a person has decided it', () => {
    const flows = answered(sent(NONE, A), A, UNKNOWN)
    expect(flowsAwaitingLedger(flows, []).map(([address]) => address)).toEqual([A])
    expect(flowsAwaitingLedger(flows, ['other'])).toHaveLength(1)
    expect(flowsAwaitingLedger(flows, ['l'])).toEqual([])
    expect(flowsUnsettled(flows, ['l'])).toEqual([])
    const row = { id: 'l', resolution: 'ABANDONED' } as BrokerSendRow
    const decided = at(flows, A, { type: 'decided', row, nextKey: 'next' })
    expect(flowsAwaitingLedger(decided, [])).toEqual([])
  })

  it('a target counts only its own settled sends, so a send elsewhere reads nothing again here', () => {
    const flows = answered(sent(NONE, A), A, { ...UNKNOWN, outcome: 'ACKED' })
    expect(flowAt(flows, A).settled).toBe(1)
    expect(flowAt(flows, B).settled).toBe(0)
  })

  it('a dismissed target counts again from nothing, so the next settled send still moves its count', () => {
    const settled = answered(sent(NONE, A), A, { ...UNKNOWN, outcome: 'ACKED' })
    const dismissed = sendFlowsReducer(settled, { type: 'dismissed', at: A })
    expect(flowAt(dismissed, A).settled).toBe(0)
    expect(flowAt(answered(sent(dismissed, A), A, { ...UNKNOWN, outcome: 'ACKED' }), A).settled).toBe(1)
  })

  it('every answer counts as settled, so the ledger is read again; starting does not', () => {
    expect(sent(NONE, A).settled).toBe(0)
    expect(answered(sent(NONE, A), A, UNKNOWN).settled).toBe(1)
    expect(at(sent(NONE, A), A, { type: 'no_answer', message: 'lost' }).settled).toBe(1)
  })

  it('a decision on a row\'s own page reaches the send it is part of, and asks the ledger again either way', () => {
    const flows = answered(sent(NONE, A), A, UNKNOWN)
    expect(flowOfLedger(flows, 'l')).toBe(flows.byAddress[A])
    expect(flowOfLedger(flows, 'other')).toBeUndefined()
    const row = { id: 'l', resolution: 'ABANDONED' } as BrokerSendRow
    const event = { type: 'decided', row, nextKey: 'next' } as const
    const decided = sendFlowsReducer(flows, { type: 'ledger', ledgerId: 'l', event })
    expect(flowAt(decided, A).decided).toEqual({ l: row })
    expect(decided.settled).toBe(flows.settled + 1)
    const notOurs = sendFlowsReducer(flows, { type: 'ledger', ledgerId: 'other', event })
    expect(flowAt(notOurs, A).decided).toEqual({})
    expect(notOurs.settled).toBe(flows.settled + 1)
  })
})
