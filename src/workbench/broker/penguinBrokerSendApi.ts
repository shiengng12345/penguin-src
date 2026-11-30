// Sending and the sends ledger on Penguin's send path (src-tauri/src/broker/commands/send.rs and sends.rs).
//
// One press of Send is one `send`: `broker_send_prepare` freezes the message in Rust (its fingerprint, its
// confirmation) and `broker_send_execute` sends exactly that, with the confirmation handed straight back. Nothing
// the page does in between can change what goes. The page's idempotency key is the send's `request_id`, so the
// same press again is answered by Rust from its row: a sent one is REPLAYED, an UNKNOWN or one under way is refused,
// and nothing is ever sent twice by itself.
//
// Rule 0 of phase0/exact-number-ipc.md: every number on these commands is a time, a length or a version; the
// broker's 64-bit ids ride as text (`messageId`, `sequenceId`) and stay digits in the receipt.
import { invoke } from '@tauri-apps/api/core'

import type {
  BrokerResolution, BrokerResult, BrokerSendAnswer, BrokerSendInput, BrokerSendRow,
} from './brokerApi'
import { brokerFailure, topicRef } from './brokerApi'
import { knownReasonWords } from './brokerReasons'
import { t } from '../lib/i18n'
import type { BrokerSendList, BrokerJsonObject, SendCheckWire } from './brokerTypes'
import { checkViolations } from './sendCheck'

// --- Rust's shapes ------------------------------------------------------------------------------

interface SendError { code: string; message: string; retryable: boolean; mayHavePublished: boolean }
interface SentIdentity { id: string; source: 'user' | 'auto' }

/** `send_ledger::SendLedgerRow`. */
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
  identity: SentIdentity | null
  traceparent: string | null
  resolution: 'CONFIRMED_SENT' | 'ABANDONED' | null
  createdAt: number
  updatedAt: number
  /** False on a row from before Penguin kept a one-partition topic's partition: its null partition is "not recorded". */
  partitionRecorded?: boolean
}

interface PrepareAnswer {
  requestId: string
  status: string
  confirmationToken: string | null
  error: SendError | null
  identity?: SentIdentity
  replay?: LedgerRow | null
  /** On every admitted prepare, and on a refusal of Penguin's check (`SEND_CHECK_BLOCKED` / `SEND_CHECK_WARNINGS`). */
  check?: SendCheckWire
}

interface ExecuteAnswer {
  requestId: string
  status: 'accepted' | 'rejected' | 'unknownOutcome' | 'awaitingConfirmation' | string
  messageId: string | null
  partition: number | null
  producerName: string | null
  error: SendError | null
  sequenceId?: string
}

export const SEND_COMMANDS = {
  prepare: 'broker_send_prepare',
  execute: 'broker_send_execute',
  cancel: 'broker_cancel_send',
  list: 'broker_list_sends',
  get: 'broker_get_send',
  resolve: 'broker_resolve_send',
} as const

// --- the page's shapes ----------------------------------------------------------------------------

const ok = <T>(data: T): BrokerResult<T> => ({ ok: true, data, status: 200 })

/** The page reads the identity by its one property name. */
const identityOf = (identity: SentIdentity | null | undefined): BrokerSendAnswer['identity'] =>
  identity ? { 'x-penguin-id': identity.id, source: { 'x-penguin-id': identity.source } } : null

/** `ledger=…;entry=…;partition=…;batchIndex=…` (binary.rs `format_message_id`) as the receipt's native fields. */
export function receiptOf(
  messageId: string | null,
  partition: number | null,
  producerName: string | null,
  sequenceId: string | null | undefined,
): BrokerJsonObject | null {
  if (messageId === null) return null
  const field = (name: string): string | null => new RegExp(`(?:^|;)${name}=(-?\\d+)(?:;|$)`).exec(messageId)?.[1] ?? null
  const batch = field('batchIndex')
  // Digits, never a rounded number: a ledger id is a u64.
  return {
    protocol: 'pulsar',
    producer_name: producerName,
    sequence_id: sequenceId ?? null,
    ledger_id: field('ledger'),
    entry_id: field('entry'),
    // Pulsar's "not partitioned" is null, not partition zero.
    partition: partition === null || partition < 0 ? null : partition,
    batch_index: batch === null || batch.startsWith('-') ? null : Number(batch),
  }
}

