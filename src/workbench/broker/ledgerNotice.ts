// The server's ledger is the truth about what a person still has to decide. A send's page state can go
// with a reload, a change of module or a closed card; its row cannot, so this is what keeps it in view.
import type { BrokerSendRow } from './brokerApi'

/** The most the list route gives at once. */
export const NOTICE_PAGE = 200
/** A send still SENDING after this has probably lost its way. The server recovers it; a person should know. */
export const STUCK_AFTER_MS = 5 * 60_000

export interface UndecidedSends {
  rows: BrokerSendRow[]
  /** Sent a while ago, and still no answer from the broker. */
  stuck: BrokerSendRow[]
  /** The page was full, so there may be more than these. */
  more: boolean
  /** The last read failed: these are from the one before. */
  failed: boolean
  /** Every row a read has returned. Until then, only this page knows of an UNKNOWN it was answered. */
  seen: readonly string[]
}

export const NOTHING_UNDECIDED: UndecidedSends = { rows: [], stuck: [], more: false, failed: false, seen: [] }

type ListAnswer = { ok: true; data: { items: BrokerSendRow[]; next_after: string | null } } | { ok: false }

/** One answer of the ledger. A failed read keeps what was known: a warning never goes because a read did. */
export function readLedger(
  before: UndecidedSends,
  unknown: ListAnswer,
  sending: ListAnswer,
  now: number,
): UndecidedSends {
  if (!unknown.ok || !sending.ok) return { ...before, failed: true }
  const rows = unknown.data.items
  return {
    rows,
    stuck: sending.data.items.filter((row) => now - row.created_at_ms >= STUCK_AFTER_MS),
    more: unknown.data.next_after !== null,
    failed: false,
    seen: [...new Set([...before.seen, ...rows.map((row) => row.id)])],
  }
}
