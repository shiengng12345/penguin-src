// The live view and search over Rust's Channel: the frames become the SSE body the copied parsers read, the page
// says how much it read, and Stop, leaving and a refusal reach Rust as they should. Only `invoke` and `Channel`
// are stood in; the parsers (readSse, runLive, searchReducer) run for real.
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (args: Record<string, unknown>) => unknown
type Frame = { event: string; data: string } | null
const ipc = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  calls: [] as Array<[string, Record<string, unknown>]>,
  channels: [] as Array<{ onmessage: (frame: Frame) => void }>,
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    ipc.calls.push([command, args])
    const handler = ipc.handlers.get(command)
    if (handler === undefined) throw new Error(`no stand-in for ${command}`)
    return handler(args)
  }),
  Channel: class {
    onmessage: (frame: Frame) => void = () => undefined
    constructor() { ipc.channels.push(this) }
  },
}))

import workspaceWire from '../../../src-tauri/tests/fixtures/broker/console-p1/topic-workspace.wire.json'
import openWire from '../../../src-tauri/tests/fixtures/broker/console-p1/open-topic-results.wire.json'
import { readSse, type SseEvent } from '../lib/sse'
import { brokerApi } from './brokerApi'
import type { LiveEvent } from './liveSession'
import { runLive } from './liveStream'
import { LIVE_COMMANDS, openFrames } from './penguinBrokerLiveApi'
import { NO_SEARCH, searchReducer } from './searchState'

const ENVELOPE = { source: 'pulsar-admin-rest', observedAt: '2026-11-01T02:26:40.000Z', freshnessMs: 0, warnings: [] }
const ROW = {
  id: 'c1', kind: 'pulsar', environmentKind: 'qat', environmentFingerprint: 'f', configVersion: 3, name: 'QAT', color: 'blue',
  adminUrl: 'http://localhost:8080', brokerUrl: 'pulsar://localhost:6650', authType: 'none', secretHandleId: null,
  produceSecretHandleId: null, produceNamespaceAllowlist: [], produceTopicAllowlist: [], defaultTenant: 'public', defaultNamespace: 'default',
  readOnly: true, tlsVerify: true, tlsCaPath: null, timeoutMs: 10000, lastStatus: 'ok', lastCheckedAt: null, brokerVersion: null,
  capabilities: null, createdAt: 1, updatedAt: 1,
}
const EXTRAS = { connectionId: 'c1', configVersion: 3, stoppedAt: null, archivedAt: null, maskRules: [], readTokenVersion: 0, sendTokenVersion: 0 }
const ORDERS = 'persistent://public/p1/orders'

const stand = (command: string, handler: Handler): void => { ipc.handlers.set(command, handler) }
const callsOf = (command: string) => ipc.calls.filter(([name]) => name === command).map(([, args]) => args)
const sent = (event: string, data: unknown): Frame => ({ event, data: JSON.stringify(data) })
const channel = () => ipc.channels.at(-1)!
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

let session = 0
beforeEach(() => {
  ipc.handlers.clear()
  ipc.calls.length = 0
  ipc.channels.length = 0
  stand('broker_list_connections', () => [ROW])
  stand('broker_list_connection_extras', () => [EXTRAS])
  stand('broker_begin_topic_session', () => `s${(session += 1)}`)
  stand('broker_open_topic', () => ({ ...ENVELOPE, data: { ...openWire.opened, fullName: ORDERS, partitioned: false, partitionsListed: 0 } }))
  stand('broker_get_topic_workspace', () => ({ ...ENVELOPE, data: workspaceWire.observed }))
  stand(LIVE_COMMANDS.live, () => 'live-1')
  stand(LIVE_COMMANDS.search, () => 'search-1')
  stand(LIVE_COMMANDS.ack, () => null)
  stand(LIVE_COMMANDS.close, () => null)
})

async function readAll(body: ReadableStream<Uint8Array>): Promise<SseEvent[]> {
  const events: SseEvent[] = []
  await readSse(body, (event) => events.push(event))
  return events
}