/** A refusal's words: Penguin's code when it has words of its own, else Rust's sentence. */
const wordsOf = (error: Pick<SendError, 'code' | 'message'>): string => knownReasonWords(error.code, error.message) ?? error.message

export function rowOf(row: LedgerRow): BrokerSendRow {
  return {
    id: row.requestId,
    idempotency_key: row.requestId,
    state: row.state,
    fence_epoch: 1,
    void_token: null,
    content_digest_hex: row.payloadSha256,
    connection_id: row.connectionId,
    connection_version: row.configVersion,
    token_purpose: row.tokenVersion === null ? null : 'SEND',
    token_version: row.tokenVersion,
    topic: row.topic,
    size_bytes: row.payloadLength,
    // The prepared bytes live only in memory until the one execute: nothing is kept to send again.
    has_pending_bytes: false,
    receipt: row.state === 'ACKED' ? receiptOf(row.messageId, row.partition, row.producerName, row.sequenceId) : null,
    safe_error: row.errorCode === null ? null : wordsOf({ code: row.errorCode, message: row.errorMessage ?? '' }),
    duplicate_digest_hex: null,
    identity: identityOf(row.identity),
    event_name: null,
    event_version: null,
    event_id: null,
    traceparent: row.traceparent,
    compat_group: null,
    resolution: row.resolution,
    created_at_ms: row.createdAt,
    updated_at_ms: row.updatedAt,
    partition_recorded: row.partitionRecorded === true,
  }
}

/**
 * `topic` is where an event really went (the catalog's topic); a plain send goes where the person said, so it is
 * null, as are an event's ids. The identity rides with what has a receipt; every row's is on its ledger page.
 */
function answer(over: Partial<BrokerSendAnswer> & Pick<BrokerSendAnswer, 'outcome'>): BrokerSendAnswer {
  return {
    ledger_id: null, receipt: null, code: null, reason: null, topic: null, identity: null,
    event_id: null, traceparent: null, violations: [], rows: [], ...over,
  }
}

/** A refusal of Penguin's check carries what it found, and the digest only the owner's go-on may name. */
const refused = (error: Pick<SendError, 'code' | 'message'>, check?: SendCheckWire): BrokerSendAnswer =>
  answer({ outcome: 'REFUSED', code: error.code, reason: error.message, ...(check ? { violations: checkViolations(check), check } : {}) })

/** Penguin's producer declares no schema (Rust refuses a schema-producing topic): refused here, nothing reaches Rust. */
const DECLARED_SCHEMA = 'declaredSchema'

// --- the calls --------------------------------------------------------------------------------------

