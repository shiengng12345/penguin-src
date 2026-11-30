// The adapter over Penguin's Broker commands: what it asks Rust, in what order, and what the pages get back. Only
// `invoke` is stood in; Penguin's own typed clients (broker-client, broker-console-client) and the contract parsers
// run for real, on the Rust side's checked-in wire fixtures.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import workspaceWire from '../../../src-tauri/tests/fixtures/broker/console-p1/topic-workspace.wire.json'
import openWire from '../../../src-tauri/tests/fixtures/broker/console-p1/open-topic-results.wire.json'
import { ExactNumber } from '../lib/exactJson'

type Handler = (args: Record<string, unknown>) => unknown
const ipc = vi.hoisted(() => ({ handlers: new Map<string, Handler>(), calls: [] as Array<[string, Record<string, unknown>]> }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    ipc.calls.push([command, args])
    const handler = ipc.handlers.get(command)
    if (handler === undefined) throw new Error(`no stand-in for ${command}`)
    return handler(args)
  }),
}))

import { brokerApi, exactSum, OPEN_CONFIRM, topicRef, topicStateOf } from './brokerApi'

const ENVELOPE = { source: 'pulsar-admin-rest', observedAt: '2026-11-01T02:26:40.000Z', freshnessMs: 0, warnings: [] }
const ok = (data: unknown) => ({ ...ENVELOPE, data })
const ROW = {
  id: 'c1', kind: 'pulsar', environmentKind: 'qat', environmentFingerprint: 'f', configVersion: 3, name: 'QAT', color: 'blue',
  adminUrl: 'http://localhost:8080', brokerUrl: 'pulsar://localhost:6650', authType: 'none', secretHandleId: null,
  produceSecretHandleId: null, produceNamespaceAllowlist: [], produceTopicAllowlist: [], defaultTenant: 'public', defaultNamespace: 'default',
  readOnly: true, tlsVerify: true, tlsCaPath: null, timeoutMs: 10000, lastStatus: 'ok', lastCheckedAt: null, brokerVersion: null,
  capabilities: null, createdAt: 1, updatedAt: 1,
}
const EXTRAS = { connectionId: 'c1', configVersion: 3, stoppedAt: null, archivedAt: null, maskRules: [], readTokenVersion: 0, sendTokenVersion: 0 }
const commands = (): string[] => ipc.calls.map(([command]) => command)
const ORDERS = 'persistent://public/p1/orders'
const OPENED = { ...openWire.opened, fullName: ORDERS, partitioned: false, partitionsListed: 0 }

function stand(command: string, handler: Handler): void { ipc.handlers.set(command, handler) }

let session = 0
beforeEach(() => {
  ipc.handlers.clear()
  ipc.calls.length = 0
  stand('broker_list_connections', () => [ROW, { ...ROW, id: 'c2', name: 'Archive me', adminUrl: '', configVersion: 1 }])
  // Rust's flag: a Pulsar the pages made to send to any of its topics (c2); an older build sends none (c1).
  stand('broker_list_connection_extras', () => [EXTRAS, { ...EXTRAS, connectionId: 'c2', configVersion: 1, archivedAt: 9, stoppedAt: 5, readTokenVersion: 2, sendAnyTopic: true }])
  // A new session each test: the adapter keeps one per connection and configuration.
  stand('broker_begin_topic_session', () => `s${(session += 1)}`)
  stand('broker_open_topic', () => ok(OPENED))
  stand('broker_get_topic_workspace', () => ok(workspaceWire.observed))
})

