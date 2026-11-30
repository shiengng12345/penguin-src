// The reference's sends (manifest `defaults.sends`, a state's `options.sends` and its scripted `sendAnswer`) at
// Penguin's send commands, in the shapes src-tauri/src/broker/commands/send.rs and sends.rs answer: the ledger rows
// (`broker_list_sends`, `broker_get_send`, `broker_resolve_send`) and one press of Send (`broker_send_prepare`, then
// `broker_send_execute`). The stand-in keeps Rust's rules where a page can see them: the request id IS the page's
// idempotency key, a send's identity is `x-penguin-id` (filled by the person, or a fresh one), an UNKNOWN becomes a
// row of the ledger under that key, and a decision is written once. It is fixture data, not a live service.

type InvokeArgs = Record<string, unknown>

/** Penguin's ledger row (`send_ledger::SendLedgerRow`). */
export interface LedgerRow {
  requestId: string
  state: 'ACKED' | 'SENDING' | 'UNKNOWN' | 'NOT_SENT'
  connectionId: string
  configVersion: number
  topic: string
  payloadLength: number
  payloadSha256: string
  messageId: string | null
  partition: number | null
  producerName: string | null
  sequenceId: string | null
  tokenVersion: number | null
  errorCode: string | null
  errorMessage: string | null
  identity: { id: string; source: 'user' | 'auto' } | null
  traceparent: string | null
  resolution: 'CONFIRMED_SENT' | 'ABANDONED' | null
  createdAt: number
  updatedAt: number
}

/** How the next press is answered, as the reference scripted its `POST /sends`. */
export type SendScript =
  | { kind: 'acked' }
  | { kind: 'replayed'; row: string }
  | { kind: 'refused'; code: string; message: string }
  | { kind: 'notSent'; code: string; message: string }
  | { kind: 'unknown' }
  | { kind: 'held' }
  | { kind: 'lost' }

/** The reference's automatic id (`…-019a…0a`) under Penguin's prefix. */
const AUTO_ID = 'penguin-019a0000-0000-7000-8000-00000000000a'
/** The reference's RECEIPT (ledger 118, entry 7, sequence 41), as Penguin's message id says it. */
const MESSAGE_ID = 'ledger=118;entry=7;partition=-1;batchIndex=-1;batchSize=-1;ackSet=;firstChunk='
const PRODUCER = 'penguin-qat-1'
const UNKNOWN_WORDS = 'The broker receipt was not confirmed. The message may have been published; do not retry automatically.'

/**
 * Penguin's id of a reference row. Its ledger id IS its idempotency key, so a row goes under the reference's key;
 * the reference's two default rows shared one key, so the UNKNOWN takes the next one.
 */
export const PENGUIN_ID: Readonly<Record<string, string>> = {
  'c1111111-1111-4111-8111-111111111111': '019a0000-0000-7000-8000-000000000001',
  'c2222222-2222-4222-8222-222222222222': '019a0000-0000-7000-8000-000000000002',
}

/** A reference ledger row (`sendRow`) as Penguin's: its id is its key, its identity Penguin's one property. */
export function rowOfReference(row: Record<string, unknown>): LedgerRow {
  const state = String(row.state) as LedgerRow['state']
  const receipt = row.receipt as Record<string, unknown> | null
  return {
    requestId: PENGUIN_ID[String(row.id)] ?? String(row.id),
    state,
    connectionId: String(row.connection_id),
    configVersion: Number(row.connection_version ?? 3),
    topic: String(row.topic),
    payloadLength: Number(row.size_bytes ?? 0),
    payloadSha256: String(row.content_digest_hex ?? 'd'.repeat(64)),
    messageId: receipt === null ? null : MESSAGE_ID,
    partition: null,
    producerName: PRODUCER,
    sequenceId: receipt === null ? null : String(receipt.sequence_id),
    tokenVersion: (row.token_version as number | null) ?? null,
    errorCode: state === 'UNKNOWN' ? 'unknownSendOutcome' : null,
    errorMessage: state === 'UNKNOWN' ? UNKNOWN_WORDS : null,
    identity: row.identity ? { id: AUTO_ID, source: 'auto' } : null,
    traceparent: (row.traceparent as string | null) ?? null,
    resolution: (row.resolution as LedgerRow['resolution']) ?? null,
    createdAt: Number(row.created_at_ms),
    updatedAt: Number(row.updated_at_ms),
  }
}

const identityOf = (properties: Array<{ key: string; value: string }>) => {
  const typed = properties.find((one) => one.key.toLowerCase() === 'x-penguin-id' && one.value !== '')
  return typed ? { id: typed.value, source: 'user' as const } : { id: AUTO_ID, source: 'auto' as const }
}

