// The Broker reference shots' fixture data (docs/upgrade/reference/broker/manifest.json: `defaults`, each state's
// `fixture` and its recorded `exchanges`), answered at Penguin's Broker command boundary: the Tauri commands the
// adapter (src/workbench/broker/brokerApi.ts) calls, in the shapes src-tauri/src/broker answers them. The page, the
// adapter, the strict contract parsers and the store run end to end; only the desktop backend is stood in.
// The App's own start (app values, history, runtime) is fixture.ts's backend, which this wraps.
// The source product's name in fixture strings (a producer name) is Penguin's own here (`penguin-qat-1`).
// It is not a live service: every answer here is fixture data.
import { installIdenticalBackend } from './fixture'
import { sendAnswers, type LedgerRow, type SendScript } from './broker-sends-fixture'

type InvokeArgs = Record<string, unknown>
type Handler = (command: string, args?: InvokeArgs) => Promise<unknown>

export const QAT = 'b1111111-1111-4111-8111-111111111111'
export const UAT = 'b2222222-2222-4222-8222-222222222222'
export const ORDERS = 'persistent://shop/orders/created'
export const PAYMENTS = 'persistent://shop/orders/payment-settled'
export const CLICKS = 'persistent://shop/web/clicks'
/** The fixture's "now" (the reference's 1793500000000) the state read was observed at. */
const OBSERVED_AT = '2026-11-01T02:26:40.000Z'
const PRODUCER = 'penguin-qat-1'

/** A Pulsar as the reference row holds it (manifest `defaults.connections`), as the fields Penguin stores. */
export interface PulsarRow {
  id: string
  name: string
  /** Penguin's environment kind for the reference's environment code. */
  environment: 'qat' | 'uat'
  service: string
  admin: string
  stoppedAt: number | null
  /** The namespace the reference's topic list showed for it (its grants' namespace), Penguin's default namespace. */
  tenant: string
  namespace: string
}

export interface BrokerFixture {
  connections: PulsarRow[]
  /** Topic names per `tenant/namespace`; a string is the refusal the listing answers with (FORBIDDEN). */
  topics: Record<string, string[] | string>
  /** The state read: `default`, the 2-of-5 partitioned topic, every value unreported, or a refusal. */
  state: 'default' | 'partitioned' | 'unsupported' | { refused: string }
  /** The messages read (`broker_view_messages`), as the reference's `/topics/messages` data. */
  view: 'entry' | 'withheld' | Record<string, unknown>
  /** A save of a new Pulsar is refused with this conflict. */
  connectionConflict?: string
  /** The sends ledger (B2): the reference's sends as Penguin's rows (broker-sends-fixture.ts). */
  sends?: LedgerRow[]
  /** How the next press of Send is answered. */
  send?: SendScript
}

/** A frame as Rust's live view and search send it through their Channel; `null` ends the page's body. */
export type ChannelFrame = { event: string; data: string } | null
/** The live view's and search's Readers, stood in: each open's Channel, for a test to say frames through, as the
 *  reference's stream stub (support/brokerLive.ts) let its test say them. A `refuse` answers the next open. */
export interface ReaderStub {
  live: Array<{ onmessage(frame: ChannelFrame): void }>
  search: Array<{ onmessage(frame: ChannelFrame): void }>
  closed: string[]
  refuse: { code: string; message: string; retryable: boolean } | null
}

declare global {
  interface Window { __BROKER_FIXTURE__?: BrokerFixture; readerStub?: ReaderStub }
}

export const pulsar = (id: string, name: string, environment: 'qat' | 'uat', more: Partial<PulsarRow> = {}): PulsarRow => {
  const host = name.toLowerCase()
  return { id, name, environment, service: `pulsar+ssl://${host}.example.invalid:6651`, admin: `https://${host}.example.invalid:8443`, stoppedAt: null, tenant: 'shop', namespace: 'orders', ...more }
}

/** The reference's two default Pulsars: QAT, and UAT with sending stopped (its grant is on shop/web/clicks). */
export const DEFAULT_PULSARS = [pulsar(QAT, 'QAT', 'qat'), pulsar(UAT, 'UAT', 'uat', { stoppedAt: 1_793_500_000_000, namespace: 'web' })]
/** The reference's 45 Pulsars pulsar-00..44, UAT on even and QAT on odd. */
export const MANY_PULSARS = Array.from({ length: 45 }, (_, at) => pulsar(`b${String(at).padStart(7, '0')}-1111-4111-8111-111111111111`, `pulsar-${String(at).padStart(2, '0')}`, at % 2 ? 'qat' : 'uat'))

export const DEFAULT_FIXTURE: BrokerFixture = {
  connections: DEFAULT_PULSARS,
  topics: { 'shop/orders': [ORDERS, PAYMENTS], 'shop/web': [CLICKS] },
  state: 'default',
  view: 'entry',
}

// --- the recorded answers, in Penguin's shapes --------------------------------------------------

const envelope = (data: unknown) => ({ source: 'pulsar-admin-rest', observedAt: OBSERVED_AT, freshnessMs: 0, warnings: [], data })
const refusal = (code: string, message: string) => ({ source: 'pulsar-admin-rest', observedAt: OBSERVED_AT, freshnessMs: 0, warnings: [], error: { code, message, retryable: false } })

