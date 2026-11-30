// What the Broker's pages decide, without a page: names, the meaning of a native number, the words of a
// refusal. No catalog words here but through `t`.
import type { BrokerAdminDetail, BrokerConnection, BrokerMaskRule, BrokerSendRow, BrokerTopicState } from './brokerApi'
import type { Tone } from '../components/page'
import { getLanguage, t } from '../lib/i18n'
import { isRecord } from '../lib/isRecord'

/** The id a Penguin call carries, by name whatever its case. */
export const IDENTITY_NAMES = ['x-penguin-id'] as const
export const TRACEPARENT = 'traceparent'
const GENERATED = new Set<string>([...IDENTITY_NAMES, TRACEPARENT].map((name) => name.toLowerCase()))

/** A property that says who sent one message and when: written new each time, so it is not the message's content. */
export const isGeneratedProperty = (name: string): boolean => GENERATED.has(name.toLowerCase())

export const shortTopic = (topic: string): string => topic.slice(topic.lastIndexOf('/') + 1) || topic

/** The name before `-partition-N`. */
export function partitionParent(topic: string): string | null {
  const match = /^(.+)-partition-\d+$/.exec(topic)
  return match ? match[1]! : null
}

export interface BrokerConnectionChoice {
  id: string
  name: string
  stopped: boolean
  /** Penguin keeps it from sending: Rust would refuse every send, so none is offered. */
  readOnly?: boolean
  /** Made to send to any of its topics: read-only only while it has no send token, so setting one lets it send. */
  anyTopic?: boolean
  /** It has an admin address: topic lists, topic state and message lookup need one. */
  adminReads: boolean
  /** The namespace listed on entering it, when none was remembered. */
  defaultNamespace?: string
}

/** A Pulsar as the pages inside it read it. */
export const connectionChoice = (connection: BrokerConnection): BrokerConnectionChoice => ({
  id: connection.id,
  name: connection.name,
  stopped: connection.stopped_at_ms !== null,
  readOnly: connection.read_only,
  anyTopic: connection.send_any_topic,
  adminReads: connection.admin_url !== null,
  defaultNamespace: connection.default_namespace,
})

/** Whether a send may start here: not stopped, not read-only. */
export const sends = (connection: Pick<BrokerConnectionChoice, 'stopped' | 'readOnly'>): boolean =>
  !connection.stopped && connection.readOnly !== true

/** Why a read-only Pulsar sends nothing here, with a remedy only where one works: a send token frees a Pulsar made to
 *  send to any of its topics; one read-only by its own setting stays so whatever token it gets. */
export const readOnlyWords = (connection: Pick<BrokerConnectionChoice, 'name' | 'anyTopic'>): string =>
  t(connection.anyTopic === true ? 'broker.send.readOnlyToken' : 'broker.send.readOnly', { name: connection.name })

export type NativeValue =
  | { kind: 'unsupported'; raw?: string }
  | { kind: 'never' }
  | { kind: 'time'; ms: number }
  | { kind: 'number'; value: number }
  /** A whole number past what a browser number holds, as the broker's digits. */
  | { kind: 'digits'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'bool'; value: boolean }

const TIME_FIELDS = new Set(['lastConsumedTimestamp', 'lastAckedTimestamp', 'earliestMsgPublishTimeInBacklogs'])
/** Penguin sends a 64-bit counter as its digits (wire_u64): they stay digits, never a rounded number. */
const DIGITS = /^(0|[1-9]\d*)$/
const COUNTER_FIELDS = new Set(['msgInCounter', 'msgOutCounter', 'bytesInCounter', 'bytesOutCounter', 'storageSize', 'backlogSize', 'offloadedStorageSize'])

/**
 * One native value as it means. What the broker did not send, and its negative
 * sentinels, are unsupported, never zero; in a time field 0 is a fact (it has not
 * happened), not a date in 1970.
 */
export function nativeValue(key: string, value: unknown): NativeValue {
  if (value === undefined || value === null) return { kind: 'unsupported' }
  if (typeof value === 'boolean') return { kind: 'bool', value }
  if (typeof value === 'string') return COUNTER_FIELDS.has(key) && DIGITS.test(value) ? { kind: 'digits', text: value } : { kind: 'text', text: value }
  if (typeof value !== 'number' || !Number.isFinite(value)) return { kind: 'unsupported' }
  if (value < 0) return { kind: 'unsupported', raw: String(value) }
  if (TIME_FIELDS.has(key)) return value === 0 ? { kind: 'never' } : { kind: 'time', ms: value }
  return { kind: 'number', value }
}

/** Digits grouped as the page's language groups a number, every digit kept (BigInt never rounds). */
export function formatDigits(text: string): string {
  return BigInt(text).toLocaleString(getLanguage() === 'zh' ? 'zh-CN' : 'en-US')
}

