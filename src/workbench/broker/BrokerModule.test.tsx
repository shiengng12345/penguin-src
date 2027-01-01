// The Broker's pages over the real adapter: only `invoke` is stood in, with the Rust side's checked-in wire fixtures,
// so what is on screen is what Penguin's commands answered. No organization, role or grant exists anywhere here.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import workspaceWire from '../../../src-tauri/tests/fixtures/broker/console-p1/topic-workspace.wire.json'
import openWire from '../../../src-tauri/tests/fixtures/broker/console-p1/open-topic-results.wire.json'
import sendWire from '../../../src-tauri/tests/fixtures/broker/console-p1/send-ledger.wire.json'

type Handler = (args: Record<string, unknown>) => unknown
const ipc = vi.hoisted(() => ({ handlers: new Map<string, Handler>(), calls: [] as Array<[string, Record<string, unknown>]> }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    ipc.calls.push([command, args])
    const handler = ipc.handlers.get(command)
    if (handler !== undefined) return handler(args)
    // Penguin's store reads its saved data at start: none here.
    if (command === 'db_list_app_values') return {}
    if (command.startsWith('db_list_')) return []
    if (command.startsWith('db_count_')) return 0
    if (command.startsWith('db_')) return null
    throw new Error(`no stand-in for ${command}`)
  }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))

import type { BrokerConnection } from './brokerApi'
import { BrokerModule, BrokerPages } from './BrokerModule'
import { openLink, openTarget, resetOpenTargets } from '../openLink'
import { noticesNow } from '../components/page'
import { expectPinnedIn, pinLook } from '@/test/pinned'
import { groupBySite, sceneRows } from './BrokerPulsars'
import { forgetQueueViews } from './queue/BrokerQueue'
import { forgetPulsarChecks } from './pulsarListCheck'
import { resetSitesForTests } from '../sites/sitesApi'

const ENVELOPE = { source: 'pulsar-admin-rest', observedAt: '2026-11-01T02:26:40.000Z', freshnessMs: 0, warnings: [] }
const ok = (data: unknown) => ({ ...ENVELOPE, data })
const ROW = {
  id: 'c1', kind: 'pulsar', environmentKind: 'qat', environmentFingerprint: 'f', configVersion: 3, name: 'QAT', color: 'blue',
  adminUrl: 'http://localhost:8080', brokerUrl: 'pulsar://localhost:6650', authType: 'none', secretHandleId: null,
  produceSecretHandleId: null, produceNamespaceAllowlist: [], produceTopicAllowlist: [], defaultTenant: 'public', defaultNamespace: 'default',
  // A Pulsar that needs no token sends (connection_extras::any_topic_read_only): the tests press Send on it.
  readOnly: false, tlsVerify: true, tlsCaPath: null, timeoutMs: 10000, lastStatus: 'ok', lastCheckedAt: null, brokerVersion: null,
  capabilities: null, createdAt: 1, updatedAt: 1,
}
const UAT = { ...ROW, id: 'c2', name: 'UAT', environmentKind: 'uat', brokerUrl: 'pulsar://uat:6650', configVersion: 1 }
interface Extras {
  connectionId: string; configVersion: number; stoppedAt: number | null; archivedAt: number | null
  maskRules: Array<{ exact: string } | { contains: string }>; readTokenVersion: number; sendTokenVersion: number; sendAnyTopic?: boolean
}
const EXTRAS: Extras = { connectionId: 'c1', configVersion: 3, stoppedAt: null, archivedAt: null, maskRules: [], readTokenVersion: 0, sendTokenVersion: 0 }
const ORDERS = 'persistent://public/p1/orders'
const OPENED = { ...openWire.opened, fullName: ORDERS, partitioned: false, partitionsListed: 0 }
const stand = (command: string, handler: Handler): void => { ipc.handlers.set(command, handler) }
const called = (command: string): Array<Record<string, unknown>> => ipc.calls.filter(([name]) => name === command).map(([, args]) => args)

let extras: Extras[] = []
beforeEach(() => {
  ipc.handlers.clear()
  ipc.calls.length = 0
  // A topic's queue tickets outlive its view for the whole run: no test sees another's.
  forgetQueueViews()
  // The list tests each Pulsar once when it opens: no test sees another's results.
  forgetPulsarChecks()
  extras = [EXTRAS, { ...EXTRAS, connectionId: 'c2', configVersion: 1, stoppedAt: 1_793_500_000_000 }]
  stand('broker_list_connections', () => [ROW, UAT])
  stand('sites_list', () => [{ key: 'HOME', environments: [] }])
  stand('broker_list_connection_extras', () => extras)
  stand('broker_begin_topic_session', () => 's1')
  stand('broker_open_topic', () => ok(OPENED))
  stand('broker_get_topic_workspace', () => ok(workspaceWire.observed))
  // The sends ledger is read on every page: empty unless a test says otherwise.
  stand('broker_list_sends', () => ({ items: [], nextAfter: null }))
  window.history.replaceState(null, '', '/')
})

/** The banner's ledger reads on entering a page: the undecided UNKNOWNs, then the sends under way. */
const LEDGER_READS = [
  { query: { state: 'UNKNOWN', undecided: true, limit: 200 } },
  { query: { state: 'SENDING', limit: 200 } },
]

const place = (env: string, pulsars: string[] = []) => ({ env, vaultUrl: null, argoUrl: null, pulsars, vaultStatus: null, argoStatus: null })
/** The owner's sites as Settings › 站点与环境 holds them: UAT (c2) is bound to CP / UAT, QAT (c1) nowhere. */
const SITES = [{ key: 'CP', environments: [place('QAT'), place('UAT', ['c2'])] }, { key: 'HOME', environments: [] }]
const withSites = (sites: unknown = SITES): void => { resetSitesForTests(); stand('sites_list', () => sites) }
/** A Pulsar a token may be kept for: both its addresses are encrypted. */
const TLS = { ...ROW, brokerUrl: 'pulsar+ssl://broker.example:6651', adminUrl: 'https://broker.example:8443' }
const choose = async (testId: string, option: string): Promise<void> => {
  fireEvent.click(within(screen.getByTestId(testId)).getByRole('button'))
  fireEvent.click(await screen.findByRole('option', { name: option }))
}
/** The place picker: a site, then one of its environments. */
const choosePlace = async (testId: string, site: string, environment: string): Promise<void> => {
  await choose(testId, site)
  fireEvent.click(await screen.findByRole('option', { name: environment }))
}

describe('the Pulsars', () => {
  it('lists every Pulsar under the owner\'s own sites, the rest under no site, from what is stored: no site or environment of Penguin\'s own', async () => {
    withSites()
    pinLook()
    render(<BrokerPages path={[]} />)
    const list = await screen.findByTestId('broker-pulsar-list')
    // The card's head (the search, the show switch) stays at the page's top while the list scrolls (owner 2026-12-06):
    // the card clips its overflow, it is no scroll box of its own.
    expectPinnedIn(list.querySelector('header')!, screen.getByTestId('broker-pulsars'))
    const bound = within(await screen.findByTestId('broker-site-CP'))
    // Under its site, with the environment it is bound to; its address in full.
    expect(bound.getByTestId('broker-pulsar-c2').textContent).toContain('UAT')
    expect(bound.getByTestId('broker-pulsar-c2').textContent).toContain('pulsar://uat:6650')
    expect(bound.getByTestId('broker-pulsar-c2').textContent).toContain('Sending stopped')
    const unbound = within(screen.getByTestId('broker-site-none'))
    expect(unbound.getByTestId('broker-pulsar-c1').textContent).toContain('pulsar://localhost:6650')
    // A site with no Pulsar gets no band, and nothing is put under a site the owner did not make.
    expect(screen.queryByTestId('broker-site-HOME')).toBeNull()
    expect(list.textContent).not.toMatch(/LOCAL|This machine|Production|Staging|Development|External/)
    expect(screen.getByTestId('broker-add-pulsar').getAttribute('href')).toBe('#broker/connections/new')
    expect(screen.getByTestId('broker-pulsar-c1-open').getAttribute('href')).toBe('#broker/topics/c1')
    expect(screen.getByTestId('broker-pulsar-c1-settings').getAttribute('href')).toBe('#broker/pulsar/c1/settings')
    // Penguin's own records, the sends ledger's two banner reads, and the read-only test of each Pulsar: nothing else.
    expect(new Set(ipc.calls.map(([command]) => command).filter((command) => command.startsWith('broker_') && command !== 'broker_list_sends'))).toEqual(new Set(['broker_list_connections', 'broker_list_connection_extras', 'broker_test_connection']))
    expect(called('broker_list_sends')).toEqual(LEDGER_READS)
    resetSitesForTests()
  })

  it('tests every Pulsar once when the list opens, says how each answered, and not again within five minutes', async () => {
    const CAPS = { probedAt: 1, brokerVersion: '4.2.4', clusters: [], endpoints: { broker_version: { path: '/', method: 'GET', status: 200, ok: true, latencyMs: 123, reason: null } } }
    stand('broker_test_connection', (args) => args.connectionId === 'c1'
      ? ok(CAPS)
      : { ...ENVELOPE, error: { code: 'TIMEOUT', message: 'no answer in 10s', retryable: true } })
    const first = render(<BrokerPages path={[]} />)
    await waitFor(() => expect(screen.getByTestId('broker-pulsar-c1-state').textContent).toMatch(/^Connected · 123 ms/))
    await waitFor(() => expect(screen.getByTestId('broker-pulsar-c2-state').textContent).toMatch(/^Timed out/))
    expect(screen.getByTestId('broker-pulsar-c2-state').getAttribute('title')).toMatch(/^No answer in 10s\nChecked at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d MYT$/)
    expect(called('broker_test_connection')).toEqual([{ connectionId: 'c1' }, { connectionId: 'c2' }])
    // Back on the page soon after: the results are kept, nothing is tested again.
    first.unmount()
    render(<BrokerPages path={[]} />)
    await screen.findByTestId('broker-pulsar-c1-state')
    expect(screen.getByTestId('broker-pulsar-c1-state').textContent).toMatch(/^Connected · 123 ms/)
    expect(called('broker_test_connection')).toHaveLength(2)
    // 检测 tests that one again; 全部检测 tests every one.
    fireEvent.click(screen.getByTestId('broker-pulsar-c2-check'))
    await waitFor(() => expect(called('broker_test_connection')).toHaveLength(3))
    expect(called('broker_test_connection')[2]).toEqual({ connectionId: 'c2' })
    await waitFor(() => expect(screen.getByTestId('broker-pulsars-check-all')).toHaveProperty('disabled', false))
    fireEvent.click(screen.getByTestId('broker-pulsars-check-all'))
    await waitFor(() => expect(called('broker_test_connection')).toHaveLength(5))
    // Only the test: nothing is sent, stopped or changed.
    expect(ipc.calls.map(([command]) => command).filter((command) => /send_|stop|resume|upsert|archive|set_/.test(command) && command !== 'broker_list_sends')).toEqual([])
  })

  it('leaving while a test runs and coming back still shows its answer, without testing again', async () => {
    const answers: Array<(value: unknown) => void> = []
    stand('broker_test_connection', () => new Promise((resolve) => { answers.push(resolve) }))
    const first = render(<BrokerPages path={[]} />)
    await waitFor(() => expect(called('broker_test_connection').length).toBeGreaterThan(0))
    first.unmount()
    render(<BrokerPages path={[]} />)
    await waitFor(() => expect(screen.getByTestId('broker-pulsar-c1-state').textContent).toBe('Checking…'))
    stand('broker_test_connection', () => ok({ endpoints: {} }))
    act(() => answers.forEach((answer) => answer(ok({ endpoints: { broker_version: { path: '/', method: 'GET', status: 200, ok: true, latencyMs: 7, reason: null } } }))))
    await waitFor(() => expect(screen.getByTestId('broker-pulsar-c1-state').textContent).toMatch(/^Connected · 7 ms/))
    expect(called('broker_test_connection').filter((args) => args.connectionId === 'c1')).toHaveLength(1)
  })

  it('an archived Pulsar is never tested', async () => {
    extras = [{ ...EXTRAS, archivedAt: 5 }, { ...EXTRAS, connectionId: 'c2', configVersion: 1 }]
    stand('broker_test_connection', () => ok({ endpoints: {} }))
    render(<BrokerPages path={[]} />)
    await waitFor(() => expect(called('broker_test_connection')).toEqual([{ connectionId: 'c2' }]))
    expect(screen.queryByTestId('broker-pulsar-c1-check')).toBeNull()
  })

  it('with no site at all the Pulsars are simply listed, and none can be bound', async () => {
    withSites([])
    render(<BrokerPages path={[]} />)
    const group = await screen.findByTestId('broker-site-none')
    expect(within(group).queryByRole('heading')).toBeNull()
    expect(screen.queryByTestId('broker-pulsar-c1-bind')).toBeNull()
    resetSitesForTests()
  })

  it('a Pulsar with no site is bound to one right there, without going to Settings', async () => {
    withSites()
    stand('sites_pulsar_bind', () => SITES)
    render(<BrokerPages path={[]} />)
    await screen.findByTestId('broker-pulsar-c1-bind')
    // Only a Pulsar bound nowhere offers it.
    expect(screen.queryByTestId('broker-pulsar-c2-bind')).toBeNull()
    await choosePlace('broker-pulsar-c1-bind', 'CP', 'QAT')
    await waitFor(() => expect(called('sites_pulsar_bind')).toEqual([{ connectionId: 'c1', site: 'CP', env: 'QAT' }]))
    resetSitesForTests()
  })

  it('stops sending from the row, through Penguin\'s stop command', async () => {
    stand('broker_stop_connection', () => EXTRAS)
    render(<BrokerPages path={[]} />)
    const row = await screen.findByTestId('broker-pulsar-c1')
    fireEvent.click(within(row).getByRole('button', { name: 'Stop sending' }))
    await waitFor(() => expect(called('broker_stop_connection')).toEqual([{ connectionId: 'c1' }]))
    // A stopped one offers the way back.
    expect(within(screen.getByTestId('broker-pulsar-c2')).getByRole('button', { name: 'Resume sending' })).toBeTruthy()
  })

  it('archived Pulsars are kept apart: shown on request, and never opened', async () => {
    extras = [EXTRAS, { ...EXTRAS, connectionId: 'c2', configVersion: 1, archivedAt: 9 }]
    render(<BrokerPages path={[]} />)
    await screen.findByTestId('broker-pulsar-c1')
    expect(screen.queryByTestId('broker-pulsar-c2')).toBeNull()
    fireEvent.click(within(screen.getByTestId('broker-pulsars-show')).getByRole('radio', { name: 'Archived 1' }))
    const row = await screen.findByTestId('broker-pulsar-c2')
    expect(row.textContent).toContain('Archived')
    expect(screen.queryByTestId('broker-pulsar-c2-open')).toBeNull()
    expect(within(row).queryByRole('button', { name: /sending/ })).toBeNull()
    // Its name leads to what can still be read: its settings.
    expect(within(row).getByRole('link', { name: 'UAT' }).getAttribute('href')).toBe('#broker/pulsar/c2/settings')
  })

  it('with no Pulsar the page says so and offers the one thing to do', async () => {
    stand('broker_list_connections', () => [])
    extras = []
    render(<BrokerPages path={[]} />)
    const empty = await screen.findByTestId('broker-no-pulsar')
    expect(empty.textContent).toContain('No Pulsar yet')
    expect(within(empty).getByTestId('empty-steps').querySelectorAll('li')).toHaveLength(3)
    expect(within(empty).getByTestId('broker-add-pulsar').getAttribute('href')).toBe('#broker/connections/new')
  })

  it('inside a Pulsar with no topic yet, the page says how to start, and its button goes to the topic search', async () => {
    render(<BrokerPages path={['topics', 'c1']} />)
    const empty = await screen.findByTestId('broker-pick-first')
    expect(within(empty).getByTestId('empty-steps').querySelectorAll('li')).toHaveLength(3)
    expect(screen.queryByTestId('broker-composer')).toBeNull()
    fireEvent.click(within(empty).getByTestId('broker-pick-find'))
    expect(document.activeElement).toBe(screen.getByTestId('broker-targets-find'))
  })

  it('groups by the sites\' own order and each site\'s environments\' order; the scene counts the last tests', () => {
    const one = (id: string, name: string, over: Partial<BrokerConnection> = {}): BrokerConnection => ({
      id, name, environment: 'unknown', service_url: `pulsar://${id}:6650`, admin_url: null, status: 'ACTIVE', read_only: true, last_status: 'unknown', version: 1,
      stopped_at_ms: null, mask_rules: [], send_token_version: 0, read_token_version: 0, default_namespace: 'public/default', send_any_topic: true, ...over,
    })
    const sites = [{ key: 'NP', environments: [place('UAT', ['n1'])] }, { key: 'CP', environments: [place('QAT', ['b', 'a']), place('PROD', ['p'])] }] as never
    const all = [one('p', 'Prod'), one('free', 'Zed'), one('b', 'Beta'), one('n1', 'North'), one('a', 'Alpha'), one('free2', 'Able')]
    expect(groupBySite(sites, all).map((group) => [group.site, group.rows.map((row) => row.connection.id)])).toEqual([
      ['NP', ['n1']], ['CP', ['a', 'b', 'p']], [null, ['free2', 'free']],
    ])
    const tested = [one('x', 'X', { last_status: 'ok' }), one('y', 'Y', { last_status: 'unreachable' }), one('z', 'Z', { last_status: 'ok' }), one('w', 'W')]
    // Pulsar is not probed by the network check: the rows follow the Pulsars' own tests only.
    expect(sceneRows(tested).map((row) => [row.key, row.state.word, row.state.live])).toEqual([['ok', '2', true], ['bad', '1', false], ['unchecked', '1', false]])
  })
})