function connectionRow(row: PulsarRow) {
  return {
    id: row.id, kind: 'pulsar', environmentKind: row.environment, environmentFingerprint: 'f', configVersion: 3, name: row.name, color: 'blue',
    adminUrl: row.admin, brokerUrl: row.service, authType: 'jwt', secretHandleId: 'h', produceSecretHandleId: 'p',
    produceNamespaceAllowlist: [], produceTopicAllowlist: [], defaultTenant: row.tenant, defaultNamespace: row.namespace, readOnly: true,
    tlsVerify: true, tlsCaPath: null, timeoutMs: 10000, lastStatus: 'ok', lastCheckedAt: null, brokerVersion: null, capabilities: null, createdAt: 1, updatedAt: 1,
  }
}

const extras = (row: PulsarRow) => ({ connectionId: row.id, configVersion: 3, stoppedAt: row.stoppedAt, archivedAt: null, maskRules: [{ exact: 'password' }], readTokenVersion: 1, sendTokenVersion: 1 })

const POLICY = { status: 'known', value: { deletes: false, mode: 'delete_when_no_subscriptions', maxInactiveSeconds: 60, checkFrequencySeconds: 60, source: 'broker', partitionedMetadataDeleted: false, topicPolicyMayDiffer: false }, freshness: 'live', observedAt: OBSERVED_AT }
const NOT_ASKED = { status: 'notRequested', reason: 'not asked' }

/** The reference's STATE (1204 in, backlog 7, one producer, `billing` with 2 consumers), as Penguin's topic workspace. */
function workspace(fullName: string, kind: BrokerFixture['state']) {
  const unsupported = kind === 'unsupported'
  const partitioned = kind === 'partitioned'
  const consumer = { consumerName: 'c', address: null, clientVersion: null, availablePermits: null, unackedMessages: 1, lastAckedTimestamp: { state: 'unknown' }, lastConsumedTimestamp: { state: 'unknown' }, msgRateOut: 1.625, blockedOnUnackedMsgs: false }
  return {
    state: 'observed', fullName, partitioned, ageScope: 'measured',
    stats: unsupported
      ? {
        msgRateIn: null, msgRateOut: null, msgThroughputIn: null, msgThroughputOut: null, averageMsgSize: null, storageSize: null, backlogSize: null,
        msgInCounter: '-1', msgOutCounter: null, ownerBroker: null, publishers: null, oldestBacklogMessageAge: { state: 'unknown' }, subscriptions: [],
        statsRequestScope: { preciseBacklog: false, subscriptionBacklogSize: false, earliestTimeInBacklog: true, excludePublishers: false, excludeConsumers: false },
      }
      : {
        msgRateIn: 12.5, msgRateOut: 3.25, msgThroughputIn: null, msgThroughputOut: null, averageMsgSize: 412, storageSize: 496000, backlogSize: 0,
        msgInCounter: '1204', msgOutCounter: null, ownerBroker: null,
        publishers: [{ producerId: 1, producerName: PRODUCER, address: null, clientVersion: null, accessMode: 'Shared', msgRateIn: 12.5, msgThroughputIn: null, averageMsgSize: null, connectedSince: '2026-11-05T01:00:00Z', metadata: null }],
        oldestBacklogMessageAge: { state: 'unknown' },
        subscriptions: [{ name: 'billing', msgBacklog: 7, unackedMessages: 2, msgRateOut: 3.25, subType: { state: 'named', name: 'Shared' }, consumers: [consumer, { ...consumer, consumerName: 'd' }] }],
        statsRequestScope: { preciseBacklog: false, subscriptionBacklogSize: false, earliestTimeInBacklog: true, excludePublishers: false, excludeConsumers: false },
      },
    partitionCount: partitioned ? 5 : null, partitionsListed: partitioned ? 2 : null, metricsAreLowerBounds: partitioned,
    subscriptionAges: unsupported ? [] : [{ subscription: 'billing', age: { state: 'unknown' } }],
    internal: NOT_ASKED, inactivePolicy: NOT_ASKED, anomalies: [], indeterminate: [],
    observe: Object.fromEntries(['nonPersistentTopics', 'partitionMetadata', 'partitionedStats', 'latestSchema', 'schemaVersion', 'namespaceRetention', 'namespaceMessageTtl', 'namespaceBacklogQuotaMap'].map((key) => [key, NOT_ASKED])),
    statsElapsedMs: 12, observedAt: OBSERVED_AT,
  }
}