describe('the Pulsars', () => {
  it('are Penguin\'s connection rows with their stop, archive, rules and token versions beside them', async () => {
    const result = await brokerApi.listConnections({})
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data[0]).toEqual({
      id: 'c1', name: 'QAT', environment: 'qat', service_url: 'pulsar://localhost:6650', admin_url: 'http://localhost:8080',
      status: 'ACTIVE', read_only: ROW.readOnly, last_status: ROW.lastStatus, version: 3, stopped_at_ms: null, mask_rules: [], send_token_version: 0, read_token_version: 0,
      default_namespace: 'public/default', send_any_topic: false,
    })
    // A Pulsar names no site of its own: where it is is the owner's site × environment it is bound to.
    expect(result.data[0]).not.toHaveProperty('site')
    // No admin address is none, never an empty one.
    expect(result.data[1]).toMatchObject({ status: 'ARCHIVED', stopped_at_ms: 5, admin_url: null, read_token_version: 2, send_any_topic: true })
    expect(commands()).toEqual(['broker_list_connections', 'broker_list_connection_extras'])
  })

  it('a stored token is read back by the page that shows it, one at a time; a connection test asks the Pulsar and keeps its answer', async () => {
    stand('broker_connection_token_value', (args) => (args.purpose === 'send' ? 'send-secret' : null))
    expect(await brokerApi.tokenValue({}, 'c1', 'send')).toMatchObject({ ok: true, data: 'send-secret' })
    expect(await brokerApi.tokenValue({}, 'c1', 'read')).toMatchObject({ ok: true, data: null })
    expect(ipc.calls.filter(([name]) => name === 'broker_connection_token_value').map(([, args]) => args)).toEqual([{ connectionId: 'c1', purpose: 'send' }, { connectionId: 'c1', purpose: 'read' }])
    // The test's answer is Rust's envelope: a refusal keeps its code, a success answers the Pulsar as it is now stored.
    stand('broker_test_connection', () => ({ source: 'pulsar-admin-rest', observedAt: '', freshnessMs: 0, warnings: [], error: { code: 'SOURCE_UNAVAILABLE', message: 'no route', retryable: true } }))
    expect(await brokerApi.testConnection({}, 'c1')).toMatchObject({ ok: false, code: 'SOURCE_UNAVAILABLE', status: 503 })
    stand('broker_test_connection', () => ({ source: 'pulsar-admin-rest', observedAt: '', freshnessMs: 0, warnings: [], data: {} }))
    expect(await brokerApi.testConnection({}, 'c1')).toMatchObject({ ok: true, data: { id: 'c1' } })
  })

  it('a new Pulsar is one upsert, writable to any of its topics with a send token, its tokens going to the credential store', async () => {
    const stored: unknown[] = []
    stand('broker_upsert_connection', (args) => {
      const row = { ...ROW, ...(args.draft as object) }
      stored.push(row)
      return row
    })
    stand('broker_list_connections', () => [ROW, ...stored])
    stand('broker_set_connection_masks', () => EXTRAS)
    const created = await brokerApi.createConnection({}, {
      name: 'QAT', environment: 'qat', service_url: 'pulsar+ssl://qat.example:6651', admin_url: 'https://qat.example:8443',
      mask_rules: [{ exact: 'password' }],
    }, { send: 'send-token', read: '' })
    const upsert = ipc.calls.find(([command]) => command === 'broker_upsert_connection')![1]
    expect(upsert).toMatchObject({ secret: 'send-token', produceSecret: 'send-token' })
    expect(upsert.draft).toMatchObject({ readOnly: false, sendAnyTopic: true, produceNamespaceAllowlist: [], produceTopicAllowlist: [], authType: 'jwt', environmentKind: 'qat' })
    expect(ipc.calls.find(([command]) => command === 'broker_set_connection_masks')![1]).toMatchObject({ rules: [{ exact: 'password' }] })
    // The answer is read back from Penguin's rows: no token ever comes back.
    expect(created).toMatchObject({ ok: true, data: { name: 'QAT', service_url: 'pulsar+ssl://qat.example:6651' } })
    expect(JSON.stringify(created)).not.toContain('send-token')
  })

  it('a new Pulsar that needs no token can send to any topic, and a read token alone does not make it writable', async () => {
    stand('broker_upsert_connection', (args) => ({ ...ROW, ...(args.draft as object) }))
    const base = { name: 'QAT', environment: 'qat' as const, service_url: 'pulsar+ssl://qat.example:6651', admin_url: 'https://qat.example:8443', mask_rules: [] }
    await brokerApi.createConnection({}, { ...base, service_url: 'pulsar://127.0.0.1:6650', admin_url: null }, { send: '', read: '' })
    await brokerApi.createConnection({}, base, { send: '', read: 'read-token' })
    const drafts = ipc.calls.filter(([command]) => command === 'broker_upsert_connection').map(([, args]) => args as { draft: object; produceSecret?: string })
    expect(drafts.map((one) => one.draft)).toMatchObject([
      { readOnly: false, sendAnyTopic: true, authType: 'none' },
      { readOnly: true, sendAnyTopic: true, authType: 'jwt' },
    ])
    expect(drafts.map((one) => one.produceSecret ?? null)).toEqual([null, null])
  })

  it('a save of an existing Pulsar never asks for any topic: it keeps its own switch and allowlist', async () => {
    const kept = { ...ROW, readOnly: false, produceNamespaceAllowlist: ['public/approved'], produceTopicAllowlist: ['persistent://public/approved/orders'] }
    stand('broker_list_connections', () => [kept])
    stand('broker_upsert_connection', (args) => ({ ...kept, ...(args.draft as object) }))
    const input = { name: 'Renamed', environment: 'qat' as const, service_url: ROW.brokerUrl, admin_url: ROW.adminUrl, mask_rules: [] }
    await brokerApi.updateConnection({}, 'c1', ROW.configVersion, input)
    const draft = (ipc.calls.find(([command]) => command === 'broker_upsert_connection')![1] as { draft: Record<string, unknown> }).draft
    expect(draft).toMatchObject({ readOnly: false, produceNamespaceAllowlist: ['public/approved'], produceTopicAllowlist: ['persistent://public/approved/orders'] })
    expect(draft).not.toHaveProperty('sendAnyTopic')
  })

  it('a Pulsar stored whose rules then fail is said as added without its rules, naming it, never as a plain failure', async () => {
    stand('broker_upsert_connection', (args) => ({ ...ROW, ...(args.draft as object) }))
    stand('broker_set_connection_masks', () => { throw { code: 'NOT_FOUND', message: 'store busy', retryable: true } })
    const result = await brokerApi.createConnection({}, { name: 'QAT', environment: 'qat', service_url: 'pulsar://127.0.0.1:6650', admin_url: null, mask_rules: [{ exact: 'password' }] }, { send: '', read: '' })
    const upsert = (ipc.calls.find(([command]) => command === 'broker_upsert_connection')![1] as { draft: { id: string } }).draft
    expect(result).toMatchObject({ ok: false, code: 'rulesNotSaved', details: { code: 'rulesNotSaved', connection_id: upsert.id } })
    expect(result.ok ? '' : result.message).toContain('store busy')
    expect(commands().filter((command) => command === 'broker_upsert_connection')).toHaveLength(1)
  })

  it('Penguin\'s rules refuse a connection before anything is stored', async () => {
    const base = { name: 'n', environment: 'qat' as const, admin_url: null, mask_rules: [] }
    const refused = [
      await brokerApi.createConnection({}, { ...base, service_url: 'http://not-pulsar' }, { send: '', read: '' }),
      await brokerApi.createConnection({}, { ...base, service_url: 'pulsar://plain:6650' }, { send: 'token', read: '' }),
      await brokerApi.createConnection({}, { ...base, service_url: 'pulsar+ssl://h:6651', admin_url: 'http://remote:8080' }, { send: 'token', read: '' }),
      await brokerApi.createConnection({}, { ...base, service_url: 'pulsar://h:6650', admin_url: 'http://h:8080/admin' }, { send: '', read: '' }),
      // A read token alone is a token too: it travels only over TLS.
      await brokerApi.createConnection({}, { ...base, service_url: 'pulsar://plain:6650' }, { send: '', read: 'read-token' }),
      await brokerApi.createConnection({}, { ...base, service_url: 'pulsar+ssl://h:6651', admin_url: 'http://remote:8080' }, { send: '', read: 'read-token' }),
    ]
    for (const result of refused) expect(result).toMatchObject({ ok: false, code: 'invalidConnection', status: 422 })
    expect(commands()).toEqual([])
  })

  it('a save over a newer revision is a conflict, and a rules-only change touches no connection row', async () => {
    const input = { name: 'QAT', environment: 'qat' as const, service_url: ROW.brokerUrl, admin_url: ROW.adminUrl, mask_rules: [] }
    expect(await brokerApi.updateConnection({}, 'c1', 2, input)).toMatchObject({ ok: false, status: 409, code: 'CONFLICT' })
    stand('broker_set_connection_masks', () => EXTRAS)
    ipc.calls.length = 0
    await brokerApi.updateConnection({}, 'c1', 3, { ...input, mask_rules: [{ contains: 'token' }] })
    expect(commands()).not.toContain('broker_upsert_connection')
    expect(commands()).toContain('broker_set_connection_masks')
  })

  it('stop, resume, archive and a token go to their own commands, an archive with the revision it was read at', async () => {
    for (const command of ['broker_stop_connection', 'broker_resume_connection', 'broker_archive_connection', 'broker_set_connection_token']) stand(command, () => EXTRAS)
    stand('broker_list_connections', () => [{ ...ROW, brokerUrl: 'pulsar+ssl://qat.example:6651', adminUrl: 'https://qat.example:8443' }])
    await brokerApi.stopConnection({}, 'c1')
    await brokerApi.resumeConnection({}, 'c1')
    await brokerApi.archiveConnection({}, 'c1', 3)
    await brokerApi.setToken({}, 'c1', 'read', 'secret-value')
    const sent = ipc.calls.filter(([command]) => !command.startsWith('broker_list'))
    expect(sent).toEqual([
      ['broker_stop_connection', { connectionId: 'c1' }],
      ['broker_resume_connection', { connectionId: 'c1' }],
      ['broker_archive_connection', { connectionId: 'c1', expectedConfigVersion: 3 }],
      ['broker_set_connection_token', { connectionId: 'c1', purpose: 'read', value: 'secret-value' }],
    ])
  })

  it('a token is never set on a Pulsar whose addresses are not encrypted', async () => {
    stand('broker_set_connection_token', () => EXTRAS)
    // c1 is pulsar://localhost with an http://localhost admin address.
    expect(await brokerApi.setToken({}, 'c1', 'read', 'secret-value')).toMatchObject({ ok: false, code: 'invalidConnection', status: 422 })
    expect(await brokerApi.setToken({}, 'c1', 'send', 'secret-value')).toMatchObject({ ok: false, code: 'invalidConnection', status: 422 })
    stand('broker_list_connections', () => [{ ...ROW, brokerUrl: 'pulsar+ssl://h:6651', adminUrl: 'http://remote:8080' }])
    expect(await brokerApi.setToken({}, 'c1', 'read', 'secret-value')).toMatchObject({ ok: false, code: 'invalidConnection' })
    expect(commands()).not.toContain('broker_set_connection_token')
  })

  it('a refusal Rust sends whole keeps its code and status: a conflict is a 409', async () => {
    stand('broker_archive_connection', () => { throw { code: 'CONFLICT', message: 'this Pulsar changed since it was read', retryable: false } })
    expect(await brokerApi.archiveConnection({}, 'c1', 2)).toMatchObject({ ok: false, status: 409, code: 'CONFLICT', message: 'this Pulsar changed since it was read' })
  })

  it('a failure from Rust is a refusal the page can say, never a throw', async () => {
    stand('broker_stop_connection', () => { throw new Error('this Pulsar is archived: it cannot be changed') })
    expect(await brokerApi.stopConnection({}, 'c1')).toMatchObject({ ok: false, code: 'REFUSED', message: 'this Pulsar is archived: it cannot be changed' })
  })
})