describe('frames from Rust', () => {
  it('are the SSE body the copied parsers read, in order, and the body ends after the last', async () => {
    const body = await openFrames(LIVE_COMMANDS.live, { input: {} })
    const reading = readAll(body)
    channel().onmessage(sent('opened', { request_id: 'live-1' }))
    channel().onmessage({ event: 'message', data: '{"topic":"t","ledger_id":12345678901234567}' })
    channel().onmessage(sent('closing', { reason: 'DURATION_REACHED' }))
    channel().onmessage(null)
    const events = await reading
    expect(events.map((event) => event.event)).toEqual(['opened', 'message', 'closing'])
    // The data line is Rust's text as it is: the parser decides what a number is, as it did on the console.
    expect(events[1]!.data).toBe('{"topic":"t","ledger_id":12345678901234567}')
    expect(callsOf(LIVE_COMMANDS.close)).toEqual([{ id: 'live-1' }])
  })

  it('come no faster than the page reads, and the page says how far it read', async () => {
    const body = await openFrames(LIVE_COMMANDS.live, { input: {} })
    for (let n = 0; n < 20; n += 1) channel().onmessage(sent('heartbeat', { at_ms: n }))
    const reader = body.getReader()
    for (let n = 0; n < 7; n += 1) await reader.read()
    expect(callsOf(LIVE_COMMANDS.ack)).toEqual([])
    await reader.read()
    await tick()
    expect(callsOf(LIVE_COMMANDS.ack)).toEqual([{ id: 'live-1', read: 8 }])
    for (let n = 0; n < 8; n += 1) await reader.read()
    await tick()
    expect(callsOf(LIVE_COMMANDS.ack).at(-1)).toEqual({ id: 'live-1', read: 16 })
    await reader.cancel()
  })

  it('stop: the signal closes the session in Rust, and nothing after it is read', async () => {
    const stop = new AbortController()
    const body = await openFrames(LIVE_COMMANDS.live, { input: {} }, stop.signal)
    const reading = readAll(body)
    channel().onmessage(sent('opened', {}))
    await tick()
    stop.abort()
    channel().onmessage(sent('message', { topic: 'after stop' }))
    const events = await reading
    expect(events.map((event) => event.event)).toEqual(['opened'])
    expect(callsOf(LIVE_COMMANDS.close)).toEqual([{ id: 'live-1' }])
  })

  it('leaving: a cancelled body closes the session in Rust once', async () => {
    const body = await openFrames(LIVE_COMMANDS.live, { input: {} })
    await body.cancel()
    await body.cancel().catch(() => undefined)
    expect(callsOf(LIVE_COMMANDS.close)).toEqual([{ id: 'live-1' }])
  })

  it('a Stop while it opens closes it as soon as Rust names it', async () => {
    let answer!: (id: string) => void
    stand(LIVE_COMMANDS.live, () => new Promise((resolve) => { answer = resolve }))
    const stop = new AbortController()
    const opening = openFrames(LIVE_COMMANDS.live, { input: {} }, stop.signal)
    await tick()
    stop.abort()
    answer('late-1')
    await opening
    expect(callsOf(LIVE_COMMANDS.close)).toEqual([{ id: 'late-1' }])
  })

  it('a Stop before it opens (during the open rule) asks Rust for no Reader', async () => {
    stand(LIVE_COMMANDS.live, () => 'never-1')
    const stop = new AbortController()
    stop.abort()
    const body = await openFrames(LIVE_COMMANDS.live, { input: {} }, stop.signal)
    expect(callsOf(LIVE_COMMANDS.live)).toEqual([])
    expect(callsOf(LIVE_COMMANDS.close)).toEqual([])
    expect((await body.getReader().read()).done).toBe(true)
  })

  it('a refusal before the Readers open is Rust\'s, and leaves nothing to close', async () => {
    stand(LIVE_COMMANDS.live, () => { throw { code: 'TOPIC_NOT_OPENED', message: 'not opened', retryable: false } })
    await expect(openFrames(LIVE_COMMANDS.live, { input: {} })).rejects.toMatchObject({ code: 'TOPIC_NOT_OPENED' })
    expect(callsOf(LIVE_COMMANDS.close)).toEqual([])
  })
})