const NOTICE = 'This is a limited view, not a complete history.'
/** The reference's VIEW(): no entry, one of the outcomes. */
export const viewOutcome = (over: Record<string, unknown>) => ({ limited: true, notice: NOTICE, result: 'NOT_FOUND', entry: null, partitions: [], partitions_total: null, subscription: null, reason: null, ...over })
/** The reference's ENTRY: a JSON body with a masked value, an opaque body (hex on reveal, or withheld), an absent body. */
function entry(revealOpaque: boolean, withheld: boolean) {
  return {
    limited: true, notice: NOTICE, result: 'ENTRY',
    entry: {
      entry_id: '118:7', publish_time: '2026-11-05T01:02:03Z', producer_name: PRODUCER, properties: [{ key: 'tenant', value: 'shop' }], limits: [{ kind: 'batch_capped', shown: 2, total: 40 }],
      messages: [
        { index: 0, key: 'order-77', properties: [{ key: 'trace', value: 'abc' }, { key: 'api_password', value: '***' }], size: 96, sha256: 'a'.repeat(64), body: { kind: 'json', value: { note: 'visible-order-note-7f3', password: '***' }, text: '{"note":"visible-order-note-7f3","password":"***"}' } },
        { index: 1, key: null, properties: [], size: 2048, sha256: 'b'.repeat(64), body: { kind: 'opaque', size: 2048, hex: revealOpaque && !withheld ? 'deadbeef' : null, withheld } },
        { index: 2, key: null, properties: [], size: 0, sha256: 'c'.repeat(64), body: { kind: 'absent' } },
      ],
    },
    partitions: [], partitions_total: null, subscription: null, reason: null,
  }
}

const topicName = (fullName: string) => ({ fullName, shortName: fullName.split('/').pop()!, persistent: fullName.startsWith('persistent://'), partitioned: false })

/** Stands in Penguin's Broker commands over fixture.ts's backend (which answers the App's start). */
export function installBrokerBackend(theme: 'light' | 'dark'): void {
  installIdenticalBackend({ theme, envs: [] })
  const fixture = window.__BROKER_FIXTURE__ ?? DEFAULT_FIXTURE
  const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: Handler } }).__TAURI_INTERNALS__
  const base = internals.invoke
  const opened = new Map<string, boolean>()
  const answers: Record<string, (args: InvokeArgs) => unknown> = {
    broker_list_connections: () => fixture.connections.map(connectionRow),
    broker_list_connection_extras: () => fixture.connections.map(extras),
    broker_upsert_connection: () => {
      if (fixture.connectionConflict) throw { code: 'CONFLICT', message: fixture.connectionConflict, retryable: false }
      return null
    },
    broker_list_topic_names: (args) => {
      const listed = fixture.topics[`${String(args.tenant)}/${String(args.namespace)}`] ?? []
      return typeof listed === 'string' ? refusal('FORBIDDEN', listed) : envelope(listed.map(topicName))
    },
    broker_begin_topic_session: () => 'session-1',
    broker_open_topic: (args) => {
      const fullName = `${args.persistent === false ? 'non-persistent' : 'persistent'}://${String(args.tenant)}/${String(args.namespace)}/${String(args.topic)}`
      const partitioned = fixture.state === 'partitioned'
      opened.set(fullName, partitioned)
      return envelope({ state: 'opened', fullName, loadState: 'loaded', policy: POLICY, partitioned, partitionsListed: partitioned ? 5 : 0 })
    },
    broker_get_topic_workspace: (args) => {
      if (typeof fixture.state === 'object') return refusal('FORBIDDEN', fixture.state.refused)
      return envelope(workspace(`persistent://${String(args.tenant)}/${String(args.namespace)}/${String(args.topic)}`, fixture.state))
    },
    // Exact-number IPC: the request and the answer are JSON text (invokeExact.ts).
    broker_view_messages: (args) => {
      const request = JSON.parse(String(args.bodyText)) as { reveal_opaque?: boolean }
      const view = typeof fixture.view === 'object' ? fixture.view : entry(request.reveal_opaque === true, fixture.view === 'withheld')
      return JSON.stringify(view)
    },
    ...sendAnswers(fixture.sends ?? [], fixture.send ?? { kind: 'acked' }, Date.now()),
  }
  // The live view and search (src-tauri/src/broker/live): Rust refuses a topic its session does not hold opened.
  const stub: ReaderStub = { live: [], search: [], closed: [], refuse: null }
  window.readerStub = stub
  const notOpened = { code: 'TOPIC_NOT_OPENED', message: 'this topic was not opened in this session; open it first, then read', retryable: false }
  const openReaders = (topics: string[], into: ReaderStub['live'], channel: unknown, name: string): string => {
    if (!topics.every((topic) => opened.has(topic) || opened.get(topic.replace(/-partition-\d+$/, '')) === true)) throw notOpened
    if (stub.refuse) { const refusal = stub.refuse; stub.refuse = null; throw refusal }
    into.push(channel as ReaderStub['live'][number])
    return `${name}-${into.length}`
  }
  answers.broker_live_open = (args) => openReaders([String((args.input as { topic: string }).topic)], stub.live, args.onFrame, 'live')
  answers.broker_search_open = (args) => openReaders((JSON.parse(String(args.bodyText)) as { topics: string[] }).topics, stub.search, args.onFrame, 'search')
  answers.broker_live_ack = () => null
  answers.broker_live_close = (args) => { stub.closed.push(String(args.id)); return null }
  internals.invoke = async (command, args = {}) => {
    const answer = answers[command]
    return answer ? answer(args) : base(command, args)
  }
}