describe('adding a Pulsar', () => {
  const b64 = (value: object): string => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
  const jwt = (claims: object): string => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.c2lnbmF0dXJl`
  const paste = (text: string): void => {
    const box = screen.getByTestId('pulsar-paste') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: text } })
    fireEvent.keyDown(box, { key: 'Enter' })
  }
  const PASSED = {
    stages: [
      { key: 'host', state: 'ok', code: 'reached', detail: 'broker.example:6651' }, { key: 'tls', state: 'ok', code: 'secured' },
      { key: 'login', state: 'ok', code: 'accepted', detail: 'fixture-app' }, { key: 'tenants', state: 'ok', code: 'listed' },
      { key: 'access', state: 'ok', code: 'superuser' },
    ],
    // The admin address that answered: here the second guess.
    outcome: 'ok', host: 'broker.example', port: 6651, subject: 'fixture-app', adminUrl: 'https://broker.example:8443', adminAnswered: true, brokerVersion: '4.2.4',
    canSend: true, canRead: true, timeoutMs: 10_000,
    tenants: [{ name: 'fixture-a', namespaces: 3 }, { name: 'fixture-b', namespaces: 1 }],
  }

  it('starts empty, tells pasted pieces apart, guesses the admin address, tests for real and needs a place before adding', async () => {
    withSites()
    const stored: Array<{ id: string }> = []
    stand('broker_upsert_connection', (args) => { const row = { ...TLS, ...(args.draft as { id: string }) }; stored.push(row); return row })
    stand('broker_list_connections', () => [ROW, UAT, ...stored])
    stand('sites_pulsar_bind', () => SITES)
    stand('broker_check_draft', () => PASSED)
    render(<BrokerPages path={['connections', 'new']} />)
    await screen.findByTestId('pulsar-paste')
    // Nothing preset: no box holds a value or a hint the owner did not type, and both actions wait for an address.
    const boxes = screen.getAllByRole('textbox') as Array<HTMLInputElement | HTMLTextAreaElement>
    expect(boxes.map((box) => [box.value, box.placeholder])).toEqual(boxes.map(() => ['', '']))
    expect((screen.getByTestId('pulsar-test') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('broker-add-save') as HTMLButtonElement).disabled).toBe(true)

    const token = jwt({ sub: 'fixture-app', exp: Math.round(Date.now() / 1000) + 3 * 86400 })
    paste(`service: pulsar+ssl://broker.example:6651\nBearer ${token}`)
    expect(screen.getByTestId('pulsar-heard').textContent).toBe('Recognised: Service address, Token')
    expect((screen.getByTestId('broker-connection-service') as HTMLInputElement).value).toBe('pulsar+ssl://broker.example:6651')
    // The token is shown in full, and what it says of itself is read here, without asking anything.
    expect((screen.getByTestId('broker-connection-token') as HTMLInputElement).value).toBe(token)
    expect(screen.getByTestId('pulsar-token-facts').textContent).toBe('Identity fixture-appToken expires in 3 days')
    expect(called('broker_check_draft')).toEqual([])
    // The admin address is guessed on the same host (https on the host itself first), and says so until a test confirms one.
    expect((screen.getByTestId('broker-connection-admin') as HTMLInputElement).value).toBe('https://broker.example')
    expect(screen.getByTestId('pulsar-admin-note').textContent).toBe('Guessed from the same host; the test confirms it, or tries port 8443 when it does not answer; if neither is right, fill it in')
    expect(screen.getByTestId('pulsar-missing').textContent).toBe('No site and environment chosen yet')

    fireEvent.click(screen.getByTestId('pulsar-test'))
    await waitFor(() => expect(screen.getByTestId('pulsar-verdict').textContent).toContain('Can send, and read'))
    // With the timeout and certificate check the saved connection will use (Settings › Broker defaults).
    // A guess: the other guess goes too, tried when the first does not answer.
    expect(called('broker_check_draft')).toEqual([{ input: { serviceUrl: 'pulsar+ssl://broker.example:6651', adminUrl: 'https://broker.example', adminFallbacks: ['https://broker.example:8443'], token, readToken: null, timeoutMs: 10_000, tlsVerify: true } }])
    // Each gate shows the real answer, and the deck lists the tenants that were found.
    expect(['host', 'tls', 'login', 'tenants', 'access'].map((gate) => screen.getByTestId(`pulsar-gate-${gate}`).dataset.state)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok'])
    expect(screen.getByTestId('pulsar-steps').textContent).toContain('Logged in as fixture-app')
    expect(screen.getByTestId('pulsar-steps').textContent).toContain('Sees 2 tenants and 4 namespaces')
    expect(screen.getByTestId('pulsar-found').textContent).toContain('fixture-a3 namespaces')
    expect(screen.getByTestId('pulsar-admin-note').textContent).toBe('Found automatically')
    // The guess that answered is filled in, and stays when something else is typed: it is the one added.
    expect((screen.getByTestId('broker-connection-admin') as HTMLInputElement).value).toBe('https://broker.example:8443')
    fireEvent.change(screen.getByTestId('broker-connection-read-token'), { target: { value: 'fixture-read-token-000000000000' } })
    fireEvent.change(screen.getByTestId('broker-connection-read-token'), { target: { value: '' } })
    expect((screen.getByTestId('broker-connection-admin') as HTMLInputElement).value).toBe('https://broker.example:8443')
    expect(screen.getByTestId('pulsar-admin-note').textContent).toBe('Found automatically')

    // Adding asks for a place first: one of the owner's sites and environments, or "Not bound" on purpose.
    fireEvent.click(screen.getByTestId('broker-add-save'))
    expect(screen.getByTestId('pulsar-bind-note').textContent).toBe('Pick a site and an environment first; if it really belongs to none, pick “Not bound”.')
    // Said, not only shown: an alert, and focus on the first place to pick.
    expect(screen.getByTestId('pulsar-bind-note').getAttribute('role')).toBe('alert')
    expect(document.activeElement).toBe(screen.getByTestId('pulsar-site-CP'))
    expect(called('broker_upsert_connection')).toEqual([])
    expect(screen.queryByTestId('pulsar-site-HOME')).not.toBeNull()
    fireEvent.click(screen.getByTestId('pulsar-site-CP'))
    expect(screen.queryAllByTestId(/^pulsar-env-/).map((chip) => chip.textContent)).toEqual(['QAT', 'UAT'])
    fireEvent.click(screen.getByTestId('pulsar-env-QAT'))
    expect(screen.getByTestId('pulsar-plate').textContent).toBe('broker.exampleCPQAT')
    fireEvent.click(screen.getByTestId('broker-add-save'))
    await waitFor(() => expect(called('broker_upsert_connection')).toHaveLength(1))
    // The name defaults to the host; one token does both.
    expect(called('broker_upsert_connection')[0]).toMatchObject({
      secret: token, produceSecret: token,
      draft: { name: 'broker.example', brokerUrl: 'pulsar+ssl://broker.example:6651', adminUrl: 'https://broker.example:8443', authType: 'jwt', readOnly: false },
    })
    expect(called('broker_set_connection_masks')).toEqual([])
    await waitFor(() => expect(called('sites_pulsar_bind')).toEqual([{ connectionId: stored[0]!.id, site: 'CP', env: 'QAT' }]))
    await waitFor(() => expect(window.location.hash).toBe(`#broker/topics/${stored[0]!.id}`))
    resetSitesForTests()
  })

  it('a guess found answering stays found when a later test stops before the admin address', async () => {
    withSites([])
    // Rust's answers: the first test passes on the second guess; the second stops at login, before the admin address.
    const STOPPED = { ...PASSED, outcome: 'rejected', adminUrl: 'https://broker.example', adminAnswered: false, tenants: [], stages: [...PASSED.stages.slice(0, 2), { key: 'login', state: 'bad', code: 'rejected' }] }
    let answer: unknown = PASSED
    stand('broker_check_draft', () => answer)
    render(<BrokerPages path={['connections', 'new']} />)
    await screen.findByTestId('pulsar-paste')
    const expires = Math.round(Date.now() / 1000) + 86400
    paste(`service: pulsar+ssl://broker.example:6651\nBearer ${jwt({ sub: 'fixture-app', exp: expires })}`)
    fireEvent.click(screen.getByTestId('pulsar-test'))
    await waitFor(() => expect(screen.getByTestId('pulsar-admin-note').textContent).toBe('Found automatically'))
    // Another token, and a test that never reached the admin address: it says nothing about it.
    fireEvent.change(screen.getByTestId('broker-connection-token'), { target: { value: jwt({ sub: 'fixture-other', exp: expires }) } })
    answer = STOPPED
    await waitFor(() => expect((screen.getByTestId('pulsar-test') as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByTestId('pulsar-test'))
    await waitFor(() => expect(screen.getByTestId('pulsar-gate-login').dataset.state).toBe('bad'))
    expect(called('broker_check_draft')).toHaveLength(2)
    expect((screen.getByTestId('broker-connection-admin') as HTMLTextAreaElement).value).toBe('https://broker.example:8443')
    expect(screen.getByTestId('pulsar-admin-note').textContent).toBe('Found automatically')
  })

  it('a guess in the clear is one address; a typed one is tested alone and kept; a test finding no guess takes "found" back', async () => {
    withSites([])
    // Answers as Rust does: the address tried first, answering as an admin API only while `answering`.
    let answering = true
    stand('broker_check_draft', (args) => {
      const adminUrl = (args.input as { adminUrl: string }).adminUrl
      return answering ? { ...PASSED, adminUrl } : { ...PASSED, outcome: 'admin', adminUrl, adminAnswered: false, tenants: [], stages: [...PASSED.stages.slice(0, 3), { key: 'tenants', state: 'bad', code: 'adminUnreachable' }] }
    })
    render(<BrokerPages path={['connections', 'new']} />)
    await screen.findByTestId('pulsar-paste')
    const admin = screen.getByTestId('broker-connection-admin') as HTMLTextAreaElement
    const note = (): string | null => screen.getByTestId('pulsar-admin-note').textContent
    const press = async (count: number): Promise<Record<string, unknown>> => {
      await waitFor(() => expect((screen.getByTestId('pulsar-test') as HTMLButtonElement).disabled).toBe(false))
      fireEvent.click(screen.getByTestId('pulsar-test'))
      await waitFor(() => expect(called('broker_check_draft')).toHaveLength(count))
      return called('broker_check_draft')[count - 1]!
    }
    const NOT_FOUND = 'Guessing on the same host did not find this Pulsar\'s admin address: fill in the right one'
    paste('pulsar://broker.example:6650')
    expect([admin.value, note()]).toEqual(['http://broker.example:8080', 'Guessed from the same host; the test confirms it, or fill it in'])
    expect(await press(1)).toMatchObject({ input: { adminUrl: 'http://broker.example:8080', adminFallbacks: [] } })
    await waitFor(() => expect(note()).toBe('Found automatically'))
    // A later test that reaches the admin address with no guess answering takes "found" back.
    answering = false
    await press(2)
    await waitFor(() => expect(note()).toBe(NOT_FOUND))
    fireEvent.change(screen.getByTestId('broker-connection-read-token'), { target: { value: 'fixture-read-token-000000000000' } })
    expect(note()).toBe('Guessed from the same host; the test confirms it, or fill it in')
    // Typed: that one alone is tried, and it stays the owner's.
    answering = true
    fireEvent.change(admin, { target: { value: 'https://admin.example:9443' } })
    expect(await press(3)).toMatchObject({ input: { adminUrl: 'https://admin.example:9443', adminFallbacks: [] } })
    await waitFor(() => expect(screen.getByTestId('pulsar-verdict').textContent).toContain('Can send, and read'))
    expect([admin.value, note()]).toEqual(['https://admin.example:9443', 'Filled in by you'])
    // Encrypted, and no guess answers: both were tried, the first one stays, and the note says the guessing did not find it.
    answering = false
    fireEvent.change(screen.getByTestId('broker-connection-service'), { target: { value: 'pulsar+ssl://other.example:6651' } })
    fireEvent.change(admin, { target: { value: '' } })
    expect(await press(4)).toMatchObject({ input: { adminUrl: 'https://other.example', adminFallbacks: ['https://other.example:8443'] } })
    await waitFor(() => expect(note()).toBe(NOT_FOUND))
    expect(admin.value).toBe('https://other.example')
    resetSitesForTests()
  })

  it('a refused gate stops the drive and says why; not bound is a choice that binds nothing', async () => {
    withSites([])
    const stored: unknown[] = []
    stand('broker_upsert_connection', (args) => { const row = { ...TLS, ...(args.draft as object) }; stored.push(row); return row })
    stand('broker_list_connections', () => [ROW, ...stored])
    const expired = jwt({ sub: 'fixture-app', exp: Math.round(Date.now() / 1000) - 2 * 86400 })
    stand('broker_check_draft', () => ({ ...PASSED, outcome: 'expired', tenants: [], adminAnswered: false, stages: [PASSED.stages[0], PASSED.stages[1], { key: 'login', state: 'bad', code: 'expired' }] }))
    render(<BrokerPages path={['connections', 'new']} />)
    await screen.findByTestId('pulsar-paste')
    fireEvent.change(screen.getByTestId('broker-connection-service'), { target: { value: 'pulsar+ssl://broker.example:6651' } })
    fireEvent.change(screen.getByTestId('broker-connection-token'), { target: { value: `${expired}\n` } })
    expect(screen.getByTestId('pulsar-token-facts').textContent).toBe('Identity fixture-appToken expired 2 days ago')
    fireEvent.click(screen.getByTestId('pulsar-test'))
    await waitFor(() => expect(screen.getByTestId('pulsar-verdict').textContent).toContain('The token has expired'))
    expect(['host', 'tls', 'login', 'tenants', 'access'].map((gate) => screen.getByTestId(`pulsar-gate-${gate}`).dataset.state)).toEqual(['ok', 'ok', 'bad', '', ''])
    expect(screen.getByTestId('pulsar-fix').textContent).toBe('What to doPaste a new token; nothing else needs to change.')
    expect(screen.getByTestId('pulsar-test').textContent).toBe('Test again')
    // Typing again forgets the answer.
    fireEvent.change(screen.getByTestId('broker-connection-name'), { target: { value: 'Secure' } })
    expect(screen.getByTestId('pulsar-verdict').textContent).toContain('The token has expired')
    fireEvent.change(screen.getByTestId('broker-connection-read-token'), { target: { value: 'fixture-read-token-000000000000' } })
    expect(screen.queryByTestId('pulsar-fix')).toBeNull()
    expect(screen.getByTestId('pulsar-bind-note').textContent).toBe('No site yet: add one in Settings › Sites, or pick “Not bound”.')
    fireEvent.click(screen.getByTestId('pulsar-site-none'))
    fireEvent.click(screen.getByTestId('broker-add-save'))
    await waitFor(() => expect(called('broker_upsert_connection')).toHaveLength(1))
    expect(called('broker_upsert_connection')[0]).toMatchObject({ secret: 'fixture-read-token-000000000000', produceSecret: expired, draft: { name: 'Secure' } })
    expect(called('sites_pulsar_bind')).toEqual([])
    resetSitesForTests()
  })

  it('looks for a Pulsar on this computer only when asked, and says where it looked when none answers', async () => {
    withSites([])
    let local: unknown = { serviceUrl: null, adminUrl: null, brokerVersion: null, tried: ['127.0.0.1:6650', '127.0.0.1:8080'] }
    stand('broker_find_local', () => local)
    render(<BrokerPages path={['connections', 'new']} />)
    await screen.findByTestId('pulsar-paste')
    expect(called('broker_find_local')).toEqual([])
    fireEvent.click(screen.getByTestId('pulsar-find-local'))
    // Said under the button that asked.
    await waitFor(() => expect(screen.getByTestId('pulsar-local-heard').textContent).toBe('Nothing answered on 127.0.0.1:6650, 127.0.0.1:8080: Pulsar is probably not running here.Start it and press again, or paste its address.'))
    expect(screen.getByTestId('pulsar-find-local').compareDocumentPosition(screen.getByTestId('pulsar-local-heard')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect((screen.getByTestId('broker-connection-service') as HTMLInputElement).value).toBe('')
    local = { serviceUrl: 'pulsar://127.0.0.1:6650', adminUrl: 'http://127.0.0.1:8080', brokerVersion: '4.2.4', tried: ['127.0.0.1:6650', '127.0.0.1:8080'] }
    fireEvent.click(screen.getByTestId('pulsar-find-local'))
    await waitFor(() => expect(screen.getByTestId('pulsar-local-heard').textContent).toBe('Found on this computer: 6650 and 8080 both answered.'))
    expect((screen.getByTestId('broker-connection-service') as HTMLInputElement).value).toBe('pulsar://127.0.0.1:6650')
    expect((screen.getByTestId('broker-connection-admin') as HTMLInputElement).value).toBe('http://127.0.0.1:8080')
    expect(screen.getByTestId('pulsar-admin-note').textContent).toBe('Found on this computer')
    expect(screen.getByTestId('pulsar-token-facts').textContent).toBe('Empty: connects as a Pulsar that needs no token')
    expect(called('broker_find_local')).toHaveLength(2)
    // A Pulsar that needs no token is added able to send (Rust has the last word: a read token without a send
    // token is the only read-only one), with no token and nothing for the AI to read back.
    const stored: unknown[] = []
    stand('broker_upsert_connection', (args) => { const row = { ...ROW, ...(args.draft as object) }; stored.push(row); return row })
    stand('broker_list_connections', () => [ROW, ...stored])
    fireEvent.click(screen.getByTestId('pulsar-site-none'))
    fireEvent.click(screen.getByTestId('broker-add-save'))
    await waitFor(() => expect(called('broker_upsert_connection')).toHaveLength(1))
    expect(called('broker_upsert_connection')[0]).toMatchObject({
      secret: null, produceSecret: null,
      draft: { name: '127.0.0.1', brokerUrl: 'pulsar://127.0.0.1:6650', adminUrl: 'http://127.0.0.1:8080', authType: 'none', readOnly: false, sendAnyTopic: true },
    })
    resetSitesForTests()
  })

  it('from the press until the answer is shown, the page says it is testing', async () => {
    withSites([])
    let answer: (value: unknown) => void = () => undefined
    stand('broker_check_draft', () => new Promise((done) => { answer = done }))
    render(<BrokerPages path={['connections', 'new']} />)
    await screen.findByTestId('pulsar-paste')
    paste('pulsar+ssl://broker.example:6651')
    fireEvent.click(screen.getByTestId('pulsar-test'))
    await waitFor(() => expect(screen.getByTestId('pulsar-verdict').textContent).toBe('Testing…'))
    expect(screen.getByTestId('pulsar-test').textContent).toBe('Testing…')
    answer(PASSED)
    await waitFor(() => expect(screen.getByTestId('pulsar-verdict').textContent).toContain('Can send, and read'))
    expect(screen.getByTestId('pulsar-test').textContent).toBe('Test again')
    // The drawn stage is for the eye only: the steps carry the words.
    expect(document.querySelector('.pc-world')?.getAttribute('aria-hidden')).toBe('true')
    resetSitesForTests()
  })

  it('a single token the test shows cannot send is added read-only, as its button says; a double press adds one Pulsar', async () => {
    withSites()
    const stored: Array<{ id: string }> = []
    stand('broker_upsert_connection', (args) => { const row = { ...TLS, ...(args.draft as { id: string }) }; stored.push(row); return row })
    stand('broker_list_connections', () => [ROW, UAT, ...stored])
    let bound: () => void = () => undefined
    stand('sites_pulsar_bind', () => new Promise((done) => { bound = () => done(SITES) }))
    const token = jwt({ sub: 'fixture-audit', exp: Math.round(Date.now() / 1000) + 40 * 86400 })
    stand('broker_check_draft', () => ({ ...PASSED, outcome: 'readOnly', canSend: false, canRead: true, stages: [...PASSED.stages.slice(0, 4), { key: 'access', state: 'warn', code: 'rights' }] }))
    render(<BrokerPages path={['connections', 'new']} />)
    await screen.findByTestId('pulsar-paste')
    paste(`pulsar+ssl://broker.example:6651 ${token}`)
    expect(screen.getByTestId('broker-add-save').textContent).toBe('Add and open')
    fireEvent.click(screen.getByTestId('pulsar-test'))
    await waitFor(() => expect(screen.getByTestId('pulsar-verdict').textContent).toContain('Can read, not send'))
    expect(screen.getByTestId('pulsar-steps').textContent).toContain('Permissions: can read, cannot send')
    expect(screen.getByTestId('broker-add-save').textContent).toBe('Add and open (read only)')
    fireEvent.click(screen.getByTestId('pulsar-site-CP'))
    fireEvent.click(screen.getByTestId('pulsar-env-QAT'))
    fireEvent.click(screen.getByTestId('broker-add-save'))
    await waitFor(() => expect(called('sites_pulsar_bind')).toHaveLength(1))
    // The place is still being bound: a second press adds nothing.
    expect((screen.getByTestId('broker-add-save') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId('broker-add-save'))
    bound()
    await waitFor(() => expect(window.location.hash).toBe(`#broker/topics/${stored[0]!.id}`))
    expect(called('broker_upsert_connection')).toHaveLength(1)
    // Kept as the read token only: no send token, so Rust stores it read-only, as the button said.
    expect(called('broker_upsert_connection')[0]).toMatchObject({ secret: token, produceSecret: null, draft: { authType: 'jwt', readOnly: true, sendAnyTopic: true } })
    resetSitesForTests()
  })

  it('the read token\'s section stays open while it is emptied, an emptied admin address goes back to the guess, and a second token is reported', async () => {
    withSites([])
    render(<BrokerPages path={['connections', 'new']} />)
    await screen.findByTestId('pulsar-paste')
    paste('pulsar+ssl://broker.example:6651')
    const admin = screen.getByTestId('broker-connection-admin') as HTMLTextAreaElement
    fireEvent.change(admin, { target: { value: 'https://admin.example:9443' } })
    expect(screen.getByTestId('pulsar-admin-note').textContent).toBe('Filled in by you')
    // Typed with its API path: the field says what is wrong, and the stage does not invite a test the button refuses.
    fireEvent.change(admin, { target: { value: 'http://127.0.0.1:8080/admin/v2' } })
    expect(screen.getByTestId('pulsar-admin-note').textContent).toBe('Only the host and port: Penguin adds paths such as /admin/v2 itself')
    expect(screen.getByTestId('pulsar-verdict').textContent).toBe('The admin address cannot be used yet: fix it as the note under it says, then test.')
    expect((screen.getByTestId('pulsar-test') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('pulsar-missing').textContent).toBe('The admin address is not right yet')
    fireEvent.change(admin, { target: { value: '' } })
    expect(admin.value).toBe('https://broker.example')
    expect(screen.getByTestId('pulsar-admin-note').textContent).toBe('Guessed from the same host; the test confirms it, or tries port 8443 when it does not answer; if neither is right, fill it in')
    const read = screen.getByTestId('broker-connection-read-token') as HTMLTextAreaElement
    const section = read.closest('details')!
    fireEvent.change(read, { target: { value: 'fixture-read-token-000000000000' } })
    expect(section.open).toBe(true)
    read.focus()
    fireEvent.change(read, { target: { value: '' } })
    expect(section.open).toBe(true)
    expect(document.activeElement).toBe(read)
    // A paste elsewhere neither closes it nor replaces the slot it is in; of two tokens the first is taken, and the other is said.
    const [first, second] = [jwt({ sub: 'fixture-one' }), jwt({ sub: 'fixture-two' })]
    paste(`${first}\n${second}`)
    expect(section.open).toBe(true)
    expect(screen.getByTestId('broker-connection-read-token')).toBe(read)
    expect((screen.getByTestId('broker-connection-token') as HTMLTextAreaElement).value).toBe(first)
    expect(screen.getByTestId('pulsar-heard').textContent).toBe('Recognised: Token1 more of the same kind not used: one of each is taken')
    resetSitesForTests()
  })

  it('a read token alone whose reading cannot be shown passes as read-only, never as short of permission', async () => {
    withSites([])
    const read = jwt({ sub: 'fixture-reader' })
    // The usual app token on a Pulsar with permission checks: the tenant list needs admin rights, so no grant is readable.
    stand('broker_check_draft', () => ({
      ...PASSED, outcome: 'readOnlyUnverified', canSend: false, canRead: null, tenants: [],
      stages: [...PASSED.stages.slice(0, 3), { key: 'tenants', state: 'warn', code: 'notAllowed' }, { key: 'access', state: 'warn', code: 'noSendToken' }],
    }))
    render(<BrokerPages path={['connections', 'new']} />)
    await screen.findByTestId('pulsar-paste')
    paste(`pulsar+ssl://broker.example:6651\nread: ${read}`)
    expect((screen.getByTestId('broker-connection-read-token') as HTMLTextAreaElement).value).toBe(read)
    fireEvent.click(screen.getByTestId('pulsar-test'))
    await waitFor(() => expect(screen.getByTestId('pulsar-verdict').textContent).toBe('Connected, read-onlyReading is not verified: the first read will tell'))
    expect(screen.getByTestId('pulsar-gate-access').dataset.state).toBe('warn')
    expect(screen.getByTestId('pulsar-steps').textContent).toContain('Only a reading token: reading not verified, cannot send')
    // Through, so adding is the next step; read-only, as the button says.
    expect(screen.getByTestId('broker-add-save').className).toContain('pri')
    expect(screen.getByTestId('broker-add-save').textContent).toBe('Add and open (read only)')
    resetSitesForTests()
  })

  it('before a test, a box says what each gate will check, from what is typed now, and keeps up as it changes', async () => {
    withSites([])
    let answer: (value: unknown) => void = () => undefined
    stand('broker_check_draft', () => new Promise((done) => { answer = done }))
    render(<BrokerPages path={['connections', 'new']} />)
    await screen.findByTestId('pulsar-paste')
    const box = (): HTMLElement => screen.getByTestId('pulsar-plan')
    // One line per gate: its name, then what it will look at (a host may break after its dots only).
    const lines = (): string[] => within(box()).getAllByRole('listitem').map((line) => line.textContent!.replace(/​/g, ''))
    // Nothing typed, half typed or whole: the same box, never shown or hidden by what is typed. (Driven by the address,
    // it came and went while one was typed, and moved the form under it in a narrow window: review, 2026-11-28.)
    const first = box()
    const seen = [first.className]
    for (const typed of ['pulsar+ssl://broker.example', 'pulsar+ssl://broker.example:', 'pulsar+ssl://broker.example:6651']) {
      fireEvent.change(screen.getByTestId('broker-connection-service'), { target: { value: typed } })
      expect(box()).toBe(first)
      seen.push(box().className)
    }
    expect(seen).toEqual(['pc-panel pc-plan', 'pc-panel pc-plan', 'pc-panel pc-plan', 'pc-panel pc-plan'])
    expect(within(box()).getByRole('heading').textContent).toBe('This test checks')
    expect(lines()).toEqual(['Hostbroker.example:6651', 'TLSEncrypted', 'LoginNo token', 'Accesshttps://broker.example', 'Send & readFrom its permissions; nothing is really sent'])
    // In the clear, with a token and an admin address of the owner's own: every line follows what is typed.
    fireEvent.change(screen.getByTestId('broker-connection-service'), { target: { value: 'pulsar://other.example:6650' } })
    paste(jwt({ sub: 'fixture-app' }))
    fireEvent.change(screen.getByTestId('broker-connection-admin'), { target: { value: 'http://admin.example:8080' } })
    expect(lines()).toEqual(['Hostother.example:6650', 'TLSNot encrypted: skipped', 'LoginIdentity fixture-app', 'Accesshttp://admin.example:8080', 'Send & readFrom its permissions; nothing is really sent'])
    // There while the test runs, gone once the answer is shown, and back, current, as soon as anything changes.
    fireEvent.click(screen.getByTestId('pulsar-test'))
    await waitFor(() => expect(screen.getByTestId('pulsar-verdict').textContent).toBe('Testing…'))
    expect(lines()[0]).toBe('Hostother.example:6650')
    answer(PASSED)
    await waitFor(() => expect(screen.getByTestId('pulsar-verdict').textContent).toContain('Can send, and read'))
    expect(screen.queryByTestId('pulsar-plan')).toBeNull()
    fireEvent.change(screen.getByTestId('broker-connection-service'), { target: { value: 'pulsar+ssl://broker.example:6651' } })
    expect(lines().slice(0, 2)).toEqual(['Hostbroker.example:6651', 'TLSEncrypted'])
    resetSitesForTests()
  })

  it('an IPv6 address is named in brackets before a test and after one, so its colons never read as the port\'s', async () => {
    withSites([])
    // As Rust answers: the bare address as the host, gate 1's host:port in brackets.
    stand('broker_check_draft', () => ({ ...PASSED, outcome: 'unreachable', host: '::1', port: 6651, tenants: [], adminAnswered: false, stages: [{ key: 'host', state: 'bad', code: 'refused', detail: '[::1]:6651' }] }))
    render(<BrokerPages path={['connections', 'new']} />)
    await screen.findByTestId('pulsar-paste')
    paste('pulsar+ssl://[::1]:6651')
    expect(within(screen.getByTestId('pulsar-plan')).getAllByRole('listitem')[0]!.textContent).toBe('Host[::1]:6651')
    fireEvent.click(screen.getByTestId('pulsar-test'))
    await waitFor(() => expect(screen.getByTestId('pulsar-steps').textContent).toContain('[::1]:6651 refused: nothing is listening there'), { timeout: 3000 })
    resetSitesForTests()
  })

  it('after a test that cannot verify sending or reading, a box says it can be added anyway, and why; never after a pass or a shut gate', async () => {
    withSites([])
    // The usual app token on a Pulsar with permission checks: in and logged in, but its rights cannot be read.
    const UNVERIFIED = {
      ...PASSED, outcome: 'unverified', canSend: null, canRead: null, tenants: [],
      stages: [...PASSED.stages.slice(0, 3), { key: 'tenants', state: 'warn', code: 'notAllowed' }, { key: 'access', state: 'warn', code: 'rights' }],
    }
    let answer: unknown = UNVERIFIED
    stand('broker_check_draft', () => answer)
    render(<BrokerPages path={['connections', 'new']} />)
    await screen.findByTestId('pulsar-paste')
    paste(`pulsar+ssl://broker.example:6651\n${jwt({ sub: 'fixture-app' })}`)
    const press = async (verdict: string): Promise<void> => {
      await waitFor(() => expect((screen.getByTestId('pulsar-test') as HTMLButtonElement).disabled).toBe(false))
      fireEvent.click(screen.getByTestId('pulsar-test'))
      await waitFor(() => expect(screen.getByTestId('pulsar-verdict').textContent).toContain(verdict))
    }
    await press('ConnectedSending and reading cannot be verified: the first use will tell')
    expect(['host', 'tls', 'login', 'tenants', 'access'].map((gate) => screen.getByTestId(`pulsar-gate-${gate}`).dataset.state)).toEqual(['ok', 'ok', 'ok', 'warn', 'warn'])
    expect(screen.getByTestId('pulsar-fix').textContent).toBe('You can add it anywayPenguin never sends a message just to test. If something is refused later, ask for that token\'s permission.')
    // Beside the headline on a wide window (no tenants are listed there), after the steps on a narrow one.
    expect(screen.getByTestId('pulsar-fix').className).toBe('pc-fix ro side')
    expect(screen.getByTestId('pulsar-steps').compareDocumentPosition(screen.getByTestId('pulsar-fix')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByTestId('pulsar-plan')).toBeNull()
    // Adding is the next step, as it is.
    expect(screen.getByTestId('broker-add-save').className).toContain('pri')
    expect(screen.getByTestId('broker-add-save').textContent).toBe('Add and open')
    // A pass needs no such word; a gate that shuts says what to do instead.
    answer = PASSED
    await press('Can send, and read')
    expect(screen.queryByTestId('pulsar-fix')).toBeNull()
    answer = { ...PASSED, outcome: 'expired', tenants: [], adminAnswered: false, stages: [...PASSED.stages.slice(0, 2), { key: 'login', state: 'bad', code: 'expired' }] }
    await press('The token has expired')
    expect(screen.getByTestId('pulsar-fix').textContent).toBe('What to doPaste a new token; nothing else needs to change.')
    resetSitesForTests()
  })
})

describe('a Pulsar\'s settings', () => {
  it('shows what is stored in full (name, addresses, place, both tokens) and nothing as dots', async () => {
    withSites([{ key: 'CP', environments: [place('UAT', ['c1'])] }])
    extras = [{ ...EXTRAS, readTokenVersion: 2, maskRules: [{ exact: 'password' }] }]
    stand('broker_connection_token_value', (args) => (args.purpose === 'read' ? 'eyJ.read-token.value' : null))
    render(<BrokerPages path={['pulsar', 'c1', 'settings']} />)
    expect((await screen.findByTestId('broker-connection-title')).textContent).toBe('QAT')
    expect(screen.getByTestId('broker-connection-shown-service').textContent).toContain('pulsar://localhost:6650')
    expect(screen.getByTestId('broker-connection-shown-admin').textContent).toContain('http://localhost:8080')
    await waitFor(() => expect(screen.getByTestId('broker-connection-shown-place').textContent).toContain('CP / UAT'))
    const read = screen.getByTestId('broker-token-read-value')
    await waitFor(() => expect(read.textContent).toContain('eyJ.read-token.value'))
    expect(read.textContent).toContain('Version 2')
    // A token never set is not asked for, and says so.
    expect(screen.getByTestId('broker-token-send-value').textContent).toContain('Not set')
    expect(called('broker_connection_token_value')).toEqual([{ connectionId: 'c1', purpose: 'read' }])
    expect(document.querySelector('input[type="password"]')).toBeNull()
    expect(screen.getByTestId('broker-connection-form').textContent).not.toMatch(/LOCAL|[Ww]rite-only|never shown|encrypted and/)
    expect(screen.getAllByTestId('broker-mask').map((chip) => chip.textContent)).toEqual(['Exactpassword'])
    resetSitesForTests()
  })

  it('a token is replaced in place: the form opens on the stored one and saves what was typed', async () => {
    stand('broker_list_connections', () => [{ ...TLS, authType: 'jwt', secretHandleId: 'h' }, UAT])
    extras = [{ ...EXTRAS, readTokenVersion: 1 }]
    stand('broker_connection_token_value', () => 'old-token')
    stand('broker_set_connection_token', () => ({ ...EXTRAS, readTokenVersion: 2 }))
    render(<BrokerPages path={['pulsar', 'c1', 'settings']} />)
    const row = within(await screen.findByTestId('broker-token-read'))
    await waitFor(() => expect(screen.getByTestId('broker-token-read-value').textContent).toContain('old-token'))
    fireEvent.click(row.getByRole('button', { name: 'Replace' }))
    const box = row.getByRole('textbox', { name: 'New value of Read token' }) as HTMLTextAreaElement
    expect([box.value, box.placeholder]).toEqual(['old-token', ''])
    // Unchanged, there is nothing to save.
    expect((row.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(box, { target: { value: ' new-token\n' } })
    fireEvent.click(row.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(called('broker_set_connection_token')).toEqual([{ connectionId: 'c1', purpose: 'read', value: 'new-token' }]))
    await waitFor(() => expect(row.queryByRole('textbox')).toBeNull())
  })

  it('a token is refused for an address that is not encrypted, in words, and nothing is stored', async () => {
    render(<BrokerPages path={['pulsar', 'c1', 'settings']} />)
    const row = within(await screen.findByTestId('broker-token-send'))
    // Set stays disabled until the row has read what is stored: under load that comes a moment after the row.
    await waitFor(() => expect((row.getByRole('button', { name: 'Set' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(row.getByRole('button', { name: 'Set' }))
    fireEvent.change(row.getByRole('textbox'), { target: { value: 'a-token' } })
    fireEvent.click(row.getByRole('button', { name: 'Save' }))
    expect(await row.findByText('A token goes only over TLS: the address must start with pulsar+ssl://.')).toBeTruthy()
    expect(called('broker_set_connection_token')).toEqual([])
  })

  it('the connection is changed in a form that opens in place, and its place is bound from the same form', async () => {
    withSites()
    stand('broker_upsert_connection', (args) => ({ ...ROW, ...(args.draft as object) }))
    stand('sites_pulsar_bind', () => SITES)
    render(<BrokerPages path={['pulsar', 'c1', 'settings']} />)
    fireEvent.click(await screen.findByTestId('broker-connection-edit'))
    const name = screen.getByTestId('broker-connection-name') as HTMLInputElement
    expect(name.value).toBe('QAT')
    fireEvent.change(name, { target: { value: 'Orders' } })
    await choosePlace('broker-connection-place', 'CP', 'QAT')
    fireEvent.click(screen.getByTestId('broker-connection-save'))
    await waitFor(() => expect(called('broker_upsert_connection')).toHaveLength(1))
    // The row keeps the kind it is stored with: the form never asks for one.
    expect(called('broker_upsert_connection')[0]!.draft).toMatchObject({ name: 'Orders', environmentKind: 'qat', brokerUrl: 'pulsar://localhost:6650' })
    await waitFor(() => expect(called('sites_pulsar_bind')).toEqual([{ connectionId: 'c1', site: 'CP', env: 'QAT' }]))
    await waitFor(() => expect(screen.queryByTestId('broker-connection-edit-form')).toBeNull())
    resetSitesForTests()
  })

  it('Test asks the Pulsar because a person pressed it, and says what it answered', async () => {
    stand('broker_test_connection', () => ({ ...ENVELOPE, error: { code: 'SOURCE_UNAVAILABLE', message: 'connection refused', retryable: true } }))
    render(<BrokerPages path={['pulsar', 'c1', 'settings']} />)
    // Opening the page asks no broker.
    await screen.findByTestId('broker-connection-test')
    expect(called('broker_test_connection')).toEqual([])
    fireEvent.click(screen.getByTestId('broker-connection-test'))
    expect((await screen.findByTestId('broker-connection-test-error')).textContent).toBe('The broker could not be reached.')
    expect(called('broker_test_connection')).toEqual([{ connectionId: 'c1' }])
  })

  it('stops sending, and takes a masking rule or gives one up, each at once', async () => {
    extras = [{ ...EXTRAS, maskRules: [{ exact: 'password' }] }]
    stand('broker_stop_connection', () => ({ ...EXTRAS, stoppedAt: 5 }))
    stand('broker_set_connection_masks', () => EXTRAS)
    render(<BrokerPages path={['pulsar', 'c1', 'settings']} />)
    expect((await screen.findByTestId('broker-connection-sending')).textContent).toBe('Sending is on')
    fireEvent.click(within(screen.getByTestId('broker-connection-controls')).getByRole('button', { name: 'Stop sending' }))
    await waitFor(() => expect(called('broker_stop_connection')).toEqual([{ connectionId: 'c1' }]))
    const key = screen.getByTestId('broker-mask-key') as HTMLInputElement
    expect(key.placeholder).toBe('')
    fireEvent.change(key, { target: { value: ' ssn ' } })
    fireEvent.click(screen.getByTestId('broker-mask-add'))
    await waitFor(() => expect(called('broker_set_connection_masks')).toEqual([{ connectionId: 'c1', rules: [{ exact: 'password' }, { contains: 'ssn' }] }]))
    fireEvent.click(screen.getByRole('button', { name: 'Remove rule 1' }))
    await waitFor(() => expect(called('broker_set_connection_masks').at(-1)).toEqual({ connectionId: 'c1', rules: [] }))
  })

  it('an archived Pulsar can be read in full, and nothing on it can be changed', async () => {
    extras = [{ ...EXTRAS, archivedAt: 9, readTokenVersion: 1, maskRules: [{ contains: 'ssn' }] }]
    stand('broker_connection_token_value', () => 'kept-token')
    render(<BrokerPages path={['pulsar', 'c1', 'settings']} />)
    expect((await screen.findByTestId('broker-connection-archived')).textContent).toBe('This connection is archived and read-only.')
    expect(screen.getByTestId('broker-connection-state').textContent).toBe('Archived')
    await waitFor(() => expect(screen.getByTestId('broker-token-read-value').textContent).toContain('kept-token'))
    for (const name of ['Stop sending', 'Archive', 'Edit', 'Test connection', 'Replace', 'Set', 'Add rule', 'Remove rule 1', 'Open']) expect(screen.queryByRole('button', { name })).toBeNull()
    expect(screen.queryByTestId('broker-connection-open')).toBeNull()
    expect(screen.queryByTestId('broker-mask-key')).toBeNull()
  })
})

describe('inside a Pulsar', () => {
  it('lists its own namespace by name on entry, and reads nothing else until a person asks: no state, no message', async () => {
    stand('broker_list_topic_names', () => ok([{ fullName: ORDERS, shortName: 'orders', persistent: true, partitioned: false }]))
    render(<BrokerPages path={['topics', 'c1']} />)
    expect(await screen.findByTestId('broker-pulsar-name')).toBeTruthy()
    // The connection's namespace (public/default), names only: a non-loading list.
    expect(await screen.findByRole('button', { name: 'orders' })).toBeTruthy()
    // The namespace box stays for what the person types.
    expect((screen.getByTestId('broker-namespace-box') as HTMLInputElement).value).toBe('')
    expect(called('broker_list_topic_names')).toEqual([{ connectionId: 'c1', tenant: 'public', namespace: 'default', includeNonPersistent: true }])
    // The sends ledger is Penguin's own records, read on every page; it reads no topic.
    const asked = ipc.calls.map(([command]) => command).filter((command) => command.startsWith('broker_') && command !== 'broker_list_sends')
    expect(asked.every((command) => ['broker_list_connections', 'broker_list_connection_extras', 'broker_list_topic_names'].includes(command))).toBe(true)
    expect(called('broker_list_sends')).toEqual(LEDGER_READS)
  })

  it('the strip names where Settings binds the Pulsar, and no placeholder site when it is bound nowhere', async () => {
    stand('broker_list_topic_names', () => ok([]))
    resetSitesForTests()
    stand('sites_list', () => [{ key: 'CP', environments: [{ env: 'UAT', vaultUrl: null, argoUrl: null, pulsars: ['c1'], vaultStatus: null, argoStatus: null }] }])
    const bound = render(<BrokerPages path={['topics', 'c1']} />)
    // The owner's own site and environment, and no kind of Penguin's beside it.
    await waitFor(() => expect(screen.getByTestId('broker-pulsar-where').textContent).toBe('CP / UAT'))
    bound.unmount()
    resetSitesForTests()
    stand('sites_list', () => [{ key: 'CP', environments: [] }])
    render(<BrokerPages path={['topics', 'c1']} />)
    await screen.findByTestId('broker-pulsar-name')
    await waitFor(() => expect(called('sites_list').length).toBeGreaterThan(1))
    expect(screen.getByTestId('broker-pulsar-where').textContent).toBe('')
    resetSitesForTests()
  })

  it('the More menu has no permissions, catalog or saved runs', async () => {
    render(<BrokerPages path={['topics', 'c1']} />)
    const more = await screen.findByTestId('broker-more')
    fireEvent.click(within(more).getByRole('button'))
    const options = (await screen.findAllByRole('option')).map((option) => option.textContent)
    expect(options).toEqual(['What was sent', 'Search messages', 'Settings'])
  })

  it('a topic\'s state opens it in this session first, then shows the broker\'s numbers', async () => {
    render(<BrokerPages path={['topic', 'c1', ORDERS, 'state']} />)
    expect(await screen.findByTestId('broker-state-panel')).toBeTruthy()
    const tiles = screen.getAllByTestId('broker-state-tile').map((tile) => tile.textContent)
    expect(tiles).toContain('In per second2.5')
    expect(tiles).toContain('Backlog22')
    // Nothing empty is kept above what was observed.
    expect(screen.getByTestId('broker-observe-body').querySelector(':scope > [aria-hidden="true"]')).toBeNull()
    expect(called('broker_open_topic')[0]).toMatchObject({ topic: 'orders', confirmed: false })
    expect(called('broker_get_topic_workspace')).toHaveLength(1)
  })

  it('the Body row holds how the message is written and what acts on it; as text the body is one named field', async () => {
    render(<BrokerPages path={['topic', 'c1', ORDERS, 'state']} />)
    const head = await screen.findByTestId('broker-body-head')
    for (const name of ['Use latest message', 'Format']) expect(within(head).getByRole('button', { name })).toBeTruthy()
    fireEvent.click(within(head).getByRole('button', { name: /^How to write the message/ }))
    fireEvent.click(await screen.findByRole('option', { name: 'Text' }))
    const body = await screen.findByRole('textbox', { name: 'Body' })
    fireEvent.change(body, { target: { value: 'plain words' } })
    expect((body as HTMLTextAreaElement).value).toBe('plain words')
    expect(within(head).queryByRole('button', { name: 'Format' })).toBeNull()
  })

  it('an idle topic asks before it is read, and is read once the person says so', async () => {
    // A topic of its own: one opened by another test stays opened in this process's session, as it would in the app.
    const IDLE = 'persistent://public/p1/idle'
    stand('broker_open_topic', (args) => ok(args.confirmed === true ? { ...OPENED, fullName: IDLE } : { ...openWire.confirmRequired, fullName: IDLE }))
    render(<BrokerPages path={['topic', 'c1', IDLE, 'state']} />)
    const confirm = await screen.findByTestId('broker-open-confirm')
    expect(called('broker_get_topic_workspace')).toEqual([])
    fireEvent.click(within(confirm).getByRole('button', { name: 'Read it' }))
    expect(await screen.findByTestId('broker-state-panel')).toBeTruthy()
    expect(called('broker_open_topic').at(-1)).toMatchObject({ confirmed: true })
  })

  it('"use the latest message" on a topic the open rule asks about offers "Read it", and reads only after it', async () => {
    const IDLE = 'persistent://public/p1/idle-latest'
    stand('broker_open_topic', (args) => ok(args.confirmed === true ? { ...OPENED, fullName: IDLE } : { ...openWire.confirmRequired, fullName: IDLE }))
    stand('broker_view_messages', () => JSON.stringify({ limited: true, notice: 'n', result: 'NOT_FOUND', entry: null, partitions: [], partitions_total: null, subscription: null, reason: null }))
    render(<BrokerPages path={['topic', 'c1', IDLE]} />)
    const composer = await screen.findByTestId('broker-composer')
    fireEvent.click(within(composer).getByTestId('broker-use-latest'))
    const confirm = await within(composer).findByTestId('broker-open-confirm')
    expect(called('broker_view_messages')).toEqual([])
    fireEvent.click(within(confirm).getByRole('button', { name: 'Read it' }))
    await waitFor(() => expect(called('broker_view_messages')).toHaveLength(1))
    expect(called('broker_open_topic').at(-1)).toMatchObject({ confirmed: true })
    await waitFor(() => expect(within(composer).queryByTestId('broker-open-confirm')).toBeNull())
  })

  it('a message is looked up by its place, and a long number in it shows as it was written', async () => {
    stand('broker_view_messages', () => JSON.stringify({
      limited: true, notice: 'n', result: 'ENTRY', partitions: [], partitions_total: null, subscription: null, reason: null,
      entry: { entry_id: '118:7', publish_time: '2026-11-01T02:26:40.000Z', producer_name: 'qat-1', properties: [], limits: [], messages: [
        { index: 0, key: 'k', properties: [], size: 27, sha256: 'a'.repeat(64), body: { kind: 'json', text: '{"id":18446744073709551615}' } },
      ] },
    }))
    render(<BrokerPages path={['topic', 'c1', ORDERS, 'messages']} />)
    fireEvent.click(await screen.findByTestId('broker-view-look'))
    expect(await screen.findByTestId('broker-message')).toBeTruthy()
    expect(screen.getByText(/18446744073709551615/)).toBeTruthy()
    const sent = JSON.parse(String(called('broker_view_messages')[0]!.bodyText))
    expect(sent.read).toEqual({ kind: 'examine', from: 'earliest', position: 1 })
  })

  it('a peek names the subscription to nobody: a missing one is said, never created', async () => {
    stand('broker_view_messages', () => JSON.stringify({
      limited: true, notice: 'n', result: 'NO_SUCH_SUBSCRIPTION', entry: null, partitions: [], partitions_total: null, subscription: 'ghost', reason: null,
    }))
    render(<BrokerPages path={['topic', 'c1', ORDERS, 'messages']} />)
    fireEvent.click(await screen.findByText('Peek'))
    const box = screen.getByLabelText(/^Subscription/)
    fireEvent.change(box, { target: { value: 'ghost' } })
    fireEvent.click(screen.getByTestId('broker-view-look'))
    expect(await screen.findByTestId('broker-view-outcome')).toBeTruthy()
    expect(screen.getByTestId('broker-view-outcome').textContent).toContain('ghost')
    expect(JSON.parse(String(called('broker_view_messages')[0]!.bodyText)).read).toEqual({ kind: 'peek', subscription: 'ghost', position: 1 })
  })

  it('pressing Send prepares under the composer\'s idempotency key and sends what was prepared, once', async () => {
    stand('broker_send_prepare', (args) => ({ ...sendWire.prepared, requestId: args.requestId }))
    stand('broker_send_execute', (args) => ({ ...sendWire.executed, requestId: (args.request as { requestId: string }).requestId }))
    render(<BrokerPages path={['topic', 'c1', ORDERS]} />)
    const send = await screen.findByTestId('broker-send-submit')
    await act(async () => { fireEvent.click(send) })
    expect(await screen.findByTestId('broker-send-result')).toBeTruthy()
    expect(screen.getByTestId('broker-send-result').textContent).toContain('Sent')
    const [prepared] = called('broker_send_prepare')
    expect(prepared!.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(prepared!.request).toMatchObject({ connectionId: 'c1', topic: { tenant: 'public', namespace: 'p1', topic: 'orders' } })
    expect(called('broker_send_execute')).toEqual([{ request: { requestId: prepared!.requestId, confirmationToken: 'one-time-token' } }])
    // A definite answer: the next message goes under a new key.
    await act(async () => { fireEvent.click(screen.getByTestId('broker-send-submit')) })
    await waitFor(() => expect(called('broker_send_prepare')).toHaveLength(2))
    expect(called('broker_send_prepare')[1]!.requestId).not.toBe(prepared!.requestId)
  })

  it('a read-only Pulsar offers no Send, in the queue view\'s composer too, and says why where the page starts, on Send itself and under the composer', async () => {
    stand('broker_list_connections', () => [{ ...ROW, readOnly: true }, UAT])
    // Made by the Broker pages to send to any of its topics: a send token is what it lacks.
    extras = [{ ...EXTRAS, sendAnyTopic: true }, extras[1]!]
    render(<BrokerPages path={['topic', 'c1', ORDERS]} />)
    const send = await screen.findByTestId('broker-send-submit')
    expect(screen.getByTestId('broker-queue')).toBeTruthy()
    expect((send as HTMLButtonElement).disabled).toBe(true)
    const why = 'QAT is read-only: here it can read, not send. To send, set a send token under More › Settings › Tokens.'
    const line = screen.getByTestId('broker-send-read-only')
    expect(line.textContent).toBe(why)
    // On Send itself: a disabled button gets no pointer in WebKit, so its wrapper carries the tip; and to a screen reader.
    expect(screen.getByTestId('broker-send-why').getAttribute('data-tip')).toBe(why)
    expect(send.getAttribute('aria-describedby')).toBe(line.id)
    // Where the page starts: the Pulsars list's own tag, which says why on hover and focus.
    const mark = screen.getByTestId('broker-read-only-mark')
    expect(mark.textContent).toContain('Read-only')
    expect(mark.getAttribute('data-tip')).toBe(why)
    // The empty tickets do not invite a send it cannot make.
    expect(within(screen.getByTestId('broker-queue')).getByText('This Pulsar cannot send from here now, so there are no tickets. Once it can, each message you send here leaves one.')).toBeTruthy()
    await act(async () => { fireEvent.click(send) })
    expect(called('broker_send_prepare')).toEqual([])
  })

  it('a Pulsar read-only by its own setting is not told that a send token would let it send: none would', async () => {
    stand('broker_list_connections', () => [{ ...ROW, readOnly: true }, UAT])
    render(<BrokerPages path={['topic', 'c1', ORDERS]} />)
    expect((await screen.findByTestId('broker-send-read-only')).textContent).toBe('QAT is read-only: here it can read, not send.')
  })

  it('back from More, the Pulsar is read again: a send token set there lets Send go at once', async () => {
    let readOnly = true
    stand('broker_list_connections', () => [{ ...ROW, readOnly }, UAT])
    extras = [{ ...EXTRAS, sendAnyTopic: true }, extras[1]!]
    const { rerender } = render(<BrokerPages path={['topic', 'c1', ORDERS]} />)
    expect(((await screen.findByTestId('broker-send-submit')) as HTMLButtonElement).disabled).toBe(true)
    // More › Settings › Tokens: a send token is set, and Rust makes the row writable.
    rerender(<BrokerPages path={['pulsar', 'c1', 'settings']} />)
    readOnly = false
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    rerender(<BrokerPages path={['topic', 'c1', ORDERS]} />)
    await waitFor(() => expect((screen.getByTestId('broker-send-submit') as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByTestId('broker-send-read-only')).toBeNull()
    expect(screen.queryByTestId('broker-read-only-mark')).toBeNull()
  })

  it('an UNKNOWN keeps its key: pressing again asks Rust under it, and Rust never sends it again', async () => {
    stand('broker_send_prepare', (args) => ({ ...sendWire.prepared, requestId: args.requestId }))
    stand('broker_send_execute', (args) => ({ ...sendWire.unknown, requestId: (args.request as { requestId: string }).requestId }))
    render(<BrokerPages path={['topic', 'c1', ORDERS]} />)
    const send = await screen.findByTestId('broker-send-submit')
    await act(async () => { fireEvent.click(send) })
    expect(await screen.findByTestId('broker-unknown')).toBeTruthy()
    stand('broker_send_prepare', (args) => ({ ...sendWire.refused, requestId: args.requestId, error: { code: 'OUTCOME_UNKNOWN', message: 'x', retryable: false, mayHavePublished: true } }))
    await act(async () => { fireEvent.click(screen.getByTestId('broker-send-submit')) })
    await waitFor(() => expect(called('broker_send_prepare')).toHaveLength(2))
    const [first, second] = called('broker_send_prepare')
    expect(second!.requestId).toBe(first!.requestId)
    expect(called('broker_send_execute')).toHaveLength(1)
    expect(await screen.findByText(/may already have been sent, and a person decides/)).toBeTruthy()
    // The queue view's tickets: the first press is not sure; the second sent nothing and leaves no ticket "sending".
    expect(screen.getAllByTestId('broker-queue-ticket').map((one) => one.getAttribute('data-phase'))).toEqual(['unsure'])
  })

  it('on the queue view, a send to another topic typed in the box is named as sent elsewhere, and is no ticket of the topic shown', async () => {
    stand('broker_send_prepare', (args) => ({ ...sendWire.prepared, requestId: args.requestId }))
    stand('broker_send_execute', (args) => ({ ...sendWire.executed, requestId: (args.request as { requestId: string }).requestId }))
    render(<BrokerPages path={['topic', 'c1', ORDERS]} />)
    const REFUNDS = 'persistent://public/p1/refunds'
    fireEvent.change(await screen.findByTestId('broker-topic-box'), { target: { value: REFUNDS } })
    await act(async () => { fireEvent.click(await screen.findByTestId('broker-send-submit')) })
    const queue = screen.getByTestId('broker-queue')
    expect((await within(queue).findByTestId('broker-send-elsewhere')).textContent).toContain(REFUNDS)
    expect(within(queue).queryByTestId('broker-queue-ticket')).toBeNull()
  })

  it('a press under a key whose send is unknown or still going is never "refused before anything went out": it answers on that send\'s row', async () => {
    stand('broker_send_prepare', (args) => ({ ...sendWire.prepared, requestId: args.requestId }))
    // The first press's answer is lost: no answer the page can use.
    stand('broker_send_execute', () => { throw new Error('connection reset') })
    render(<BrokerPages path={['topic', 'c1', ORDERS]} />)
    const send = await screen.findByTestId('broker-send-submit')
    await act(async () => { fireEvent.click(send) })
    expect(await screen.findByText('The page did not get an answer it can use.')).toBeTruthy()
    const key = String(called('broker_send_prepare')[0]!.requestId)
    const refusing = (code: string) => (args: Record<string, unknown>) =>
      ({ ...sendWire.refused, requestId: args.requestId, error: { code, message: 'x', retryable: false, mayHavePublished: code === 'OUTCOME_UNKNOWN' } })
    // Rust recorded it as unknown: a person decides, on its row.
    stand('broker_send_prepare', refusing('OUTCOME_UNKNOWN'))
    await act(async () => { fireEvent.click(screen.getByTestId('broker-send-submit')) })
    expect(await screen.findByTestId('broker-unknown')).toBeTruthy()
    const result = screen.getByTestId('broker-send-result')
    expect(result.textContent).not.toContain('The send was refused before anything went out.')
    expect(within(result).getByText('Unknown')).toBeTruthy()
    expect(result.textContent).not.toContain('Refused')
    expect(within(result).getByRole('link', { name: 'See it in what was sent' }).getAttribute('href')).toBe(`#broker/sends/${key}`)
    expect(called('broker_send_prepare').map((args) => args.requestId)).toEqual([key, key])
  })

  it('a press while the key\'s send is still going says so, on its row, and not that nothing went out', async () => {
    stand('broker_send_prepare', (args) => ({ ...sendWire.refused, requestId: args.requestId, error: { code: 'ALREADY_SENDING', message: 'x', retryable: false, mayHavePublished: false } }))
    render(<BrokerPages path={['topic', 'c1', ORDERS]} />)
    const send = await screen.findByTestId('broker-send-submit')
    await act(async () => { fireEvent.click(send) })
    const result = await screen.findByTestId('broker-send-result')
    expect(result.textContent).toContain('The earlier press of this message has no result yet; this one sent nothing.')
    expect(result.textContent).not.toContain('The send was refused before anything went out.')
    // Its own outcome in the status and the flight words, never "Refused".
    expect(within(result).getByText('Earlier press, no result yet')).toBeTruthy()
    expect(result.textContent).not.toContain('Refused')
    expect(screen.getByTestId('broker-flight-words').textContent)
      .toBe('The earlier press has no result yet; this one sent nothing. See how it ends in the send history.')
    const key = String(called('broker_send_prepare')[0]!.requestId)
    expect(within(result).getByRole('link', { name: 'See it in what was sent' }).getAttribute('href')).toBe(`#broker/sends/${key}`)
    expect(called('broker_send_execute')).toEqual([])
  })

  /** Rust's warnings refusal of the owner's press (send_prepare_checked), beside its blocked one in the wire fixture. */
  const WARNED = {
    ...sendWire.blocked,
    error: { ...sendWire.blocked.error, code: 'SEND_CHECK_WARNINGS', message: 'Not sent yet: 3 warnings to look at first (see check).' },
    check: {
      warnings: [
        ...sendWire.blocked.check.warnings,
        { rule: 'placeholder.todo', at: { in: 'key' }, found: 'TODO' },
        { rule: 'property.traceparent', at: { in: 'property', name: 'traceparent' }, found: '00-ab' },
      ],
      notes: ['noContract'],
      ackDigest: 'warnings-digest',
    },
  }

  it.each([
    ['blocked', sendWire.blocked, 'I know — send it as it is', ['/id', 'the whole value is an unfilled placeholder', '/at', 'looks like an angle-bracket placeholder']],
    ['warnings', WARNED, 'Send anyway', [
      '/at', 'looks like an angle-bracket placeholder', 'message key', 'is TODO / TBD / FIXME', 'property traceparent', 'is not a W3C traceparent',
    ]],
  ] as const)('the go-on press resends the same request and key with the digest (%s)', async (_kind, refusal, button, listed) => {
    stand('broker_send_prepare', (args) => ({ ...(args.ownerAck === undefined ? refusal : sendWire.prepared), requestId: args.requestId }))
    stand('broker_send_execute', (args) => ({ ...sendWire.executed, requestId: (args.request as { requestId: string }).requestId }))
    render(<BrokerPages path={['topic', 'c1', ORDERS]} />)
    const send = await screen.findByTestId('broker-send-submit')
    await act(async () => { fireEvent.click(send) })
    // Nothing left: where each finding is, by which rule and what was written; the owner alone may go on.
    const findings = await screen.findByTestId('broker-violations')
    for (const words of listed) expect(findings.textContent).toContain(words)
    // What was written is shown (a masked value never is: Rust leaves it out of the finding).
    expect(findings.textContent).toContain('<HH:mm>')
    expect(screen.getByTestId('broker-send-result').textContent).toContain('Only you can send it as it is. Penguin sends it unchanged.')
    expect(called('broker_send_execute')).toEqual([])
    const goOn = screen.getByTestId('broker-send-check-go-on')
    expect(goOn.textContent).toBe(button)
    await act(async () => { fireEvent.click(goOn) })
    await waitFor(() => expect(called('broker_send_execute')).toHaveLength(1))
    const [first, again] = called('broker_send_prepare')
    expect(again).toEqual({ requestId: first!.requestId, request: first!.request, ownerAck: refusal.check.ackDigest })
    expect(first!.ownerAck).toBeUndefined()
    expect(called('broker_send_execute')).toEqual([{ request: { requestId: first!.requestId, confirmationToken: 'one-time-token' } }])
    await waitFor(() => expect(screen.getByTestId('broker-send-result').textContent).toContain('Sent'))
  })

  it('the go-on past the check is off once the message on screen is no longer the refused one', async () => {
    stand('broker_send_prepare', (args) => ({ ...sendWire.blocked, requestId: args.requestId }))
    render(<BrokerPages path={['topic', 'c1', ORDERS]} />)
    const editor = EditorView.findFromDOM((await screen.findByRole('textbox', { name: 'Body' })).closest<HTMLElement>('.cm-editor')!)!
    const write = (text: string): void => act(() => { editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: text } }) })
    write('{"id":"<新 UUID>"}')
    await act(async () => { fireEvent.click(await screen.findByTestId('broker-send-submit')) })
    expect(await screen.findByTestId('broker-send-check-go-on')).not.toBeDisabled()
    // The owner fixes /id in the editor: the go-on would still send the refused message, so it is off.
    write('{"id":"0190b6a0-0000-7000-8000-000000000001"}')
    expect(screen.getByTestId('broker-send-check-go-on')).toBeDisabled()
    // The refused message on screen again: it is on again.
    write('{"id":"<新 UUID>"}')
    expect(screen.getByTestId('broker-send-check-go-on')).not.toBeDisabled()
    expect(called('broker_send_prepare')).toHaveLength(1)
  })

  // Item 4 (M4): the refusal points at each field. Blocks and warnings are listed apart, each row shows what was written
  // and is a button to its field; the editor underlines the fields while the refused message is on screen.
  describe('a refused send points at its fields', () => {
    const body = async (): Promise<EditorView> =>
      EditorView.findFromDOM((await screen.findByRole('textbox', { name: 'Body' })).closest<HTMLElement>('.cm-editor')!)!
    const write = (editor: EditorView, text: string): void => act(() => { editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: text } }) })

    it('lists blocks and warnings apart, with what was written, and underlines both in the editor', async () => {
      stand('broker_send_prepare', (args) => ({ ...sendWire.blocked, requestId: args.requestId }))
      render(<BrokerPages path={['topic', 'c1', ORDERS]} />)
      const editor = await body()
      write(editor, '{"id":"<新 UUID>","at":"<HH:mm>"}')
      await act(async () => { fireEvent.click(await screen.findByTestId('broker-send-submit')) })
      const blocked = await screen.findByTestId('broker-violations-blocked')
      const warned = screen.getByTestId('broker-violations-warned')
      expect(blocked.textContent).toContain('/id')
      expect(blocked.textContent).toContain('<新 UUID>')
      expect(blocked.textContent).not.toContain('/at')
      expect(warned.textContent).toContain('/at')
      expect(warned.textContent).toContain('<HH:mm>')
      expect(screen.getByTestId('broker-violations').textContent).not.toMatch(/schema/i)
      const marks = (level: string): string[] => [...editor.dom.querySelectorAll(`[data-pg-problem="${level}"]`)].map((one) => one.textContent ?? '')
      expect(marks('block')).toEqual(['"<新 UUID>"'])
      expect(marks('warn')).toEqual(['"<HH:mm>"'])
      // An edit: that message is no longer the refused one, so its marks go.
      write(editor, '{"id":"0190b6a0-0000-7000-8000-000000000001","at":"<HH:mm>"}')
      expect(editor.dom.querySelectorAll('[data-pg-problem]')).toHaveLength(0)
    })

    it('a click on a row puts the caret in its field, and nothing is sent', async () => {
      stand('broker_send_prepare', (args) => ({ ...sendWire.blocked, requestId: args.requestId }))
      render(<BrokerPages path={['topic', 'c1', ORDERS]} />)
      const editor = await body()
      const text = '{\n  "at": "<HH:mm>",\n  "id": "<新 UUID>"\n}'
      write(editor, text)
      await act(async () => { fireEvent.click(await screen.findByTestId('broker-send-submit')) })
      const row = within(await screen.findByTestId('broker-violations-blocked')).getByRole('button')
      await act(async () => { fireEvent.click(row) })
      const at = text.indexOf('"<新 UUID>"')
      const head = editor.state.selection.main.head
      expect(head).toBeGreaterThan(at)
      expect(head).toBeLessThan(at + '"<新 UUID>"'.length)
      expect(called('broker_send_prepare')).toHaveLength(1)
      expect(called('broker_send_execute')).toEqual([])
    })

    it('a property finding outlines that property and its row focuses the value; a masked one shows no value', async () => {
      stand('broker_send_prepare', (args) => ({
        ...sendWire.blocked,
        requestId: args.requestId,
        check: {
          blocking: [
            { rule: 'placeholder.sentinel', at: { in: 'property', name: 'trace-tag' }, found: 'REPLACE_ME' },
            // Under a masking rule Rust leaves `found` out: nothing of the value is shown.
            { rule: 'placeholder.wholeAngle', at: { in: 'body', pointer: '/secret' } },
          ],
          warnings: [],
          notes: ['noContract'],
          ackDigest: 'd',
        },
      }))
      render(<BrokerPages path={['topic', 'c1', ORDERS]} />)
      write(await body(), '{"secret":"x"}')
      fireEvent.click(await screen.findByRole('button', { name: 'Add property' }))
      fireEvent.change(screen.getByRole('textbox', { name: 'Property 1 name' }), { target: { value: 'trace-tag' } })
      fireEvent.change(screen.getByRole('textbox', { name: 'Property 1 value' }), { target: { value: 'REPLACE_ME' } })
      await act(async () => { fireEvent.click(await screen.findByTestId('broker-send-submit')) })
      const rows = within(await screen.findByTestId('broker-violations-blocked')).getAllByRole('button')
      expect(rows[0]!.textContent).toContain('REPLACE_ME')
      expect(rows[1]!.textContent).toContain('/secret')
      expect(rows[1]!.textContent).not.toMatch(/written|写的是/)
      const value = screen.getByRole('textbox', { name: 'Property 1 value' })
      expect(value.getAttribute('aria-invalid')).toBe('true')
      await act(async () => { fireEvent.click(rows[0]!) })
      expect(document.activeElement).toBe(value)
      expect(called('broker_send_execute')).toEqual([])
    })
  })

  it('a go-on whose result is unknown stays on its key: pressing Send again cannot send a second copy', async () => {
    const unknown = new Set<string>()
    stand('broker_send_prepare', (args) => {
      const key = String(args.requestId)
      if (unknown.has(key)) return { ...sendWire.refused, requestId: key, error: { code: 'OUTCOME_UNKNOWN', message: 'x', retryable: false, mayHavePublished: true } }
      return { ...(args.ownerAck === undefined ? sendWire.blocked : sendWire.prepared), requestId: key }
    })
    stand('broker_send_execute', (args) => {
      const key = (args.request as { requestId: string }).requestId
      unknown.add(key)
      return { ...sendWire.unknown, requestId: key }
    })
    render(<BrokerPages path={['topic', 'c1', ORDERS]} />)
    const send = await screen.findByTestId('broker-send-submit')
    await act(async () => { fireEvent.click(send) })
    const goOn = await screen.findByTestId('broker-send-check-go-on')
    await act(async () => { fireEvent.click(goOn) })
    expect(await screen.findByTestId('broker-unknown')).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByTestId('broker-send-submit')) })
    await waitFor(() => expect(called('broker_send_prepare')).toHaveLength(3))
    // The refused press, its go-on and this press: all under one key, so Rust answers this one on the unknown send's row.
    const [refused, wentOn, again] = called('broker_send_prepare').map((args) => args.requestId)
    expect([wentOn, again]).toEqual([refused, refused])
    expect(called('broker_send_execute')).toHaveLength(1)
    expect(screen.getByTestId('broker-unknown')).toBeTruthy()
    // The queue view's tickets: the go-on's is not sure; the last press sent nothing and is that ticket's, not one more.
    expect(screen.getAllByTestId('broker-queue-ticket').map((one) => one.getAttribute('data-phase'))).toEqual(['unsure', 'refused'])
    // Decided beside it, the go-on's ticket says so: the ticket holds the key its ledger row is under.
    stand('broker_resolve_send', (args) => ({ ...sendWire.resolved, requestId: args.requestId, resolution: args.resolution }))
    fireEvent.click(within(screen.getByTestId('broker-unknown')).getByRole('button', { name: 'Resolve' }))
    const save = await screen.findByRole('button', { name: 'Save decision' })
    await act(async () => { fireEvent.click(save) })
    await waitFor(() => expect(called('broker_resolve_send')).toEqual([{ requestId: refused, resolution: 'CONFIRMED_SENT' }]))
    await waitFor(() => expect(screen.getAllByTestId('broker-queue-ticket')[0]!.querySelector('.bq-stamp')?.textContent).toBe('CONFIRMED'))
  })

  it('队列 at the partition 在消息里找 opened goes back to the topic\'s own queue, with its tickets', async () => {
    const PART = `${ORDERS}-partition-1`
    const partitionOf = (args: unknown): boolean => /-partition-\d+/.test(JSON.stringify(args))
    stand('broker_open_topic', (args) => ok({ ...OPENED, fullName: partitionOf(args) ? PART : ORDERS, partitioned: !partitionOf(args), partitionsListed: partitionOf(args) ? 0 : 3 }))
    const snapshot = (fullName: string, partitioned: boolean) => ({
      fullName, partitioned, partitionCount: partitioned ? 3 : null, metricsAreLowerBounds: false,
      partitions: (partitioned ? [0, 1, 2] : [0]).map((index) => ({
        index, name: partitioned ? `${fullName}-partition-${index}` : fullName, msgRateIn: 1, msgRateOut: 1, msgInCounter: String(100 + index),
        subscriptions: [{ name: 'audit-sink', subType: 'Shared', msgBacklog: 20, msgRateOut: 0.5, consumers: 1 }], cursors: null, lastConfirmedEntry: null,
      })),
      cursors: 'notRequested', cursorError: null, progress: [], observedAt: '', statsElapsedMs: 1,
    })
    stand('broker_queue_snapshot', (args) => ({ data: partitionOf(args.topic) ? snapshot(PART, false) : snapshot(ORDERS, true) }))
    stand('broker_send_prepare', (args) => ({ ...sendWire.prepared, requestId: args.requestId }))
    stand('broker_send_execute', (args) => ({
      ...sendWire.executed, requestId: (args.request as { requestId: string }).requestId,
      messageId: 'ledger=42;entry=7;partition=1;batchIndex=-1;batchSize=-1;ackSet=;firstChunk=', partition: 1,
    }))
    window.location.hash = `#broker/topic/c1/${encodeURIComponent(ORDERS)}`
    render(<BrokerModule active />)
    const send = await screen.findByTestId('broker-send-submit')
    await act(async () => { fireEvent.click(send) })
    const ticket = await screen.findByTestId('broker-queue-ticket')
    await waitFor(() => expect(ticket.getAttribute('data-phase')).toBe('acked'))
    fireEvent.click(within(ticket).getByRole('button', { name: 'Look it up' }))
    await waitFor(() => expect(decodeURIComponent(window.location.hash)).toBe(`#broker/topic/c1/${PART}/messages`))
    // The tab is at the partition now, its messages open beside the composer.
    await waitFor(() => expect(screen.getByTestId('broker-tab-label').textContent).toBe('orders-partition-1'))
    fireEvent.click(screen.getByRole('tab', { name: 'Queue' }))
    await waitFor(() => expect(decodeURIComponent(window.location.hash)).toBe(`#broker/topic/c1/${ORDERS}`))
    const queue = await screen.findByTestId('broker-queue')
    expect(queue.querySelector('h2')?.textContent).toBe('orders')
    expect(within(queue).getAllByTestId('broker-queue-ticket').map((one) => one.textContent)).toEqual([expect.stringContaining('42:7')])
  })
})

describe('the sends ledger', () => {
  const UNKNOWN_ROW = sendWire.page.items[1]!

  it('every page says how many sends still have an unknown result, from the ledger', async () => {
    stand('broker_list_sends', (args) => {
      const query = args.query as { state?: string; undecided?: boolean }
      return { items: query.state === 'UNKNOWN' && query.undecided ? [UNKNOWN_ROW] : [], nextAfter: null }
    })
    render(<BrokerPages path={[]} />)
    expect((await screen.findByTestId('broker-notice-count')).textContent).toBe('Your sends with an unknown result: 1')
    expect(called('broker_list_sends').map((args) => args.query)).toEqual(expect.arrayContaining([
      expect.objectContaining({ state: 'UNKNOWN', undecided: true, limit: 200 }),
      expect.objectContaining({ state: 'SENDING', limit: 200 }),
    ]))
  })

  it('a send\'s page resolves its UNKNOWN through Rust, which sends nothing', async () => {
    stand('broker_get_send', () => (called('broker_resolve_send').length > 0 ? sendWire.resolved : UNKNOWN_ROW))
    stand('broker_resolve_send', () => sendWire.resolved)
    render(<BrokerPages path={['sends', UNKNOWN_ROW.requestId]} />)
    const panel = await screen.findByTestId('broker-unknown')
    fireEvent.click(within(panel).getByRole('button', { name: 'Resolve' }))
    fireEvent.click(await screen.findByRole('radio', { name: /Abandoned/ }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save decision' })) })
    await waitFor(() => expect(called('broker_resolve_send')).toEqual([{ requestId: UNKNOWN_ROW.requestId, resolution: 'ABANDONED' }]))
    await waitFor(() => expect(screen.queryByTestId('broker-unknown')).toBeNull())
    expect(called('broker_send_prepare')).toEqual([])
  })

  it('a key the ledger does not hold is not found', async () => {
    stand('broker_get_send', () => null)
    render(<BrokerPages path={['sends', 'nobody']} />)
    expect(await screen.findByText(/not found|no longer/i)).toBeTruthy()
  })

  // Item 3 (M3): 讯息去向 above the ledger, from broker_send_journey (the same Rust the MCP tool calls). Each step says
  // 已查证 / 未确认 / 不适用 and nothing more; the buttons only read.
  describe('讯息去向 on a send\'s page', () => {
    const ACKED_ROW = sendWire.page.items[0]!
    const step = (step: string, state: string, reason: string, more: Record<string, unknown> = {}) => ({ step, state, reason, source: 'ledger', ...more })
    const journey = (over: Record<string, unknown>) => ({
      requestId: ACKED_ROW.requestId, connectionId: 'c1', topic: ACKED_ROW.topic, state: 'ACKED', resolution: null,
      messageId: ACKED_ROW.messageId, partition: null, partitionRecorded: false, deadLetterTopics: ['persistent://public/default/orders.dlq'],
      actions: ['verify', 'findInDeadLetter', 'openDeadLetter'], readAt: 1, readAtText: '1970-01-01 08:00:00 MYT', elapsedMs: 3, note: '',
      steps: [
        step('check', 'verified', 'warned', { at: 5, atText: '2026-11-28 18:33:40 MYT', facts: { findings: 1 } }),
        step('brokerAck', 'verified', 'acked', { at: 5, atText: '2026-11-28 18:33:40 MYT', facts: { messageId: ACKED_ROW.messageId, ledger: 118, entry: 7, partition: null, partitionRecorded: false } }),
        step('subscriptions', 'unconfirmed', 'topicNotLoaded', { source: 'pulsarCursors' }),
        step('deadLetter', 'unconfirmed', 'deadLetterNotChecked', { source: 'deadLetterScan', facts: { topics: ['persistent://public/default/orders.dlq'] } }),
      ],
      ...over,
    })
    const states = (): Array<string | null> => screen.getAllByTestId('broker-journey-step').map((one) => one.getAttribute('data-state'))

    it('sits above the ledger, and a receipt alone leaves the later steps 未确认', async () => {
      // A row from before the partition was kept.
      stand('broker_get_send', () => ({ ...ACKED_ROW, partitionRecorded: false }))
      stand('broker_send_journey', () => journey({}))
      render(<BrokerPages path={['sends', ACKED_ROW.requestId]} />)
      const section = await screen.findByTestId('broker-journey')
      await waitFor(() => expect(states()).toEqual(['verified', 'verified', 'unconfirmed', 'unconfirmed']))
      const ledger = screen.getByRole('region', { name: 'Ledger' })
      expect(section.compareDocumentPosition(ledger) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(section.textContent).toContain('2026-11-28 18:33:40 MYT')
      // Its partition was never kept: said so, never guessed as 0.
      expect(section.textContent).toContain('partition not recorded')
      const actions = within(screen.getByTestId('broker-journey-actions')).getAllByRole('button').map((one) => one.textContent)
      expect(actions).toEqual(['Check', 'Look in the dead-letter topic', 'Open the dead-letter topic'])
      expect(called('broker_send_journey')[0]).toEqual({ ask: expect.objectContaining({ requestId: ACKED_ROW.requestId, verify: false, findInDeadLetter: false }) })
      // The receipt below says the same about the partition.
      expect(screen.getByText('Not recorded (an older send kept no partition; not guessed as 0)')).toBeTruthy()
    })

    it('a dead-letter look that did not read to the end does not read as done', async () => {
      stand('broker_get_send', () => ACKED_ROW)
      stand('broker_send_journey', (args) => journey((args.ask as { findInDeadLetter: boolean }).findInDeadLetter ? {
        steps: [...journey({}).steps.slice(0, 3), step('deadLetter', 'unconfirmed', 'deadLetterPartial', { source: 'deadLetterScan', at: 9, atText: '2026-11-28 18:35:02 MYT', facts: { read: 200, matched: 0, complete: false, topics: [] } })],
      } : {}))
      render(<BrokerPages path={['sends', ACKED_ROW.requestId]} />)
      const look = await screen.findByRole('button', { name: 'Look in the dead-letter topic' })
      await act(async () => { fireEvent.click(look) })
      await waitFor(() => expect(called('broker_send_journey')).toHaveLength(2))
      expect(called('broker_send_journey')[1]).toEqual({ ask: expect.objectContaining({ findInDeadLetter: true, verify: false }) })
      await waitFor(() => expect(screen.getByTestId('broker-journey').textContent).toContain('200'))
      expect(states()[3]).toBe('unconfirmed')
      expect(called('broker_send_prepare')).toEqual([])
    })

    it('an UNKNOWN offers 核对 alone, which only reads; a send that never left offers nothing', async () => {
      stand('broker_get_send', () => UNKNOWN_ROW)
      stand('broker_send_journey', () => journey({
        state: 'UNKNOWN', messageId: null, actions: ['verify'],
        steps: [step('check', 'notApplicable', 'noCheckRecord'), step('brokerAck', 'unconfirmed', 'outcomeUnknown'), step('subscriptions', 'unconfirmed', 'noMessageId'), step('deadLetter', 'unconfirmed', 'noMessageId')],
      }))
      render(<BrokerPages path={['sends', UNKNOWN_ROW.requestId]} />)
      await screen.findByTestId('broker-journey')
      const buttons = await within(await screen.findByTestId('broker-journey-actions')).findAllByRole('button')
      expect(buttons.map((one) => one.textContent)).toEqual(['Check'])
      await act(async () => { fireEvent.click(buttons[0]!) })
      await waitFor(() => expect(called('broker_send_journey').at(-1)).toEqual({ ask: expect.objectContaining({ verify: true }) }))
      expect(called('broker_send_prepare')).toEqual([])
      expect(called('broker_send_execute')).toEqual([])
      expect(called('broker_resolve_send')).toEqual([])
    })
  })
})

describe('opened from a link (penguin://open/broker)', () => {
  // Opening only goes to the page: nothing is sent, created, deleted, acknowledged or read from the topic.
  const noChange = (): void => expect(ipc.calls.map(([name]) => name).filter((name) => /send|create|delete|archive|ack|view_messages|save|stop|resume/.test(name) && name !== 'broker_list_sends')).toEqual([])
  beforeEach(() => { resetOpenTargets(); window.location.hash = '#broker' })

  it('goes to the topic\'s messages with where to start filled in, and reads nothing until Look', async () => {
    render(<BrokerModule active />)
    act(() => { openLink(`penguin://open/broker?connection=c1&topic=${encodeURIComponent(ORDERS)}&position=3&from=latest`, 'ai') })
    await waitFor(() => expect(window.location.hash).toBe(`#broker/topic/c1/${encodeURIComponent(ORDERS)}/messages`))
    const position = await screen.findByLabelText(/^Position/) as HTMLInputElement
    expect(position.value).toBe('3')
    expect(screen.getByTestId('broker-messages-panel').textContent).toContain('Latest')
    noChange()
  })

  it('a message id fills the ledger and entry', async () => {
    render(<BrokerModule active />)
    act(() => openTarget({ module: 'broker', connection: 'c1', topic: ORDERS, message: '118:7' }))
    expect((await screen.findByLabelText(/^Ledger/) as HTMLInputElement).value).toBe('118')
    expect((screen.getByLabelText(/^Entry/) as HTMLInputElement).value).toBe('7')
    noChange()
  })

  it('a queue tool\'s link opens the topic on its queue view, also where the topic already shows split', async () => {
    localStorage.setItem('penguin.broker.main', 'split')
    window.location.hash = `#broker/topic/c1/${encodeURIComponent(ORDERS)}`
    render(<BrokerModule active />)
    await waitFor(() => expect(screen.getByTestId('broker-topic-main').getAttribute('data-view')).toBe('split'))
    act(() => { openLink(`penguin://open/broker?connection=c1&topic=${encodeURIComponent(ORDERS)}&view=queue`, 'ai') })
    await waitFor(() => expect(screen.getByTestId('broker-topic-main').getAttribute('data-view')).toBe('queue'))
    expect(localStorage.getItem('penguin.broker.main')).toBe('queue')
    localStorage.removeItem('penguin.broker.main')
    noChange()
  })

  it('an unknown Pulsar is said, and the page stays where it was', async () => {
    render(<BrokerModule active />)
    act(() => openTarget({ module: 'broker', connection: 'nope' }))
    await waitFor(() => expect(noticesNow().some((notice) => notice.tone === 'error' && notice.text.includes('nope'))).toBe(true))
    expect(window.location.hash).toBe('#broker')
    noChange()
  })
})