/** One press of Send: prepare, then execute what was prepared. A thrown error is no answer: the key stays. */
export async function send(input: BrokerSendInput): Promise<BrokerResult<BrokerSendAnswer>> {
  const ref = topicRef(input.topic ?? '')
  if (ref === null) return brokerFailure('invalidTopic', t('broker.topic.badName'))
  if (input.declared_schema !== undefined) return ok(refused({ code: DECLARED_SCHEMA, message: t('broker.refusal.declaredSchema') }))
  const request = {
    connectionId: input.connection_id,
    topic: { tenant: ref.tenant, namespace: ref.namespace, topic: ref.topic, persistent: ref.persistent },
    payload: input.body ?? '',
    payloadEncoding: input.content_type === 'text' ? 'utf8' : 'json',
    key: input.key ?? null,
    keyEncoding: 'utf8',
    properties: input.properties ?? [],
    eventTimeMs: null,
  }
  // `ownerAck` is the owner's go-on past the check; Rust refuses it inside an AI call.
  const prepared = await invoke<PrepareAnswer>(SEND_COMMANDS.prepare, { request, requestId: input.idempotency_key, ownerAck: input.owner_ack })
  if (prepared.replay) {
    const row = rowOf(prepared.replay)
    return ok(answer({ outcome: 'REPLAYED', ledger_id: row.id, receipt: row.receipt, identity: row.identity, traceparent: row.traceparent }))
  }
  if (prepared.error !== null) {
    // An earlier press under this key may be in the topic: unknown (a person decides, on its row) or still going. This
    // press sent nothing, but it was never "refused before anything went out": both answer on that row.
    const { code, message } = prepared.error
    if (code === 'OUTCOME_UNKNOWN' || code === 'ALREADY_SENDING') {
      return ok(answer({ outcome: code === 'OUTCOME_UNKNOWN' ? 'UNKNOWN' : 'REFUSED', ledger_id: prepared.requestId, code, reason: message }))
    }
    return ok(refused(prepared.error, prepared.check))
  }
  // Rust answers one or the other: neither is a broken answer, never a guess that the send can go.
  if (prepared.confirmationToken === null) throw new TypeError(`${SEND_COMMANDS.prepare} answered neither a confirmation nor a refusal`)
  const confirmation = { requestId: prepared.requestId, confirmationToken: prepared.confirmationToken }
  const executed = await invoke<ExecuteAnswer>(SEND_COMMANDS.execute, { request: confirmation })
  if (executed.status === 'awaitingConfirmation') {
    // Another send on this connection a moment ago (rate limit): nothing left. Refused at once, as the reference
    // answers RATE_LIMITED, never tried again by itself; the confirmation goes, so this row can never send later.
    await invoke(SEND_COMMANDS.cancel, { request: confirmation })
    return ok(refused(executed.error ?? { code: 'rateLimited', message: '' }))
  }
  const ledgerId = prepared.requestId
  if (executed.status === 'accepted') {
    return ok(answer({
      outcome: 'ACKED', ledger_id: ledgerId, identity: identityOf(prepared.identity), traceparent: traceparentOf(input),
      receipt: receiptOf(executed.messageId, executed.partition, executed.producerName, executed.sequenceId),
    }))
  }
  const error = executed.error ?? { code: 'internal', message: '' }
  return ok(answer({
    outcome: executed.status === 'unknownOutcome' ? 'UNKNOWN' : 'NOT_SENT', ledger_id: ledgerId, code: error.code, reason: error.message,
  }))
}

const traceparentOf = (input: BrokerSendInput): string | null =>
  input.properties?.find((one) => one.key.toLowerCase() === 'traceparent')?.value ?? null

export interface SendQuery { state?: string; undecided?: boolean; connection_id?: string; topic?: string; after?: string; limit?: number }

export async function listSends(query: SendQuery): Promise<BrokerResult<BrokerSendList>> {
  const page = await invoke<{ items: LedgerRow[]; nextAfter: string | null }>(SEND_COMMANDS.list, {
    query: {
      // The ledger page's "All states" is an empty filter; Rust refuses a state it does not know, '' included.
      state: query.state === '' ? undefined : query.state, undecided: query.undecided, connectionId: query.connection_id, topic: query.topic,
      after: query.after, limit: query.limit,
    },
  })
  return ok({ items: page.items.map(rowOf), next_after: page.nextAfter })
}

export async function getSend(id: string): Promise<BrokerResult<BrokerSendRow>> {
  const row = await invoke<LedgerRow | null>(SEND_COMMANDS.get, { requestId: id })
  return row === null ? brokerFailure('NOT_FOUND', t('broker.sends.missing'), 404) : ok(rowOf(row))
}

/** A person's decision on an UNKNOWN. It sends nothing. */
export async function resolveSend(id: string, resolution: BrokerResolution): Promise<BrokerResult<BrokerSendRow>> {
  return ok(rowOf(await invoke<LedgerRow>(SEND_COMMANDS.resolve, { requestId: id, resolution })))
}