describe('the live view on Rust', () => {
  it('Start opens the topic by the open rule first, then names that session and the full topic name', async () => {
    const opened = await brokerApi.openLive({}, { connection_id: 'c1', topic: 'public/p1/orders' })
    expect(opened.ok).toBe(true)
    const order = ipc.calls.map(([command]) => command).filter((command) => command.startsWith('broker_') && command !== 'broker_list_connections' && command !== 'broker_list_connection_extras')
    expect(order).toEqual(['broker_begin_topic_session', 'broker_open_topic', LIVE_COMMANDS.live])
    const [args] = callsOf(LIVE_COMMANDS.live)
    expect(args!.input).toEqual({ connection_id: 'c1', session_id: `s${session}`, topic: ORDERS })
    // Opened once in this session: the next Start does not open it again.
    await brokerApi.openLive({}, { connection_id: 'c1', topic: ORDERS })
    expect(callsOf('broker_open_topic')).toHaveLength(1)
  })

  it('an idle topic asks first: nothing is read and no Reader is asked for', async () => {
    stand('broker_open_topic', () => ({ ...ENVELOPE, data: openWire.confirmRequired }))
    const opened = await brokerApi.openLive({}, { connection_id: 'c1', topic: 'public/p1/idle' })
    expect(opened).toMatchObject({ ok: false, code: 'OPEN_CONFIRM_REQUIRED' })
    expect(callsOf(LIVE_COMMANDS.live)).toEqual([])
  })

  it('a topic Rust no longer holds opened is refused in Rust\'s words, and is opened again on the next Start', async () => {
    stand(LIVE_COMMANDS.live, () => { throw { code: 'TOPIC_NOT_OPENED', message: 'this topic was not opened in this session; open it first, then read', retryable: false } })
    const events: LiveEvent[] = []
    await runLive(
      (signal) => brokerApi.openLive({ signal }, { connection_id: 'c1', topic: ORDERS }),
      { session: (event) => events.push(event), message: () => undefined },
      new AbortController().signal,
    )
    expect(events.at(-1)).toMatchObject({ type: 'ended', ending: { kind: 'refused', code: 'TOPIC_NOT_OPENED', details: { code: 'TOPIC_NOT_OPENED' } } })
    stand(LIVE_COMMANDS.live, () => 'live-2')
    const opensBefore = callsOf('broker_open_topic').length
    expect((await brokerApi.openLive({}, { connection_id: 'c1', topic: ORDERS })).ok).toBe(true)
    expect(callsOf('broker_open_topic')).toHaveLength(opensBefore + 1)
  })

  it('two live readers already open is the console\'s 429, so the page says "too many"', async () => {
    stand(LIVE_COMMANDS.live, () => { throw { code: 'TOO_MANY_READERS', message: 'you already have as many live readers open as one person may', retryable: true } })
    const opened = await brokerApi.openLive({}, { connection_id: 'c1', topic: ORDERS })
    expect(opened).toMatchObject({ ok: false, status: 429, code: 'TOO_MANY_READERS' })
  })

  it('runs a whole session: opened, a message, the closing frame', async () => {
    const events: LiveEvent[] = []
    const messages: unknown[] = []
    const done = runLive(
      (signal) => brokerApi.openLive({ signal }, { connection_id: 'c1', topic: ORDERS }),
      { session: (event) => events.push(event), message: (message) => messages.push(message) },
      new AbortController().signal,
    )
    await vi.waitFor(() => expect(ipc.channels.length).toBe(1))
    channel().onmessage(sent('opened', { request_id: 'live-1', operation_id: 'broker.topic.live', bodies: true, ends_at_ms: 9, messages_per_second: 200 }))
    channel().onmessage(sent('message', { topic: ORDERS, ledger_id: 1, entry_id: 2 }))
    channel().onmessage(sent('closing', { reason: 'DURATION_REACHED', class: null, message: null, admin_detail: null }))
    channel().onmessage(null)
    await done
    expect(events.map((event) => event.type)).toEqual(['opened', 'ended'])
    expect(messages).toEqual([{ topic: ORDERS, ledger_id: 1, entry_id: 2 }])
    expect(events.at(-1)).toMatchObject({ ending: { kind: 'closing', closing: { reason: 'DURATION_REACHED' } } })
    expect(callsOf(LIVE_COMMANDS.close)).toEqual([{ id: 'live-1' }])
  })
})

