// The Broker pages' calls, answered on this machine by Penguin's own Broker commands (src-tauri/src/broker). Every
// answer has the BrokerResult shape the pages read, so a refusal is said the same way everywhere. A token is read
// back only by the page that shows it (`tokenValue`); a message body is never kept by anything in this file.
//
// Invariant 9: a topic's state and messages are read only for a topic opened in this session. `openedTopic` opens it
// through `broker_open_topic` (the open rule) in the connection's session, and only then does `topicState` read
// `broker_get_topic_workspace` or `viewMessages` read `broker_view_messages`. Nothing reads a topic in the background.
//
// The live view and search read through Rust's Readers (`openLive`/`openSearch`, via penguinBrokerLiveApi), only for
// topics opened in this session. Sending and the sends ledger go through Penguin's send path (penguinBrokerSendApi).
import { invoke } from '@tauri-apps/api/core'
import type { BrokerConnection as PenguinConnection, BrokerConnectionDraft, BrokerEnvironmentKind, TopicWorkspace } from '@penguin/broker-contracts'

import { listConnections as penguinConnections, testConnection as probeConnection, upsertConnection } from '@/lib/broker-client'
import { beginTopicSession, getTopicWorkspace, listTopicNames, openTopic, type ConsoleTopicRef } from '@/lib/broker-console-client'
import { t } from '../lib/i18n'
import type * as Wire from './brokerTypes'
import type { FollowedMessage, QueueSnapshot } from './queue/queueTypes'
import { connectionDefaults } from './connectionFormDefaults'
import { invokeExact } from './invokeExact'
import { checkOf, forgetPulsarChecks, type PulsarCheck } from './pulsarListCheck'
import { LIVE_COMMANDS, openFrames } from './penguinBrokerLiveApi'
import * as sendApi from './penguinBrokerSendApi'
import type { SendQuery } from './penguinBrokerSendApi'

// The shapes under the names the pages read them by.
export type BrokerSearchEnd = Wire.BrokerSearchEnd
export type BrokerSearchFound = Wire.BrokerSearchFound
export type BrokerSearchKind = Wire.BrokerSearchKind
export type BrokerSearchProgress = Wire.BrokerSearchProgress
export type BrokerSearchRequest = Wire.BrokerSearchRequest
export type BrokerSearchScan = Wire.BrokerSearchScan
export type BrokerResolution = Wire.BrokerResolveRequest['resolution']
export type BrokerMaskRule = Wire.BrokerMaskRule
export type BrokerSendInput = Wire.BrokerSendRequest
export type BrokerSendAnswer = Wire.BrokerSendAnswer
export type BrokerSendRowAnswer = Wire.BrokerSendRowAnswer
export type BrokerSendRow = Wire.BrokerSendRow
export type SendJourney = Wire.SendJourney
export type JourneyStep = Wire.JourneyStep
export type BrokerSupport = Wire.BrokerSupport
export type BrokerTopicState = Wire.BrokerTopicState
export type BrokerViewRequest = Wire.BrokerViewRequest
export type BrokerRead = Wire.BrokerViewRequest['read']
export type BrokerViewAnswer = Wire.BrokerViewAnswer
export type BrokerViewedMessage = NonNullable<Wire.BrokerViewAnswer['entry']>['messages'][number]
export type BrokerAdminDetail = Wire.BrokerAdminDetail
export type BrokerIdentity = Wire.BrokerIdentity
export type BrokerViolation = Wire.BrokerViolation
export type BrokerTokenPurpose = 'send' | 'read'

/** A Pulsar as the pages read it: Penguin's connection row and what is kept beside it. */
export interface BrokerConnection {
  id: string
  name: string
  /** Penguin's stored kind of the row: descriptive only, kept as it is and never asked or shown (a Pulsar's place is
   *  the site × environment of the owner's it is bound to: `pulsarPlace`). */
  environment: BrokerEnvironmentKind
  service_url: string
  /** Null when no admin address was given: topic lists, state and messages need one. */
  admin_url: string | null
  status: 'ACTIVE' | 'ARCHIVED'
  /** Read-only: a read token without a send token (a Pulsar that needs no token sends with none). */
  read_only: boolean
  /** What the last connection test said (`ok`, `unreachable`, …; `unknown`: never tested). */
  last_status: string
  /** The configuration revision a save or an archive is checked against. */
  version: number
  stopped_at_ms: number | null
  mask_rules: BrokerMaskRule[]
  send_token_version: number
  read_token_version: number
  /** The connection's own namespace (`tenant/namespace`), listed when the Pulsar is entered. */
  default_namespace: string
  /** Made to send to any of its topics: a send token alone makes it writable (Rust `send_any_topic`). False for a
   *  row read-only by its own setting, which no token changes. */
  send_any_topic: boolean
}