export const NATIVE_TOPIC_FIELDS = [
  'msgRateIn', 'msgRateOut', 'msgThroughputIn', 'msgThroughputOut', 'msgInCounter', 'bytesInCounter', 'msgOutCounter',
  'bytesOutCounter', 'averageMsgSize', 'storageSize', 'backlogSize', 'publishRateLogged', 'offloadedStorageSize',
  'earliestMsgPublishTimeInBacklogs', 'waitingPublishers', 'deduplicationStatus', 'topicEpoch',
] as const
export const NATIVE_PUBLISHER_FIELDS = [
  'accessMode', 'msgRateIn', 'msgThroughputIn', 'averageMsgSize', 'connectedSince',
] as const
export const NATIVE_SUBSCRIPTION_FIELDS = [
  'type', 'msgBacklog', 'msgBacklogNoDelayed', 'backlogSize', 'unackedMessages', 'msgRateOut', 'msgThroughputOut',
  'msgRateExpired', 'msgDelayed', 'consumers', 'isDurable', 'isReplicated', 'lastConsumedTimestamp',
  'lastAckedTimestamp',
] as const

export type NativeRow = Record<string, unknown>

const typedConsumers = (state: BrokerTopicState, name: string): unknown => {
  const { support, value } = state.summary.subscriptions
  if (support !== 'supported' || !Array.isArray(value)) return undefined
  const row = value.find((item) => isRecord(item) && item.name === name)
  const consumers = isRecord(row) ? row.consumers : undefined
  return isRecord(consumers) && consumers.support === 'supported' ? consumers.value : undefined
}

/** Each subscription's native numbers, with its consumer count from the state's typed summary. */
export const subscriptionRows = (state: BrokerTopicState): NativeRow[] | null =>
  namedRows(state.native.subscriptions)?.map((row) => ({ ...row, consumers: typedConsumers(state, row.name) })) ?? null

/** The broker's list of publishers; null when what came is not a list of records, which this page cannot show. */
export const listedRows = (from: unknown): NativeRow[] | null =>
  Array.isArray(from) && from.every(isRecord) ? from : null

/** Subscriptions come keyed by name, and each keeps its name beside its numbers; null when that is not what came. */
export function namedRows(from: unknown): Array<NativeRow & { name: string }> | null {
  if (!isRecord(from)) return null
  const rows: Array<NativeRow & { name: string }> = []
  for (const [name, row] of Object.entries(from)) {
    if (!isRecord(row)) return null
    rows.push({ ...row, name })
  }
  return rows
}

/** A failed read's `details`: what it says about an address the connection does not trust. */
export function adminDetailOf(details: Record<string, unknown> | undefined): BrokerAdminDetail | null {
  const detail = details?.admin_detail
  if (!isRecord(detail) || typeof detail.words !== 'string') return null
  const list = detail.list === 'brokers' || detail.list === 'origins' ? detail.list : null
  return { list, host: typeof detail.host === 'string' ? detail.host : null, words: detail.words }
}

/** The text of a message with its masked values apart, so they can look masked. */
export function maskedParts(text: string): Array<{ text: string; masked: boolean }> {
  const parts = text.split(/("\*\*\*")/).filter((part) => part !== '')
  return parts.map((part) => ({ text: part, masked: part === '"***"' }))
}

export const lines = (text: string): string[] =>
  text.split('\n').map((line) => line.trim()).filter((line) => line !== '')

export interface MaskRow { kind: 'exact' | 'contains'; key: string }
export const maskRows = (rules: BrokerMaskRule[]): MaskRow[] =>
  rules.map((rule) => 'exact' in rule ? { kind: 'exact', key: rule.exact } : { kind: 'contains', key: rule.contains })
export const maskRules = (rows: MaskRow[]): BrokerMaskRule[] => rows
  .filter((row) => row.key.trim() !== '')
  .map((row) => row.kind === 'exact' ? { exact: row.key.trim() } : { contains: row.key.trim() })

/** A whole number as it is typed; null when it is not one. */
export function wholeNumber(text: string, minimum: number): number | null {
  if (!/^\d+$/.test(text.trim())) return null
  const value = Number(text.trim())
  return Number.isSafeInteger(value) && value >= minimum ? value : null
}

/** The word key of a ledger row, the resolution when a person has decided. */
export function sendStatusKey(row: Pick<BrokerSendRow, 'state' | 'resolution'>): string {
  return row.resolution ?? row.state
}
export function sendTone(status: string): Tone {
  if (status === 'ACKED' || status === 'CONFIRMED_SENT') return 'success'
  if (status === 'UNKNOWN' || status === 'ALREADY_SENDING') return 'warning'
  if (status === 'NOT_SENT' || status === 'REFUSED') return 'danger'
  return 'neutral'
}
