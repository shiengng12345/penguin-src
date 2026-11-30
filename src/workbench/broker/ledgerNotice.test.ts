import { describe, expect, it } from 'vitest'

import type { BrokerSendRow } from './brokerApi'
import { NOTHING_UNDECIDED, STUCK_AFTER_MS, readLedger } from './ledgerNotice'

const NOW = 1_000_000_000
const row = (over: Partial<BrokerSendRow>): BrokerSendRow =>
  ({ id: 'l', state: 'UNKNOWN', resolution: null, created_by: 'me', created_at_ms: NOW, ...over }) as BrokerSendRow
const answer = (items: BrokerSendRow[], next: string | null = null) =>
  ({ ok: true as const, data: { items, next_after: next } })
const NONE = answer([])

describe('what the ledger says a person still has to decide', () => {
  it('takes the server\'s rows as they are, and a full page says there may be more', () => {
    expect(readLedger(NOTHING_UNDECIDED, answer([row({})], 'next'), NONE, NOW)).toMatchObject({ more: true })
    expect(readLedger(NOTHING_UNDECIDED, answer([row({})]), NONE, NOW).more).toBe(false)
    expect(readLedger(NOTHING_UNDECIDED, answer([row({})]), NONE, NOW).rows).toHaveLength(1)
  })

  it('a SENDING row is stuck only once it is old: a send on its way now is not news', () => {
    const fresh = row({ id: 'fresh', state: 'SENDING', created_at_ms: NOW - STUCK_AFTER_MS + 1 })
    const old = row({ id: 'old', state: 'SENDING', created_at_ms: NOW - STUCK_AFTER_MS })
    expect(readLedger(NOTHING_UNDECIDED, NONE, answer([fresh, old]), NOW).stuck.map((one) => one.id)).toEqual(['old'])
  })

  it('a failed read of either keeps what was known and says so; the next good one clears it', () => {
    const known = readLedger(NOTHING_UNDECIDED, answer([row({})]), NONE, NOW)
    expect(readLedger(known, { ok: false }, NONE, NOW)).toMatchObject({ rows: known.rows, failed: true })
    const failed = readLedger(known, NONE, { ok: false }, NOW)
    expect(failed).toMatchObject({ rows: known.rows, failed: true })
    expect(readLedger(failed, NONE, NONE, NOW)).toMatchObject({ rows: [], failed: false })
  })

  it('remembers every row a read has returned, also once it is decided and gone', () => {
    const first = readLedger(NOTHING_UNDECIDED, answer([row({ id: 'a' })]), NONE, NOW)
    expect(readLedger(first, NONE, NONE, NOW).seen).toEqual(['a'])
  })
})