describe('a topic', () => {
  it('names are read as Pulsar writes them, and anything else is refused', () => {
    expect(topicRef('persistent://shop/orders/created')).toEqual({ tenant: 'shop', namespace: 'orders', topic: 'created', persistent: true })
    expect(topicRef('non-persistent://shop/orders/live')).toMatchObject({ persistent: false })
    expect(topicRef('shop/orders/created')).toMatchObject({ tenant: 'shop', persistent: true })
    expect(topicRef('created')).toEqual({ tenant: 'public', namespace: 'default', topic: 'created', persistent: true })
    for (const bad of ['', 'a/b', 'persistent://a/b', 'a//c', 'a b/c/d', 'persistent://created']) expect(topicRef(bad), bad).toBeNull()
  })

  it('a namespace is listed by name only, a non-loading read', async () => {
    stand('broker_list_topic_names', () => ok([{ fullName: ORDERS, shortName: 'orders', persistent: true, partitioned: false }]))
    expect(await brokerApi.listTopics({}, 'c1', 'public/p1')).toMatchObject({ ok: true, data: { items: [ORDERS] } })
    expect(ipc.calls.at(-1)).toEqual(['broker_list_topic_names', { connectionId: 'c1', tenant: 'public', namespace: 'p1', includeNonPersistent: true }])
  })

  it('its state is read only after the open rule opened it in this connection\'s session, once', async () => {
    const first = await brokerApi.topicState({}, { connection_id: 'c1', topic: ORDERS })
    expect(first.ok).toBe(true)
    const reads = commands().filter((command) => command.startsWith('broker_') && !command.startsWith('broker_list'))
    expect(reads).toEqual(['broker_begin_topic_session', 'broker_open_topic', 'broker_get_topic_workspace'])
    const open = ipc.calls.find(([command]) => command === 'broker_open_topic')![1]
    const workspace = ipc.calls.find(([command]) => command === 'broker_get_topic_workspace')![1]
    expect(open).toMatchObject({ connectionId: 'c1', tenant: 'public', namespace: 'p1', topic: 'orders', persistent: true, confirmed: false })
    expect(workspace.sessionId).toBe(open.sessionId)
    expect(workspace.request).toEqual({ ageScope: 'measured', internalStats: false, inactivePolicy: false, observe: {} })
    ipc.calls.length = 0
    await brokerApi.topicState({}, { connection_id: 'c1', topic: ORDERS })
    expect(commands().filter((command) => !command.startsWith('broker_list'))).toEqual(['broker_get_topic_workspace'])
  })

  it('an idle topic the open rule asks about is not read until the person says so', async () => {
    stand('broker_open_topic', (args) => ok(args.confirmed === true ? OPENED : { ...openWire.confirmRequired, fullName: 'persistent://public/p1/idle' }))
    const asked = await brokerApi.topicState({}, { connection_id: 'c1', topic: 'persistent://public/p1/idle' })
    expect(asked).toMatchObject({ ok: false, code: OPEN_CONFIRM })
    expect(commands()).not.toContain('broker_get_topic_workspace')
    const read = await brokerApi.topicState({}, { connection_id: 'c1', topic: 'persistent://public/p1/idle' }, true)
    expect(read.ok).toBe(true)
  })

  it('a topic that is not there is said as missing, and nothing is read', async () => {
    stand('broker_open_topic', () => ok(openWire.notFound))
    expect(await brokerApi.topicState({}, { connection_id: 'c1', topic: 'persistent://public/p1/missing' })).toMatchObject({ ok: false, status: 404 })
    expect(commands()).not.toContain('broker_get_topic_workspace')
  })

  it('an archived Pulsar, or one with no admin address, opens nothing', async () => {
    expect(await brokerApi.topicState({}, { connection_id: 'c2', topic: ORDERS })).toMatchObject({ ok: false, code: 'connectionArchived' })
    expect(commands().filter((command) => !command.startsWith('broker_list'))).toEqual([])
  })

  it('a stale session is begun again once, then the topic is opened in the new one', async () => {
    let opens = 0
    stand('broker_open_topic', () => {
      opens += 1
      return opens === 1 ? { ...ENVELOPE, error: { code: 'READ_ONLY_BLOCKED', message: 'Stale topic session: open the topic again.', retryable: false } } : ok(OPENED)
    })
    expect((await brokerApi.topicState({}, { connection_id: 'c1', topic: 'persistent://public/p1/stale' })).ok).toBe(true)
    expect(commands().filter((command) => command === 'broker_begin_topic_session').length).toBeGreaterThanOrEqual(1)
    expect(opens).toBe(2)
  })

  it('the state is the broker\'s own field names, counters as their digits, and unsupported for what was not reported', () => {
    const state = topicStateOf(workspaceWire.observed as never, 7)
    expect(state.observed_at_unix_ms).toBe(7)
    expect(state.native).toMatchObject({ msgRateIn: 2.5, msgRateOut: 3, msgInCounter: '0', storageSize: '0' })
    expect(state.native).not.toHaveProperty('bytesInCounter')
    expect(state.summary.backlog_messages).toEqual({ support: 'supported', value: 22 })
    expect(state.summary.messages_in_total).toEqual({ support: 'supported', value: '0' })
    expect(state.summary.consumer_group_lag).toEqual({ support: 'unsupported' })
    expect(state.partitions_total).toBe(0)
    const subs = state.native.subscriptions as Record<string, { msgBacklog: number }>
    expect(Object.keys(subs)).toEqual(['audit', 'billing', 'drained', 'unreported'])
    const counted = state.summary.subscriptions.value as Array<{ name: string; consumers: unknown }>
    expect(counted.find((row) => row.name === 'audit')?.consumers).toEqual({ support: 'supported', value: 1 })
  })
})

