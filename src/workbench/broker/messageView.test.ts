import { describe, expect, it } from 'vitest'

import { NEW_VIEW, viewRead, viewedBodyText } from './messageView'

describe('the limited view asks only for a read the server can answer', () => {
  it('examine counts from an end, by a position from 1', () => {
    expect(viewRead(NEW_VIEW)).toEqual({ read: { kind: 'examine', from: 'earliest', position: 1 } })
    expect(viewRead({ ...NEW_VIEW, position: '0' })).toEqual({ problem: 'broker.view.badPosition' })
  })

  it('an exact entry takes whole numbers, and zero is a real entry', () => {
    const fields = { ...NEW_VIEW, mode: 'ledger_entry' as const, ledger: '118', entry: '0' }
    expect(viewRead(fields)).toEqual({ read: { kind: 'ledger_entry', ledger_id: 118, entry_id: 0 } })
    expect(viewRead({ ...fields, entry: 'x' })).toEqual({ problem: 'broker.view.badLedger' })
  })

  it('peek needs the name of a subscription', () => {
    const fields = { ...NEW_VIEW, mode: 'peek' as const, subscription: ' billing ', position: '2' }
    expect(viewRead(fields)).toEqual({ read: { kind: 'peek', subscription: 'billing', position: 2 } })
    expect(viewRead({ ...fields, subscription: ' ' })).toEqual({ problem: 'broker.view.badSubscription' })
  })
})

describe('a viewed body', () => {
  it('shows a long number as the server wrote it, laid out to read', () => {
    const body = { kind: 'json' as const, value: { id: 12345678901234567000 }, text: '{"id":12345678901234567890}' }
    expect(viewedBodyText(body)).toBe('{\n  "id": 12345678901234567890\n}')
  })

  it('with no text falls back to the value', () => {
    expect(viewedBodyText({ kind: 'json', value: { a: 1 } })).toBe('{\n  "a": 1\n}')
  })
})