/** What the connection form saves. */
export interface BrokerConnectionInput {
  name: string
  environment: BrokerEnvironmentKind
  service_url: string
  admin_url: string | null
  mask_rules: BrokerMaskRule[]
}

export type BrokerFailure = { ok: false; status: number; code: string; message: string; retryable: boolean; details?: Record<string, unknown> }
export type BrokerResult<T> = { ok: true; data: T; status: number } | BrokerFailure
/** A stream the page reads (live, search), or why it did not open. */
export type BrokerStream = { ok: true; body: ReadableStream<Uint8Array> } | BrokerFailure
/** Each call may be given a signal: an answer that comes after it is aborted is dropped. */
export interface BrokerCall { signal?: AbortSignal }

// --- results ------------------------------------------------------------------------------------

const ok = <T>(data: T): BrokerResult<T> => ({ ok: true, data, status: 200 })

/** The code rides in `details` too: a page that only keeps `details` (useAction) can still say it in its words. */
export function brokerFailure(code: string, message: string, status = 0, retryable = false): BrokerFailure {
  return { ok: false, status, code, message, retryable, details: { code } }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Penguin's error codes in the HTTP words the pages already tell apart (a 404 is "not there", a 409 "changed"). */
const STATUS_OF_CODE: Readonly<Record<string, number>> = {
  AUTHENTICATION_FAILED: 401, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, RATE_LIMITED: 429, SOURCE_UNAVAILABLE: 503, TIMEOUT: 504,
  // The live view's and search's limits (Rust `broker::live`), as the console answered them.
  TOO_MANY_READERS: 429, TOO_MANY_SEARCHES: 429,
}

function fromBrokerError(error: { code: string; message: string; retryable: boolean }): BrokerFailure {
  return brokerFailure(error.code, error.message, STATUS_OF_CODE[error.code] ?? 0, error.retryable)
}

/** What Penguin's Broker commands refuse with (Rust `BrokerError`, sent whole across IPC). */
function isBrokerError(error: unknown): error is { code: string; message: string; retryable: boolean } {
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as Record<string, unknown>
  return typeof candidate.code === 'string' && typeof candidate.message === 'string' && typeof candidate.retryable === 'boolean'
}

/**
 * Rust's code for a topic this session does not hold opened: never opened here, a stale session (a restart, a new
 * configuration) or a changed partition layout. The topic is opened again on the next read.
 */
const NOT_OPENED = 'READ_ONLY_BLOCKED'
/** What Rust's live view and search refuse a topic this session does not hold opened with. */
const LIVE_NOT_OPENED = 'TOPIC_NOT_OPENED'

/** Add Pulsar stored the connection but not its masking rules (`details.connection_id` names it). */
export const RULES_NOT_SAVED = 'rulesNotSaved'

/** Runs one command; an abort or a thrown error becomes a failure the page can say. */
async function attempt<T>(call: BrokerCall, run: () => Promise<BrokerResult<T>>): Promise<BrokerResult<T>> {
  if (call.signal?.aborted) return brokerFailure('ABORTED', t('broker.call.cancelled'), 0, true)
  try {
    const result = await run()
    return call.signal?.aborted ? brokerFailure('ABORTED', t('broker.call.cancelled'), 0, true) : result
  } catch (error) {
    // A Broker refusal keeps its code (409, 404, broker.refusal.<CODE>); anything else is its sentence.
    return isBrokerError(error) ? fromBrokerError(error) : brokerFailure('REFUSED', messageOf(error))
  }
}

// --- connections --------------------------------------------------------------------------------

interface ConnectionExtras {
  connectionId: string
  configVersion: number
  stoppedAt: number | null
  archivedAt: number | null
  maskRules: BrokerMaskRule[]
  readTokenVersion: number
  sendTokenVersion: number
  /** Absent from builds before it was carried. */
  sendAnyTopic?: boolean
}

function connectionOf(row: PenguinConnection, extras: ConnectionExtras | undefined): BrokerConnection {
  return {
    id: row.id,
    name: row.name,
    environment: row.environmentKind,
    service_url: row.brokerUrl,
    admin_url: row.adminUrl.trim() === '' ? null : row.adminUrl,
    status: extras?.archivedAt != null ? 'ARCHIVED' : 'ACTIVE',
    read_only: row.readOnly,
    last_status: row.lastStatus,
    version: row.configVersion,
    stopped_at_ms: extras?.stoppedAt ?? null,
    mask_rules: extras?.maskRules ?? [],
    send_token_version: extras?.sendTokenVersion ?? 0,
    read_token_version: extras?.readTokenVersion ?? 0,
    default_namespace: `${row.defaultTenant}/${row.defaultNamespace}`,
    send_any_topic: extras?.sendAnyTopic === true,
  }
}

async function readConnections(): Promise<{ rows: PenguinConnection[]; connections: BrokerConnection[] }> {
  const [rows, extras] = await Promise.all([penguinConnections(), invoke<ConnectionExtras[]>('broker_list_connection_extras')])
  const byId = new Map(extras.map((one) => [one.connectionId, one]))
  return { rows, connections: rows.map((row) => connectionOf(row, byId.get(row.id))) }
}

const PULSAR_URL = /^pulsar(\+ssl)?:\/\/\S+$/i
const LOOPBACK_ADMIN = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\/?$/i

/** Penguin's rules for a connection it can use; a refusal says the first one broken. */
export function connectionProblem(input: BrokerConnectionInput, withToken: boolean): string | null {
  if (!PULSAR_URL.test(input.service_url)) return t('broker.connection.badAddress')
  const admin = input.admin_url
  if (admin !== null && !/^https?:\/\/[^/\s?#]+\/?$/i.test(admin)) return t('broker.connection.badAdmin')
  if (withToken && !/^pulsar\+ssl:\/\//i.test(input.service_url)) return t('broker.connection.tokenNeedsTls')
  if (withToken && admin !== null && /^http:\/\//i.test(admin) && !LOOPBACK_ADMIN.test(admin)) return t('broker.connection.tokenNeedsHttps')
  return null
}

function draftOf(input: BrokerConnectionInput, existing: PenguinConnection | undefined, tokens: { send?: string; read?: string }): BrokerConnectionDraft {
  // A new connection starts from Settings' defaults; an existing one keeps its own.
  const defaults = connectionDefaults()
  const token = Boolean(tokens.send || tokens.read) || existing?.authType === 'jwt'
  return {
    kind: 'pulsar',
    environmentKind: input.environment,
    name: input.name,
    color: existing?.color ?? 'blue',
    adminUrl: input.admin_url ?? '',
    brokerUrl: input.service_url,
    authType: token ? 'jwt' : existing?.authType ?? 'none',
    secretHandleId: existing?.secretHandleId ?? null,
    produceSecretHandleId: existing?.produceSecretHandleId ?? null,
    // A new connection may send to any of its topics unless it holds a read token without a send token;
    // one that needs no token sends with none (Rust decides from the tokens; `sendAnyTopic` is read only when
    // it is made). An existing connection keeps its own switch and allowlist.
    produceNamespaceAllowlist: existing?.produceNamespaceAllowlist ?? [],
    produceTopicAllowlist: existing?.produceTopicAllowlist ?? [],
    defaultTenant: existing?.defaultTenant ?? defaults.tenant,
    defaultNamespace: existing?.defaultNamespace ?? defaults.namespace,
    readOnly: existing?.readOnly ?? (Boolean(tokens.read) && !tokens.send),
    ...(existing === undefined ? { sendAnyTopic: true } : {}),
    tlsVerify: existing?.tlsVerify ?? defaults.tlsVerify,
    tlsCaPath: existing?.tlsCaPath ?? null,
    timeoutMs: existing?.timeoutMs ?? defaults.timeoutMs,
    // The read token is the connection's own secret; the send token is Produce's, never used to read.
    ...(tokens.read ? { secret: tokens.read } : {}),
    ...(tokens.send ? { produceSecret: tokens.send } : {}),
  }
}

const sameRules = (a: readonly BrokerMaskRule[], b: readonly BrokerMaskRule[]): boolean => JSON.stringify(a) === JSON.stringify(b)

async function connectionNow(id: string): Promise<BrokerResult<BrokerConnection>> {
  const { connections } = await readConnections()
  const found = connections.find((one) => one.id === id)
  return found === undefined ? brokerFailure('NOT_FOUND', t('broker.pulsar.gone'), 404) : ok(found)
}

async function changed(command: string, args: Record<string, unknown>, id: string): Promise<BrokerResult<BrokerConnection>> {
  await invoke(command, args)
  return connectionNow(id)
}

// --- topics -------------------------------------------------------------------------------------

/** `persistent://tenant/namespace/topic` (or `tenant/namespace/topic`, or a bare name in public/default) as Penguin's topic ref. */
export function topicRef(topic: string): ConsoleTopicRef | null {
  const text = topic.trim()
  const scheme = /^(persistent|non-persistent):\/\/(.*)$/.exec(text)
  const rest = scheme ? scheme[2]! : text
  const parts = rest.split('/')
  const persistent = scheme === null || scheme[1] === 'persistent'
  if (parts.some((part) => part === '' || /\s/.test(part))) return null
  if (parts.length === 3) return { tenant: parts[0]!, namespace: parts[1]!, topic: parts[2]!, persistent }
  if (parts.length === 1 && scheme === null) return { tenant: 'public', namespace: 'default', topic: parts[0]!, persistent }
  return null
}

const fullName = (ref: ConsoleTopicRef): string => `${ref.persistent ? 'persistent' : 'non-persistent'}://${ref.tenant}/${ref.namespace}/${ref.topic}`

interface Session { id: string; version: number; opened: Map<string, boolean> }
/** One topic session per connection and configuration (Invariant 9): process memory, as the Rust registry. */
const sessions = new Map<string, Session>()

async function sessionFor(connection: BrokerConnection): Promise<Session> {
  const held = sessions.get(connection.id)
  if (held !== undefined && held.version === connection.version) return held
  const session = { id: await beginTopicSession(connection.id), version: connection.version, opened: new Map<string, boolean>() }
  sessions.set(connection.id, session)
  return session
}

/** Whether this topic was opened in this session (the only topics a later search may read). */
export function openedInSession(connectionId: string, topic: string): boolean {
  const ref = topicRef(topic)
  return ref !== null && (sessions.get(connectionId)?.opened.has(fullName(ref)) ?? false)
}

/** The open rule asks first: this topic is idle, and opening it may let the broker delete it. */
export const OPEN_CONFIRM = 'OPEN_CONFIRM_REQUIRED'

interface Opened { connection: BrokerConnection; session: Session; ref: ConsoleTopicRef; partitioned: boolean }

/** Opens the topic in its connection's session, once (spec §4.2); a stale session is begun again, once. */
async function openedTopic(connectionId: string, topic: string, confirmed: boolean): Promise<BrokerResult<Opened>> {
  const ref = topicRef(topic)
  if (ref === null) return brokerFailure('invalidTopic', t('broker.topic.badName'))
  const known = await connectionNow(connectionId)
  if (!known.ok) return known
  const connection = known.data
  if (connection.status === 'ARCHIVED') return brokerFailure('connectionArchived', t('broker.connection.archivedNote'))
  if (connection.admin_url === null) return brokerFailure('noAdmin', t('broker.noAdmin.state'))
  for (const retry of [false, true]) {
    if (retry) sessions.delete(connection.id)
    const session = await sessionFor(connection)
    const name = fullName(ref)
    const held = session.opened.get(name)
    if (held !== undefined) return ok({ connection, session, ref, partitioned: held })
    const answer = await openTopic(connection.id, session.id, ref, confirmed)
    if (answer.error !== undefined) {
      if (!retry && answer.error.code === NOT_OPENED) continue
      return fromBrokerError(answer.error)
    }
    const result = answer.data!
    if (result.state === 'notFound') return brokerFailure('NOT_FOUND', t('broker.state.missing'), 404)
    if (result.state === 'confirmRequired') return { ...brokerFailure(OPEN_CONFIRM, t('broker.open.confirm'), 0), details: { code: OPEN_CONFIRM, loadState: result.loadState } }
    session.opened.set(name, result.partitioned)
    return ok({ connection, session, ref, partitioned: result.partitioned })
  }
  return brokerFailure('REFUSED', t('broker.open.stale'))
}

/** A sum of counts, exact: a number while it is safe, past 2^53 the digits (as a 64-bit counter is shown). */
export function exactSum(values: readonly number[]): number | string {
  const sum = values.reduce((total, one) => total + BigInt(one), 0n)
  return sum <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(sum) : sum.toString()
}

const supported = (value: Wire.Release0JsonValue | undefined): Wire.BrokerSupport =>
  value === undefined || value === null ? { support: 'unsupported' } : { support: 'supported', value }

/** Penguin's workspace read as the state view reads it: the broker's own field names, and "unsupported" for what was not reported. */
export function topicStateOf(workspace: Extract<TopicWorkspace, { state: 'observed' }>, observedAtMs: number): Wire.BrokerTopicState {
  const { stats } = workspace
  const subscriptions: Record<string, Wire.Release0JsonValue> = {}
  for (const sub of stats.subscriptions) {
    subscriptions[sub.name] = {
      // Pulsar's own word for "no consumer claimed a type", shown as the broker wrote it.
      type: sub.subType.state === 'named' ? sub.subType.name : sub.subType.state === 'unset' ? 'None' : null, // i18n-ignore
      msgBacklog: sub.msgBacklog,
      unackedMessages: sub.unackedMessages,
      msgRateOut: sub.msgRateOut,
    }
  }
  const backlogs = stats.subscriptions.map((sub) => sub.msgBacklog)
  const counted = (count: number | null): Wire.Release0JsonValue =>
    count === null ? { support: 'unsupported' } : { support: 'supported', value: count }
  const consumersKnown: Wire.Release0JsonValue[] = stats.subscriptions.map((sub) => ({
    name: sub.name,
    consumers: counted(sub.consumers === null ? null : sub.consumers.length),
  }))
  const partitions = workspace.partitioned && workspace.partitionCount !== null
    ? Array.from({ length: Math.min(workspace.partitionCount, 100) }, (_, index) => `${workspace.fullName}-partition-${index}`)
    : []
  return {
    protocol: 'pulsar',
    observed_at_unix_ms: observedAtMs,
    partitions,
    partitions_total: workspace.partitioned ? workspace.partitionCount ?? 0 : 0,
    summary: {
      messages_in_total: supported(stats.msgInCounter),
      backlog_messages: backlogs.every((one) => one !== null) ? { support: 'supported', value: exactSum(backlogs as number[]) } : { support: 'unsupported' },
      producers: stats.publishers === null ? { support: 'unsupported' } : { support: 'supported', value: stats.publishers.map((one) => one.producerName) },
      subscriptions: { support: 'supported', value: consumersKnown },
      consumer_group_lag: { support: 'unsupported' },
    },
    native: {
      msgRateIn: stats.msgRateIn,
      msgRateOut: stats.msgRateOut,
      msgThroughputIn: stats.msgThroughputIn,
      msgThroughputOut: stats.msgThroughputOut,
      msgInCounter: stats.msgInCounter,
      msgOutCounter: stats.msgOutCounter,
      averageMsgSize: stats.averageMsgSize,
      storageSize: stats.storageSize,
      backlogSize: stats.backlogSize,
      publishers: stats.publishers === null ? null : stats.publishers.map((one) => ({
        producerName: one.producerName, accessMode: one.accessMode, msgRateIn: one.msgRateIn, msgThroughputIn: one.msgThroughputIn,
        averageMsgSize: one.averageMsgSize, connectedSince: one.connectedSince,
      })),
      subscriptions,
    },
  }
}

const NO_OBSERVE = { ageScope: 'measured', internalStats: false, inactivePolicy: false, observe: {} } as const

// --- the calls ----------------------------------------------------------------------------------

export const brokerApi = {
  /** Every Pulsar, archived ones too, read from what is stored: the pages filter, and no broker is asked. */
  listConnections: (call: BrokerCall) => attempt(call, async () => ok((await readConnections()).connections)),
  getConnection: (call: BrokerCall, id: string) => attempt(call, () => connectionNow(id)),
  /** The connection, its tokens and its rules in one save; the read token is the send token unless another is given. */
  createConnection: (call: BrokerCall, input: BrokerConnectionInput, tokens: { send: string; read: string }) => attempt(call, async () => {
    const send = tokens.send.trim()
    const read = tokens.read.trim() || send
    // Either token travels only over TLS: the read token alone is still a token.
    const problem = connectionProblem(input, send !== '' || read !== '')
    if (problem !== null) return brokerFailure('invalidConnection', problem, 422)
    const id = crypto.randomUUID()
    await upsertConnection(id, draftOf(input, undefined, { send: send || undefined, read: read || undefined }))
    if (input.mask_rules.length > 0) {
      try {
        await invoke('broker_set_connection_masks', { connectionId: id, rules: input.mask_rules })
      } catch (error) {
        // The Pulsar is stored; only its rules are not. Saving again would add a second one: the page sends the
        // person to this one's settings instead.
        const reason = isBrokerError(error) ? error.message : messageOf(error)
        return { ...brokerFailure(RULES_NOT_SAVED, t('broker.connection.rulesNotSaved', { reason })), details: { code: RULES_NOT_SAVED, connection_id: id } }
      }
    }
    return connectionNow(id)
  }),
  /** Saves what the form holds over the revision it was read at; a newer one is a conflict, never overwritten. */
  updateConnection: (call: BrokerCall, id: string, expectedVersion: number, input: BrokerConnectionInput) => attempt(call, async () => {
    const { rows, connections } = await readConnections()
    const row = rows.find((one) => one.id === id)
    const now = connections.find((one) => one.id === id)
    if (row === undefined || now === undefined) return brokerFailure('NOT_FOUND', t('broker.pulsar.gone'), 404)
    if (now.status === 'ARCHIVED') return brokerFailure('connectionArchived', t('broker.connection.archivedNote'), 409)
    if (row.configVersion !== expectedVersion) return brokerFailure('CONFLICT', t('broker.connection.changedSince'), 409)
    const problem = connectionProblem(input, row.authType === 'jwt')
    if (problem !== null) return brokerFailure('invalidConnection', problem, 422)
    const changedPlace = input.name !== row.name || input.environment !== row.environmentKind || input.service_url !== row.brokerUrl || (input.admin_url ?? '') !== row.adminUrl
    if (changedPlace) await upsertConnection(id, draftOf(input, row, {}), row)
    if (!sameRules(input.mask_rules, now.mask_rules)) await invoke('broker_set_connection_masks', { connectionId: id, rules: input.mask_rules })
    sessions.delete(id)
    return connectionNow(id)
  }),
  archiveConnection: (call: BrokerCall, id: string, expectedVersion: number) => attempt(call, async () => {
    sessions.delete(id)
    return changed('broker_archive_connection', { connectionId: id, expectedConfigVersion: expectedVersion }, id)
  }),
  stopConnection: (call: BrokerCall, id: string) => attempt(call, () => changed('broker_stop_connection', { connectionId: id }, id)),
  resumeConnection: (call: BrokerCall, id: string) => attempt(call, () => changed('broker_resume_connection', { connectionId: id }, id)),
  /** The stored token itself, for the page that shows it in full; null when it was never set. */
  tokenValue: (call: BrokerCall, id: string, purpose: BrokerTokenPurpose) =>
    attempt(call, async () => ok(await invoke<string | null>('broker_connection_token_value', { connectionId: id, purpose }))),
  /** Asks the Pulsar itself, because a person pressed Test: the answer is kept as the row's last status. */
  testConnection: (call: BrokerCall, id: string) => attempt(call, async () => {
    const answer = await probeConnection(id)
    forgetPulsarChecks(id)
    return answer.error !== undefined ? fromBrokerError(answer.error) : connectionNow(id)
  }),
  /** The list's 检测: the same test, read as the row shows it (how long it took, why it failed). Never throws. */
  checkConnection: async (id: string): Promise<PulsarCheck> => {
    const started = Date.now()
    try {
      const answer = await probeConnection(id)
      const row = (await penguinConnections()).find((one) => one.id === id)
      return checkOf(answer, row?.lastStatus ?? 'unreachable', Date.now() - started, Date.now())
    } catch (error) {
      return { state: 'done', status: 'error', ms: null, reason: error instanceof Error ? error.message : String(error), at: Date.now() }
    }
  },
  /** The answer is the Pulsar with the token's new version; the page reads the value back with `tokenValue`. */
  setToken: (call: BrokerCall, id: string, purpose: BrokerTokenPurpose, value: string) =>
    attempt(call, async () => {
      const row = (await penguinConnections()).find((one) => one.id === id)
      if (row === undefined) return brokerFailure('NOT_FOUND', t('broker.pulsar.gone'), 404)
      // A token is only ever sent over pulsar+ssl:// and HTTPS (loopback http for the admin address): checked before it is stored.
      const problem = connectionProblem({ name: row.name, environment: row.environmentKind as BrokerEnvironmentKind, service_url: row.brokerUrl, admin_url: row.adminUrl === '' ? null : row.adminUrl, mask_rules: [] }, true)
      if (problem !== null) return brokerFailure('invalidConnection', problem, 422)
      sessions.delete(id)
      return changed('broker_set_connection_token', { connectionId: id, purpose, value }, id)
    }),
  /** One namespace's topics, by name only: a non-loading list (no topic is loaded by asking). */
  listTopics: (call: BrokerCall, connectionId: string, namespace: string) => attempt(call, async () => {
    const [tenant, space] = namespace.split('/')
    if (!tenant || !space) return brokerFailure('invalidNamespace', t('broker.target.namespaceHint'))
    const answer = await listTopicNames(connectionId, tenant, space, true)
    if (answer.error !== undefined) return fromBrokerError(answer.error)
    return ok({ items: answer.data!.map((name) => name.fullName) })
  }),
  /** The topic's numbers now, once it is opened in this session. `confirmed`: the person accepted the open rule's question. */
  topicState: (call: BrokerCall, input: { connection_id: string; topic: string }, confirmed = false) => attempt(call, async () => {
    const opened = await openedTopic(input.connection_id, input.topic, confirmed)
    if (!opened.ok) return opened
    const { connection, session, ref, partitioned } = opened.data
    const answer = await getTopicWorkspace(connection.id, session.id, ref, partitioned, NO_OBSERVE)
    if (answer.error !== undefined) {
      if (answer.error.code === NOT_OPENED) sessions.get(connection.id)?.opened.delete(fullName(ref))
      return fromBrokerError(answer.error)
    }
    const workspace = answer.data!
    if (workspace.state !== 'observed') return brokerFailure('NOT_FOUND', t('broker.state.missing'), 404)
    const observed = Date.parse(workspace.observedAt)
    return ok(topicStateOf(workspace, Number.isNaN(observed) ? Date.now() : observed))
  }),
  /** The queue view's numbers of an opened topic: per partition and subscription; cursors only when asked (or a sent
   *  message is followed). `quick`: the stats alone, kept out of the cursors' proof (a first draw). `confirmed`: the
   *  person accepted the open rule's question. */
  queueSnapshot: (call: BrokerCall, input: { connection_id: string; topic: string }, ask: { cursors: boolean; messages: readonly FollowedMessage[]; quick?: boolean }, confirmed = false) => attempt(call, async () => {
    const opened = await openedTopic(input.connection_id, input.topic, confirmed)
    if (!opened.ok) return opened
    const { connection, session, ref, partitioned } = opened.data
    const answer = await invoke<{ data?: QueueSnapshot; error?: { code: string; message: string; retryable: boolean } }>('broker_queue_snapshot', {
      connectionId: connection.id, sessionId: session.id, tenant: ref.tenant, namespace: ref.namespace, topic: ref.topic,
      persistent: ref.persistent, partitioned, cursors: ask.cursors, messages: ask.messages, quick: ask.quick === true,
    })
    if (answer.error !== undefined) {
      if (answer.error.code === NOT_OPENED) session.opened.delete(fullName(ref))
      return fromBrokerError(answer.error)
    }
    return ok(answer.data!)
  }),
  /** One stored entry of an opened topic, without native peek (phase0 P0-7); long numbers kept (Rule 1). */
  viewMessages: (call: BrokerCall, input: BrokerViewRequest, confirmed = false) => attempt(call, async () => {
    const opened = await openedTopic(input.connection_id, input.topic, confirmed)
    if (!opened.ok) return opened
    const { connection, session, ref } = opened.data
    try {
      const answer = await invokeExact<Wire.BrokerViewAnswer>('broker_view_messages', {
        connection_id: connection.id, session_id: session.id, tenant: ref.tenant, namespace: ref.namespace, topic: ref.topic,
        persistent: ref.persistent, read: input.read, reveal_opaque: input.reveal_opaque === true,
      })
      return ok(answer)
    } catch (error) {
      // Rust no longer holds it opened (a new configuration, a restart): the next read opens it again.
      if (isBrokerError(error) && error.code === NOT_OPENED) session.opened.delete(fullName(ref))
      throw error
    }
  }),
  // Sending and the sends ledger: Penguin's send path (penguinBrokerSendApi.ts).
  listSends: (call: BrokerCall, query: SendQuery): Promise<BrokerResult<Wire.BrokerSendList>> => attempt(call, () => sendApi.listSends(query)),
  getSend: (call: BrokerCall, id: string): Promise<BrokerResult<BrokerSendRow>> => attempt(call, () => sendApi.getSend(id)),
  send: (call: BrokerCall, input: BrokerSendInput): Promise<BrokerResult<BrokerSendAnswer>> => attempt(call, () => sendApi.send(input)),
  /** 讯息去向 of one send, read in this page's session of its Pulsar (the same Rust the MCP tool calls). Only reads:
   *  `verify` (核对) looks for an UNKNOWN among the topic's newest entries; `find_in_dead_letter` (查失败区) reads its
   *  dead-letter topics. Rust never opens an idle topic here. */
  sendJourney: (call: BrokerCall, row: Pick<BrokerSendRow, 'id' | 'connection_id'>, ask: { verify?: boolean; find_in_dead_letter?: boolean } = {}) => attempt(call, async () => {
    const known = row.connection_id === null ? null : await connectionNow(row.connection_id)
    const session = known?.ok && known.data.status !== 'ARCHIVED' ? await sessionFor(known.data) : null
    return ok(await invoke<Wire.SendJourney>('broker_send_journey', {
      ask: { requestId: row.id, sessionId: session?.id, verify: ask.verify === true, findInDeadLetter: ask.find_in_dead_letter === true },
    }))
  }),
  resolveSend: (call: BrokerCall, id: string, resolution: BrokerResolution): Promise<BrokerResult<BrokerSendRow>> =>
    attempt(call, () => sendApi.resolveSend(id, resolution)),
  // Start is a read of this topic, as Look is in the messages view: the open rule opens it in this session first (an idle
  // topic asks first, and nothing is read). Rust refuses any topic its session does not hold opened (Invariant 9).
  openLive: (call: BrokerCall, input: { connection_id: string; topic: string }): Promise<BrokerStream> => streamed(call, async () => {
    const opened = await openedTopic(input.connection_id, input.topic, false)
    if (!opened.ok) return opened
    const { connection, session, ref } = opened.data
    const asked = { connection_id: connection.id, session_id: session.id, topic: fullName(ref) }
    try {
      return ok(await openFrames(LIVE_COMMANDS.live, { input: asked }, call.signal))
    } catch (error) {
      // Rust no longer holds it opened (a new configuration, a restart): the next Start opens it again.
      if (isBrokerError(error) && error.code === LIVE_NOT_OPENED) session.opened.delete(fullName(ref))
      throw error
    }
  }),
  // Search reads only topics already opened in this session: it opens none (Rust refuses any other, Invariant 9).
  openSearch: (call: BrokerCall, input: BrokerSearchRequest): Promise<BrokerStream> => streamed(call, async () => {
    const topics: string[] = []
    for (const topic of input.topics) {
      const ref = topicRef(topic)
      if (ref === null) return brokerFailure('invalidTopic', t('broker.topic.badName'))
      topics.push(fullName(ref))
    }
    // The value goes as JSON text, never as a command argument of its own.
    const bodyText = JSON.stringify({ ...input, topics, session_id: sessions.get(input.connection_id)?.id ?? '' })
    return ok(await openFrames(LIVE_COMMANDS.search, { bodyText }, call.signal))
  }),
}

/** A stream's opening as a `BrokerStream`: the body, or the refusal `attempt` makes of what Rust said. */
async function streamed(call: BrokerCall, open: () => Promise<BrokerResult<ReadableStream<Uint8Array>>>): Promise<BrokerStream> {
  const opened = await attempt(call, open)
  return opened.ok ? { ok: true, body: opened.data } : opened
}