describe('the messages view', () => {
  it('opens the topic, then sends its read as JSON text and reads the answer exactly (Rule 1)', async () => {
    stand('broker_view_messages', () => '{"limited":true,"notice":"n","result":"ENTRY","entry":{"entry_id":"118:7","publish_time":null,"producer_name":null,"properties":[],"limits":[],"messages":[{"index":0,"key":null,"properties":[],"size":9,"sha256":"a","body":{"kind":"json","text":"{\\"id\\":18446744073709551615}"}}]},"partitions":[],"partitions_total":null,"subscription":null,"reason":null,"big":18446744073709551615}')
    const result = await brokerApi.viewMessages({}, {
      connection_id: 'c1', topic: ORDERS, read: { kind: 'ledger_entry', ledger_id: 118, entry_id: 7 }, reveal_opaque: false,
    })
    expect(commands().indexOf('broker_open_topic')).toBeLessThan(commands().indexOf('broker_view_messages'))
    const sent = ipc.calls.find(([command]) => command === 'broker_view_messages')![1]
    expect(typeof sent.bodyText).toBe('string')
    expect(JSON.parse(sent.bodyText as string)).toMatchObject({
      connection_id: 'c1', tenant: 'public', namespace: 'p1', topic: 'orders', persistent: true,
      read: { kind: 'ledger_entry', ledger_id: 118, entry_id: 7 }, reveal_opaque: false,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data.entry?.messages[0]?.body.text).toBe('{"id":18446744073709551615}')
    expect((result.data as unknown as { big: unknown }).big).toEqual(new ExactNumber('18446744073709551615'))
  })

  it('a topic Rust no longer holds opened is opened again on the next read', async () => {
    const TOPIC = 'persistent://public/p1/reopen'
    stand('broker_open_topic', () => ok({ ...OPENED, fullName: TOPIC }))
    let views = 0
    stand('broker_view_messages', () => {
      views += 1
      // Rust's refusal crosses IPC whole: its code, not its English sentence, says the topic must be opened again.
      if (views === 1) throw { code: 'READ_ONLY_BLOCKED', message: `Not opened in this session: open ${TOPIC} first.`, retryable: false }
      return '{"limited":true,"notice":"n","result":"NOT_FOUND","entry":null,"partitions":[],"partitions_total":null,"subscription":null,"reason":null}'
    })
    const read = { kind: 'examine', from: 'earliest', position: 1 } as const
    expect(await brokerApi.viewMessages({}, { connection_id: 'c1', topic: TOPIC, read })).toMatchObject({ ok: false, code: 'READ_ONLY_BLOCKED' })
    expect(await brokerApi.viewMessages({}, { connection_id: 'c1', topic: TOPIC, read })).toMatchObject({ ok: true, data: { result: 'NOT_FOUND' } })
    expect(commands().filter((command) => command === 'broker_open_topic')).toHaveLength(2)
  })

  it('a read Rust refuses keeps its code: a forbidden read is a 403 the page can name', async () => {
    stand('broker_view_messages', () => { throw { code: 'FORBIDDEN', message: 'the admin address refused this read', retryable: false } })
    const read = { kind: 'examine', from: 'earliest', position: 1 } as const
    expect(await brokerApi.viewMessages({}, { connection_id: 'c1', topic: ORDERS, read })).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN' })
  })

  it('a command that does not answer JSON text is a refusal, never a rounded value', async () => {
    stand('broker_view_messages', () => ({ result: 'ENTRY' }))
    const result = await brokerApi.viewMessages({}, { connection_id: 'c1', topic: ORDERS, read: { kind: 'examine', from: 'latest', position: 1 } })
    expect(result).toMatchObject({ ok: false, code: 'REFUSED' })
  })
})

describe('a backlog over several subscriptions', () => {
  it('is summed exactly, as digits once it is past what a number holds', () => {
    expect(exactSum([1, 2, 3])).toBe(6)
    expect(exactSum([Number.MAX_SAFE_INTEGER, 2])).toBe('9007199254740993')
    expect(exactSum([])).toBe(0)
  })
})

describe('sending and the sends ledger', () => {
  it('each reaches its own Penguin send command (the answers: penguinBrokerSendApi.test.ts)', async () => {
    stand('broker_send_prepare', () => ({ requestId: 'k', status: 'rejected', confirmationToken: null, error: { code: 'readOnlyBlocked', message: 'read-only', retryable: false, mayHavePublished: false } }))
    stand('broker_list_sends', () => ({ items: [], nextAfter: null }))
    stand('broker_get_send', () => null)
    stand('broker_resolve_send', () => { throw { code: 'NOT_FOUND', message: 'this send is not in the ledger', retryable: false } })
    const results = await Promise.all([
      brokerApi.send({}, { connection_id: 'c1', idempotency_key: 'k', topic: ORDERS, content_type: 'json', body: '{}' }),
      brokerApi.listSends({}, {}),
      brokerApi.getSend({}, 'x'),
      brokerApi.resolveSend({}, 'x', 'ABANDONED'),
    ])
    expect(commands()).toEqual(['broker_send_prepare', 'broker_list_sends', 'broker_get_send', 'broker_resolve_send'])
    expect(results.map((result) => result.ok ? 'answer' : result.status)).toEqual(['answer', 'answer', 404, 404])
  })
})