describe('search on Rust', () => {
  it('sends the request as JSON text with full names and the session, and its frames fill the search', async () => {
    await brokerApi.topicState({}, { connection_id: 'c1', topic: ORDERS })
    const opened = await brokerApi.openSearch({}, {
      connection_id: 'c1', topics: ['public/p1/orders'], from_ms: 1, to_ms: 2, kind: 'BUSINESS_ID', value: 'CANARY-ord-42',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const [args] = callsOf(LIVE_COMMANDS.search)
    expect(Object.keys(args!).sort()).toEqual(['bodyText', 'onFrame'])
    expect(JSON.parse(args!.bodyText as string)).toEqual({
      connection_id: 'c1', session_id: `s${session}`, topics: [ORDERS], from_ms: 1, to_ms: 2, kind: 'BUSINESS_ID', value: 'CANARY-ord-42',
    })
    let state = searchReducer(NO_SEARCH, { type: 'started', window: { from_ms: 1, to_ms: 2 } })
    const reading = readSse(opened.body, (frame) => { state = searchReducer(state, { type: 'frame', frame }) })
    channel().onmessage(sent('found', { evidence: [{ basis: 'KEY_EXACT' }], message: { topic: ORDERS } }))
    channel().onmessage(sent('search_progress', { read: 5, not_scanned: 0, bytes_read: 10, partitions: [] }))
    channel().onmessage(sent('search_end', { reason: 'SEARCH_COMPLETED', found: 1, read: 5, not_scanned: 0, finding: 'READ_ALL_SCANNED', partitions: [] }))
    channel().onmessage(null)
    await reading
    expect(state.status).toBe('ended')
    expect(state.rows).toHaveLength(1)
    expect(state.progress).toMatchObject({ read: 5 })
    expect(state.end).toMatchObject({ reason: 'SEARCH_COMPLETED' })
  })

  it('one search at a time: the second is refused with Rust\'s words', async () => {
    stand(LIVE_COMMANDS.search, () => { throw { code: 'TOO_MANY_SEARCHES', message: 'you already have a search running', retryable: true } })
    const opened = await brokerApi.openSearch({}, {
      connection_id: 'c1', topics: [ORDERS], from_ms: 1, to_ms: 2, kind: 'BUSINESS_ID', value: 'ord-42',
    })
    expect(opened).toMatchObject({ ok: false, code: 'TOO_MANY_SEARCHES', message: 'you already have a search running' })
  })

  it('opens no topic: one never opened here goes to Rust under no session, and Rust refuses it', async () => {
    stand(LIVE_COMMANDS.search, () => { throw { code: 'TOPIC_NOT_OPENED', message: 'this topic was not opened in this session; open it first, then read', retryable: false } })
    const opened = await brokerApi.openSearch({}, {
      connection_id: 'c9', topics: [ORDERS], from_ms: 1, to_ms: 2, kind: 'BUSINESS_ID', value: 'ord-42',
    })
    expect(opened).toMatchObject({ ok: false, code: 'TOPIC_NOT_OPENED' })
    expect(callsOf('broker_open_topic')).toEqual([])
    expect(JSON.parse(callsOf(LIVE_COMMANDS.search)[0]!.bodyText as string)).toMatchObject({ session_id: '' })
  })

  it('a name that is no topic is refused before Rust is asked', async () => {
    const opened = await brokerApi.openSearch({}, {
      connection_id: 'c1', topics: ['a b'], from_ms: 1, to_ms: 2, kind: 'BUSINESS_ID', value: 'ord-42',
    })
    expect(opened).toMatchObject({ ok: false, code: 'invalidTopic' })
    expect(callsOf(LIVE_COMMANDS.search)).toEqual([])
  })
})

// Last: it leaves this module's topic session begun, which the tests above expect to begin themselves.
describe('Stop during the open rule', () => {
  it('Start stopped while the open rule runs leaves no Reader behind', async () => {
    let opened!: () => void
    stand('broker_open_topic', () => new Promise((resolve) => { opened = () => resolve({ ...ENVELOPE, data: { ...openWire.opened, fullName: 'persistent://public/p1/early', partitioned: false, partitionsListed: 0 } }) }))
    stand(LIVE_COMMANDS.live, () => 'never-2')
    const stop = new AbortController()
    const starting = brokerApi.openLive({ signal: stop.signal }, { connection_id: 'c1', topic: 'public/p1/early' })
    await vi.waitFor(() => expect(callsOf('broker_open_topic')).toHaveLength(1))
    stop.abort()
    opened()
    expect(await starting).toMatchObject({ ok: false, code: 'ABORTED' })
    expect(callsOf(LIVE_COMMANDS.live)).toEqual([])
  })
})