/** Penguin's send and ledger commands over `sends` (changed in place, as the ledger would be). */
export function sendAnswers(sends: LedgerRow[], script: SendScript, now: number): Record<string, (args: InvokeArgs) => unknown> {
  let next: SendScript = script
  const pending = new Map<string, { connectionId: string; topic: string; size: number; identity: LedgerRow['identity']; traceparent: string | null }>()
  const row = (over: Partial<LedgerRow> & Pick<LedgerRow, 'requestId' | 'state'>): LedgerRow => ({
    connectionId: '', configVersion: 3, topic: '', payloadLength: 0, payloadSha256: 'd'.repeat(64), messageId: null, partition: null,
    producerName: PRODUCER, sequenceId: null, tokenVersion: 1, errorCode: null, errorMessage: null, identity: null, traceparent: null, resolution: null,
    createdAt: now, updatedAt: now, ...over,
  })
  return {
    broker_list_sends: (args) => {
      const query = args.query as { state?: string; undecided?: boolean; connectionId?: string; topic?: string; limit?: number }
      // As send_ledger.rs `state_sql`: a state it does not know ('' included) is refused, not read as "all".
      if (query.state !== undefined && !['ACKED', 'UNKNOWN', 'SENDING', 'NOT_SENT', 'VOIDED'].includes(query.state)) throw new Error('unknown send state')
      const items = sends.filter((one) => (!query.state || one.state === query.state) && (!query.undecided || one.resolution === null)
        && (!query.connectionId || one.connectionId === query.connectionId) && (!query.topic || one.topic === query.topic))
      return { items: items.slice(0, query.limit ?? 50), nextAfter: null }
    },
    broker_get_send: (args) => sends.find((one) => one.requestId === args.requestId) ?? null,
    broker_resolve_send: (args) => {
      const at = sends.findIndex((one) => one.requestId === args.requestId)
      if (at < 0) throw { code: 'NOT_FOUND', message: 'this send is not in the ledger', retryable: false }
      if (sends[at]!.state !== 'UNKNOWN' || sends[at]!.resolution !== null) throw { code: 'CONFLICT', message: 'only a send whose result is unknown can be resolved', retryable: false }
      sends[at] = { ...sends[at]!, resolution: args.resolution as LedgerRow['resolution'], updatedAt: now }
      return sends[at]
    },
    broker_send_prepare: (args) => {
      const key = String(args.requestId)
      const request = args.request as { connectionId: string; topic: { tenant: string; namespace: string; topic: string; persistent: boolean }; payload: string; properties: Array<{ key: string; value: string }> }
      const topic = `${request.topic.persistent ? 'persistent' : 'non-persistent'}://${request.topic.tenant}/${request.topic.namespace}/${request.topic.topic}`
      const identity = identityOf(request.properties)
      const answer = { requestId: key, status: 'awaitingConfirmation', expiresAt: now + 300_000, confirmationToken: 'one-time-token', preview: null, error: null, identity }
      if (next.kind === 'replayed') {
        const replay = sends.find((one) => one.requestId === (next as { row: string }).row) ?? null
        return { ...answer, status: 'accepted', expiresAt: null, confirmationToken: null, replay }
      }
      if (next.kind === 'refused') {
        return { ...answer, status: 'rejected', expiresAt: null, confirmationToken: null, identity: undefined, error: { code: next.code, message: next.message, retryable: false, mayHavePublished: false } }
      }
      const traceparent = request.properties.find((one) => one.key.toLowerCase() === 'traceparent')?.value ?? null
      pending.set(key, { connectionId: request.connectionId, topic, size: new TextEncoder().encode(request.payload).length, identity, traceparent })
      return answer
    },
    broker_send_execute: async (args) => {
      const key = String((args.request as { requestId: string }).requestId)
      const sent = pending.get(key)!
      const script = next
      next = { kind: 'acked' }
      const base = { requestId: key, startedAt: now, endedAt: now, messageId: null, partition: null, producerName: PRODUCER, closeConfirmed: null, error: null }
      const ledger = (state: LedgerRow['state'], over: Partial<LedgerRow> = {}): void => {
        sends.unshift(row({ requestId: key, state, connectionId: sent.connectionId, topic: sent.topic, payloadLength: sent.size, identity: sent.identity, traceparent: sent.traceparent, ...over }))
      }
      if (script.kind === 'held') return new Promise(() => undefined)
      if (script.kind === 'lost') {
        // The answer never reached the page; Rust's row is what recovery leaves of a send cut off: UNKNOWN.
        ledger('UNKNOWN', { errorCode: 'unknownSendOutcome', errorMessage: 'application restarted while a send was in flight' })
        throw new Error('the connection to Penguin closed before an answer arrived')
      }
      if (script.kind === 'unknown') {
        const error = { code: 'unknownSendOutcome', message: UNKNOWN_WORDS, retryable: false, mayHavePublished: true }
        ledger('UNKNOWN', { errorCode: error.code, errorMessage: error.message })
        return { ...base, status: 'unknownOutcome', error }
      }
      if (script.kind === 'notSent') {
        const error = { code: script.code, message: script.message, retryable: false, mayHavePublished: false }
        ledger('NOT_SENT', { errorCode: error.code, errorMessage: error.message })
        return { ...base, status: 'rejected', error }
      }
      ledger('ACKED', { messageId: MESSAGE_ID, sequenceId: '41' })
      return { ...base, status: 'accepted', messageId: MESSAGE_ID, closeConfirmed: true, sequenceId: '41' }
    },
    broker_cancel_send: (args) => ({ requestId: (args.request as { requestId: string }).requestId, status: 'cancelledBeforeSend', error: null }),
  }
}
