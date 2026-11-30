import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState, type ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
  /** The app's 'sase-gate' listeners: Rust sends the gate's status on every round. */
  gate: [] as Array<(event: { payload: unknown }) => void>,
}))
// Penguin's app storage and store read their values at start: none here.
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    if (event === 'sase-gate') tauri.gate.push(handler)
    return () => undefined
  }),
}))

import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import type { HistoryEntry } from '../bots/botsApi'
import { BotsModule } from '../bots/BotsModule'
import { en } from '../lib/i18n/en'
import { zh } from '../lib/i18n/zh'
import { resetAutoRetry, RETRY_DELAYS } from './autoRetry'
import { OpsModule } from './OpsModule'
import type { OpsError, SlsLog } from './opsApi'
import { resetOpsCache } from './opsCache'
import { OPS_LOCAL_KEY, slsLocal } from './opsLocal'
import { PaneShown } from './paneState'
import { ProblemNote } from './parts'
import { VaultPane } from './VaultPane'

const opsError = (code: string, message = `${code} words`): OpsError => ({ code, message_zh: message, message_en: message, retryable: code !== 'CREDENTIALS_REJECTED' })
const CALM = en['ops.common.reconnecting']
const gateIs = (open: boolean): void => { for (const heard of tauri.gate) heard({ payload: { phase: open ? 'open' : 'checking', open } }) }
const setVisibility = (state: 'visible' | 'hidden'): void => {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  resetAutoRetry()
  tauri.calls = []
  tauri.gate = []
})
afterEach(() => {
  vi.useRealTimers()
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
})

describe('the words', () => {
  it('say calmly that Penguin is reconnecting, in both languages', () => {
    expect(zh['ops.common.reconnecting']).toBe('网络恢复中，正在重新连接…')
    expect(en['ops.common.reconnecting']).toBe('Network coming back, reconnecting…')
  })
})

// --- the owner's case: Ops › 日志 could not reach SLS, and stayed so until 重试 -------------------------------------

const SETTINGS = { endpoint: 'ap-southeast-1.log.aliyuncs.com', region: 'ap-southeast-1', defaultProject: 'demo-prod-logs' }
const HELD = { set: true, username: 'LTAI-fixture-id', kind: 'token', secret: 'fixture-secret', securityToken: null }

/** SLS as the page reads it; ListProject fails with `problem` while it is set. */
function answerSls(problem: { now: OpsError | null }) {
  return (cmd: string): unknown => {
    switch (cmd) {
      case 'sites_list': return []
      case 'sls_settings_get': return SETTINGS
      case 'grafana_url_get': return null
      case 'jenkins_url_get': return null
      case 'ops_credential_status': return HELD
      case 'sls_projects': if (problem.now) throw problem.now; return { total: 1, projects: [{ name: 'demo-prod-logs', description: '', region: 'ap-southeast-1', status: 'Normal' }] }
      case 'sls_logstores': return { total: 1, logstores: ['payment-service-prod'] }
      default: return undefined
    }
  }
}
const projectReads = (): number => tauri.calls.filter((call) => call.cmd === 'sls_projects').length

describe('Ops › 日志 shown on a network problem', () => {
  beforeEach(() => {
    resetOpsCache()
    deletePersistedValue(OPS_LOCAL_KEY)
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls' }))
  })

  /** The page, stuck on 「连不上 SLS」: the note is up and no read of its own has happened yet. */
  async function stuck(problem: { now: OpsError | null }): Promise<HTMLElement> {
    tauri.answer = answerSls(problem)
    render(<OpsModule active />)
    const note = await screen.findByTestId('sls-projects-problem')
    expect(projectReads()).toBe(1)
    return note
  }

  it.each([
    ['the SASE gate opens', () => { gateIs(false); gateIs(true) }],
    ['the window comes back to the front', () => { fireEvent.focus(window) }],
    ['the browser is online again', () => { window.dispatchEvent(new Event('online')) }],
  ])('reads again by itself when %s, and the note goes', async (_when, event) => {
    const problem = { now: opsError('UNREACHABLE', 'Cannot reach SLS (ap-southeast-1.log.aliyuncs.com)') as OpsError | null }
    const note = await stuck(problem)
    // The problem said as before, then calmly that Penguin is reconnecting; 重试 kept.
    expect(note.textContent).toBe(`Cannot reach SLS (ap-southeast-1.log.aliyuncs.com)${CALM}Retry`)
    expect(within(note).getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    problem.now = null
    act(event)
    // Well before the first timed try (RETRY_DELAYS[0]): this read is the event's.
    await waitFor(() => expect(projectReads()).toBe(2), { timeout: RETRY_DELAYS[0]! / 2 })
    await waitFor(() => expect(screen.queryByTestId('sls-projects-problem')).toBeNull())
  })

  it('a problem the network does not fix waits for 重试: no read of its own, its own sentence', async () => {
    const note = await stuck({ now: opsError('CREDENTIALS_REJECTED', 'SLS rejected the AccessKey') })
    act(() => { gateIs(false); gateIs(true); fireEvent.focus(window); window.dispatchEvent(new Event('online')); setVisibility('visible') })
    await act(() => new Promise((done) => setTimeout(done, 100)))
    expect(projectReads()).toBe(1)
    expect(note.textContent).toContain('SLS rejected the AccessKey')
    expect(note.textContent).not.toContain(CALM)
  })
})

// --- what a note reads by itself: only what failed, read again; nothing the owner set up moves ---------------------

/** Time going by, timers and the reads they start included. */
const pass = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const readsOf = (cmd: string): Array<Record<string, unknown>> => tauri.calls.filter((call) => call.cmd === cmd).map((call) => (call.args.args ?? call.args) as Record<string, unknown>)

const slsLog = (n: number): SlsLog => ({
  time: 1_800_000_000 - n, source: `10.0.0.${n}`, topic: '', packId: `PACK-${n}`, packMeta: `0|meta|${n}|0`,
  tags: { __hostname__: `host-${n}` }, fields: { _namespace_: 'payment', content: `INFO handled request ${n}` },
})
/** SLS as a logstore's page reads it: 93 logs, 20 a page. While `net.down`, the counts and the logs fail with its problem. */
function answerLogs(net: { down: boolean; problem: OpsError }) {
  const sls = answerSls({ now: null })
  return (cmd: string, args: Record<string, unknown>): unknown => {
    const a = (args.args ?? {}) as Record<string, unknown>
    switch (cmd) {
      case 'sls_index': return { fullText: true, fields: [], hints: [] }
      case 'sls_histogram': if (net.down) throw net.problem; return { buckets: [{ from: a.from, to: a.to, count: 93, complete: true }], total: 93, complete: true }
      case 'sls_logs': if (net.down) throw net.problem; return { logs: Array.from({ length: 20 }, (_, i) => slsLog((a.offset as number) + i)), count: 20, complete: true, processedRows: 93, elapsedMs: 12 }
      default: return sls(cmd)
    }
  }
}
const CANNOT_REACH_SLS = opsError('UNREACHABLE', 'Cannot reach SLS (ap-southeast-1.log.aliyuncs.com): check the network and the endpoint')

describe('what a note reads by itself is the read that failed, nothing more', () => {
  beforeEach(() => {
    resetOpsCache()
    deletePersistedValue(OPS_LOCAL_KEY)
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls' }))
    window.HTMLElement.prototype.scrollIntoView = vi.fn()
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })

  const shownView = (): HTMLElement => screen.getAllByTestId('sls-view').find((one) => !one.hidden)!
  /** Ops › 日志 with a logstore open, once its first read has answered (logs, or what went wrong). */
  async function openLogs(net: { down: boolean; problem: OpsError }): Promise<HTMLElement> {
    tauri.answer = answerLogs(net)
    render(<OpsModule active />)
    fireEvent.click((await screen.findAllByTestId('sls-logstore')).find((one) => one.textContent === 'payment-service-prod')!)
    await waitFor(() => expect(within(shownView()).queryAllByTestId('sls-log').length + within(shownView()).queryAllByTestId('sls-problem').length).toBeGreaterThan(0))
    return shownView()
  }

  it('Ops › 日志 with logs drawn: it is the timer\'s read of the page shown; the page, the scroll, a log closed by hand and a value\'s menu stay', async () => {
    const net = { down: false, problem: CANNOT_REACH_SLS }
    const view = await openLogs(net)
    fireEvent.click(within(view).getByTestId('sls-page-2'))
    await waitFor(() => expect(within(view).getAllByTestId('sls-log')[0]!.textContent).toContain('request 20'))
    fireEvent.click(within(view).getByTestId('sls-auto'))
    fireEvent.click(screen.getByTestId('sls-auto-5'))
    const scroller = within(view).getByTestId('sls-log-scroller')
    let top = 300
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = value } })
    const rows = within(view).getAllByTestId('sls-log')
    fireEvent.click(within(rows[0]!).getByTestId('sls-log-toggle'))
    fireEvent.click(within(rows[1]!).getAllByTestId('sls-value')[0]!)
    // What the owner left: these logs as they are drawn, page 2, 300 px down, the first log closed, a menu open, 93 logs.
    const left = () => ({
      rows: within(view).queryAllByTestId('sls-log').filter((row, i) => row === rows[i]).length,
      page: within(view).queryByTestId('sls-page-2')?.getAttribute('aria-current') ?? null,
      top,
      closed: within(rows[0]!).queryByTestId('sls-log-preview') !== null,
      menu: screen.queryByTestId('sls-value-menu') !== null,
      total: within(view).getByTestId('sls-total').textContent,
    })
    const asLeft = { rows: 20, page: 'page', top: 300, closed: true, menu: true, total: 'Logs: 93' }
    expect(left()).toEqual(asLeft)

    // 自动刷新's read fails: the logs stay as they are drawn, the problem is said above them.
    net.down = true
    await pass(5000)
    expect((await within(view).findByTestId('sls-problem')).textContent).toContain(CALM)
    expect(left()).toEqual(asLeft)
    // The read by itself: page 2 again (the timer's read), which fails too. Nothing moves.
    const reads = readsOf('sls_logs').length
    await pass(RETRY_DELAYS[0]! + 100)
    expect(readsOf('sls_logs').slice(reads).map((read) => read.offset)).toEqual([20])
    expect(left()).toEqual(asLeft)
    // The network back: read at once, the problem goes, and everything is where the owner left it.
    net.down = false
    act(() => { fireEvent.focus(window) })
    await waitFor(() => expect(within(view).queryByTestId('sls-problem')).toBeNull())
    expect(readsOf('sls_logs').at(-1)!.offset).toBe(20)
    expect(left()).toEqual(asLeft)
  })

  it('Ops › 日志 with nothing drawn: it reads the query that ran, and the query being typed stays as typed, out of 最近的查询 and of the tab', async () => {
    const net = { down: true, problem: CANNOT_REACH_SLS }
    const view = await openLogs(net)
    expect((await within(view).findByTestId('sls-problem')).textContent).toContain(CALM)
    const ran = readsOf('sls_logs').at(-1)!.query
    const typing = 'level: ERROR and service: pay '
    fireEvent.change(within(view).getByTestId('sls-query'), { target: { value: typing } })
    const reads = readsOf('sls_logs').length
    await pass(RETRY_DELAYS[0]! + 100)
    expect(readsOf('sls_logs').slice(reads).map((read) => read.query)).toEqual([ran])
    expect((within(view).getByTestId('sls-query') as HTMLTextAreaElement).value).toBe(typing)
    expect(slsLocal().history ?? []).toEqual([])
    expect(slsLocal().cases?.[0]?.tabs[0]?.query ?? '').toBe(ran)
    // The network back: the logs of the query that ran are drawn; what is typed still waits for the owner's Enter.
    net.down = false
    act(() => { fireEvent.focus(window) })
    await waitFor(() => expect(within(view).getAllByTestId('sls-log')).toHaveLength(20))
    expect(readsOf('sls_logs').at(-1)!.query).toBe(ran)
    expect((within(view).getByTestId('sls-query') as HTMLTextAreaElement).value).toBe(typing)
    expect(slsLocal().history ?? []).toEqual([])
  })

  it('Ops › 日志, SLS still on a query too large (TIMEOUT): nothing by itself and no calm line; 重试 runs it again', async () => {
    const tooLong = 'SLS (ap-southeast-1.log.aliyuncs.com) did not answer in time: the time range may be too large; try a shorter one'
    const view = await openLogs({ down: true, problem: opsError('TIMEOUT', tooLong) })
    const note = await within(view).findByTestId('sls-problem')
    expect(note.textContent).toBe(`${tooLong}Retry`)
    const reads = readsOf('sls_logs').length
    act(() => { gateIs(false); gateIs(true); fireEvent.focus(window); window.dispatchEvent(new Event('online')) })
    for (const delay of RETRY_DELAYS) await pass(delay + 100)
    expect(readsOf('sls_logs')).toHaveLength(reads)
    expect(note.textContent).toBe(`${tooLong}Retry`)
    fireEvent.click(within(note).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(readsOf('sls_logs')).toHaveLength(reads + 1))
  })

  // --- Vault: a secret that could not be read ---

  const secretOf = (path: string, version: number) => ({ path, data: { DB_HOST: `pg-${version}.internal:5432` }, version, createdTime: '2026-11-23T00:00:00Z', deleted: false, destroyed: false })
  /** Vault as its page reads it: one mount, a lane with one secret at version 12 (and 3 before it). While `net.down`,
   *  a secret's read fails as the network does. */
  function answerVault(net: { down: boolean }) {
    return (cmd: string, args: Record<string, unknown>): unknown => {
      const a = (args.args ?? {}) as Record<string, unknown>
      switch (cmd) {
        case 'vault_mounts': return [{ path: 'FPMS-NT-V2', version: '2' }]
        case 'vault_list': return a.path === '' ? ['auth/'] : ['uat']
        case 'vault_read': if (net.down) throw opsError('UNREACHABLE', 'Cannot reach Vault (cp-vault-uat.example.invalid)'); return secretOf(String(a.path), (a.version as number | undefined) ?? 12)
        case 'vault_versions': return { path: a.path, currentVersion: 12, updatedTime: null, versions: [12, 3].map((version) => ({ version, createdTime: '2026-11-23T00:00:00Z', deletionTime: null, destroyed: false })) }
        case 'ai_permissions_list': return []
        default: return undefined
      }
    }
  }
  async function openSecretRow(net: { down: boolean }): Promise<void> {
    tauri.answer = answerVault(net)
    render(<VaultPane place={{ site: 'CP', env: 'UAT' }} vaultUrl={null} onCompare={() => undefined} />)
    fireEvent.click((await screen.findAllByTestId('vault-lane-row'))[0]!)
    fireEvent.click(screen.getAllByTestId('vault-secret-row')[0]!)
  }

  it('Vault: a new secret being written over the page stays open, as typed, while the secret behind it is read again', async () => {
    const net = { down: true }
    await openSecretRow(net)
    expect((await screen.findByTestId('ops-problem')).textContent).toContain(CALM)
    fireEvent.click(screen.getByRole('button', { name: 'New secret' }))
    fireEvent.change(screen.getByTestId('vault-new').querySelector('input')!, { target: { value: 'auth/new-one' } })
    const reads = readsOf('vault_read').length
    await pass(RETRY_DELAYS[0]! + 100)
    expect(readsOf('vault_read').slice(reads).map((read) => read.path)).toEqual(['auth/uat'])
    expect(screen.getByTestId('vault-sheet').hasAttribute('inert')).toBe(false)
    expect(screen.getByTestId('vault-new').querySelector('input')!.value).toBe('auth/new-one')
  })

  it('Vault: an older version asked for is the one read again, not the newest', async () => {
    const net = { down: false }
    await openSecretRow(net)
    await waitFor(() => expect(screen.getByTestId('vault-version').textContent).toBe('12'))
    fireEvent.click(screen.getByRole('button', { name: 'Versions' }))
    const three = (await screen.findAllByTestId('vault-version-row')).find((row) => row.textContent?.includes('#3'))!
    net.down = true
    fireEvent.click(within(three).getByRole('button', { name: 'View' }))
    expect((await screen.findByTestId('ops-problem')).textContent).toContain(CALM)
    const reads = readsOf('vault_read').length
    await pass(RETRY_DELAYS[0]! + 100)
    expect(readsOf('vault_read').slice(reads).map((read) => read.version)).toEqual([3])
    net.down = false
    act(() => { fireEvent.focus(window) })
    await waitFor(() => expect(screen.getByTestId('vault-version').textContent).toBe('3'))
  })

  it('Vault: its answer coming after the owner opened another secret is dropped', async () => {
    const net = { down: true }
    const vault = answerVault(net)
    const late: { answer?(secret: unknown): void } = {}
    tauri.answer = (cmd, args) => {
      const a = (args.args ?? {}) as Record<string, unknown>
      if (cmd === 'vault_list') return a.path === '' ? ['auth/', 'common/'] : ['uat']
      // The read of auth/uat by itself is slow: it answers after common/uat was opened.
      if (cmd === 'vault_read' && a.path === 'auth/uat' && !net.down) return new Promise((answer) => { late.answer = answer })
      return vault(cmd, args)
    }
    render(<VaultPane place={{ site: 'CP', env: 'UAT' }} vaultUrl={null} onCompare={() => undefined} />)
    fireEvent.click((await screen.findAllByTestId('vault-lane-row'))[0]!)
    const rowOf = (namespace: string): HTMLElement => screen.getAllByTestId('vault-secret-row').find((row) => row.lastChild?.textContent === namespace)!
    fireEvent.click(rowOf('auth'))
    expect((await screen.findByTestId('ops-problem')).textContent).toContain(CALM)
    net.down = false
    await pass(RETRY_DELAYS[0]! + 100)
    expect(late.answer).toBeDefined()
    fireEvent.click(rowOf('common'))
    const shown = async (): Promise<string | null | undefined> => within(await screen.findByTestId('vault-secret')).getByRole('heading', { level: 1 }).textContent
    expect(await shown()).toBe('common/uat')
    await act(async () => { late.answer!(secretOf('auth/uat', 12)) })
    expect(await shown()).toBe('common/uat')
  })

  // --- the bots page: an older page that could not be read ---

  const AT = Date.UTC(2026, 10, 25, 6, 30)
  const BOT = { id: 'bot_a', name: 'Duty helper', config: { kind: 'app', platform: 'lark', appId: 'cli_FIXTUREa1b2', appSecret: 'FIXTUREsecret0123', listen: false }, revision: 3, createdAt: AT, updatedAt: AT, lastTest: null }
  const sent = (id: number): HistoryEntry => ({ id, botId: BOT.id, at: AT - id * 60_000, direction: 'out', destination: 'chat:oc_FIXTURE1', summary: `Message ${id}`, status: 'sent', error: null, messageId: null })
  /** Lark as the bots page reads it: 51 sends (50 a page) and two pages of chats. While `net.down`, the second page of
   *  each fails as the network does. */
  function answerBots(net: { down: boolean }) {
    const down = (): never => { throw opsError('UNREACHABLE', 'Cannot reach Lark (open.larksuite.com)') }
    return (cmd: string, args: Record<string, unknown>): unknown => {
      switch (cmd) {
        case 'bot_list': return [{ id: BOT.id, name: BOT.name, kind: 'app', platform: 'lark', listen: false, revision: BOT.revision, lastTest: null, updatedAt: AT, today: { sent: 0, failed: 0, unknown: 0 }, lastSent: null }]
        case 'grafana_push_rules_list': return []
        case 'bot_get': return BOT
        case 'bot_profile': return { name: 'Duty helper in Lark', avatarUrl: null, openId: 'ou_FIXTURE' }
        case 'bot_templates_list': case 'bot_commands_list': return []
        case 'bot_listen_status': return { on: false, state: 'off', since: null, error: null, gaps: [] }
        case 'bot_history': return (args.args as { before?: number }).before === undefined ? Array.from({ length: 50 }, (_, i) => sent(100 - i)) : net.down ? down() : [sent(50)]
        case 'bot_chats': return args.pageToken === undefined ? { items: [{ chatId: 'oc_FIXTURE1', name: 'Group 1', avatarUrl: null }], pageToken: 'p2', hasMore: true }
          : net.down ? down() : { items: [{ chatId: 'oc_FIXTURE2', name: 'Group 2', avatarUrl: null }], pageToken: null, hasMore: false }
        default: return undefined
      }
    }
  }

  it('the bots page: the older sends that could not be read are read again, and the sends shown stay', async () => {
    const net = { down: true }
    tauri.answer = answerBots(net)
    render(<BotsModule active />)
    fireEvent.click(await screen.findByTestId('bots-card-bot_a'))
    await waitFor(() => expect(screen.getAllByTestId('bot-history-row')).toHaveLength(50))
    fireEvent.click(screen.getByTestId('bot-history-more'))
    expect((await screen.findByTestId('ops-problem')).textContent).toContain(CALM)
    const reads = readsOf('bot_history').length
    await pass(RETRY_DELAYS[0]! + 100)
    expect(readsOf('bot_history').slice(reads)).toEqual([{ id: 'bot_a', limit: 50, before: 51 }])
    expect(screen.getAllByTestId('bot-history-row')).toHaveLength(50)
    net.down = false
    act(() => { fireEvent.focus(window) })
    await waitFor(() => expect(screen.getAllByTestId('bot-history-row')).toHaveLength(51))
    expect(screen.queryByTestId('ops-problem')).toBeNull()
  })

  it('the bots page: the older sends asked twice at once (its read, and 更早的 pressed meanwhile) are shown once', async () => {
    const net = { down: true }
    const bots = answerBots(net)
    const held: Array<() => void> = []
    tauri.answer = (cmd, args) => (cmd === 'bot_history' && (args.args as { before?: number }).before !== undefined && !net.down
      ? new Promise((answer) => { held.push(() => answer(bots(cmd, args))) })
      : bots(cmd, args))
    render(<BotsModule active />)
    fireEvent.click(await screen.findByTestId('bots-card-bot_a'))
    await waitFor(() => expect(screen.getAllByTestId('bot-history-row')).toHaveLength(50))
    fireEvent.click(screen.getByTestId('bot-history-more'))
    await screen.findByTestId('ops-problem')
    net.down = false
    await pass(RETRY_DELAYS[0]! + 100)
    fireEvent.click(screen.getByTestId('bot-history-more'))
    expect(held).toHaveLength(2)
    await act(async () => { for (const answer of held) answer() })
    await waitFor(() => expect(screen.getAllByTestId('bot-history-row')).toHaveLength(51))
    await pass(100)
    expect(screen.getAllByTestId('bot-history-row')).toHaveLength(51)
  })

  it('the bots page: the next page of chats that could not be read is read again, and the chats shown stay', async () => {
    const net = { down: true }
    tauri.answer = answerBots(net)
    render(<BotsModule active />)
    fireEvent.click(await screen.findByTestId('bots-card-bot_a'))
    fireEvent.click(await screen.findByTestId('bot-open-creds'))
    const creds = await screen.findByTestId('bot-credentials')
    await within(creds).findByText('Group 1')
    fireEvent.click(within(creds).getByTestId('bot-chats-more'))
    expect((await within(creds).findByTestId('ops-problem')).textContent).toContain(CALM)
    const chats = () => within(creds).queryAllByTestId('bot-chat').map((chip) => chip.textContent)
    const reads = readsOf('bot_chats').length
    await pass(RETRY_DELAYS[0]! + 100)
    expect(readsOf('bot_chats').slice(reads)).toEqual([{ id: 'bot_a', pageToken: 'p2' }])
    expect(chats()).toEqual(['Group 1'])
    net.down = false
    act(() => { fireEvent.focus(window) })
    await waitFor(() => expect(chats()).toEqual(['Group 1', 'Group 2']))
  })
})

// --- the timing, on a stand-in pane whose every read fails again ---------------------------------------------------

/** A pane with one problem note: each read fails again (a new problem, as a real failed read gives). */
function Pane(props: { code: string; reads: { n: number }; shown?: boolean }): ReactElement {
  const [error, setError] = useState(() => opsError(props.code))
  const retry = (): void => { props.reads.n += 1; setError(opsError(props.code)) }
  return <PaneShown.Provider value={props.shown ?? true}><ProblemNote error={error} onRetry={retry} testId="note" /></PaneShown.Provider>
}

const wait = (ms: number): void => { act(() => { vi.advanceTimersByTime(ms) }) }
/** An hour, a minute at a time: each step lets the page take in what a read gave (one act would hold it all back). */
const anHour = (): void => { for (let minute = 0; minute < 60; minute += 1) wait(60_000) }

describe('reading again by itself', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('a few times, each wait longer, then no more: never a loop', () => {
    const reads = { n: 0 }
    render(<Pane code="UNREACHABLE" reads={reads} />)
    expect(screen.getByTestId('note').textContent).toContain(CALM)
    RETRY_DELAYS.forEach((delay, i) => {
      wait(delay - 1)
      expect(reads.n, `before try ${i + 1}`).toBe(i)
      wait(1)
      expect(reads.n, `try ${i + 1}`).toBe(i + 1)
    })
    anHour()
    expect(reads.n).toBe(RETRY_DELAYS.length)
    // Done trying by itself: the problem alone again, and 重试.
    expect(screen.getByTestId('note').textContent).toBe('UNREACHABLE wordsRetry')
    expect(within(screen.getByTestId('note')).getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('the network coming back reads at once and starts the tries over', () => {
    const reads = { n: 0 }
    render(<Pane code="UNREACHABLE" reads={reads} />)
    anHour()
    expect(reads.n).toBe(RETRY_DELAYS.length)
    act(() => { fireEvent.focus(window) })
    expect(reads.n).toBe(RETRY_DELAYS.length + 1)
    expect(screen.getByTestId('note').textContent).toContain(CALM)
    wait(RETRY_DELAYS[0]!)
    expect(reads.n).toBe(RETRY_DELAYS.length + 2)
  })

  it('focus and visibilitychange arriving together read once', () => {
    const reads = { n: 0 }
    render(<Pane code="UNREACHABLE" reads={reads} />)
    act(() => { fireEvent.focus(window); setVisibility('visible'); window.dispatchEvent(new Event('online')) })
    expect(reads.n).toBe(1)
  })

  it('while the window is hidden nothing runs; shown again, it reads at once', () => {
    const reads = { n: 0 }
    render(<Pane code="UNREACHABLE" reads={reads} />)
    act(() => setVisibility('hidden'))
    anHour()
    expect(reads.n).toBe(0)
    act(() => setVisibility('visible'))
    expect(reads.n).toBe(1)
  })

  it('hidden and shown again within a second of a read: the timed reads still come, then stop', () => {
    const reads = { n: 0 }
    render(<Pane code="UNREACHABLE" reads={reads} />)
    // The window comes to the front: a read at once, which fails again and waits for the next timed read.
    act(() => { fireEvent.focus(window) })
    expect(reads.n).toBe(1)
    act(() => { vi.advanceTimersByTime(300); setVisibility('hidden') })
    act(() => { vi.advanceTimersByTime(300); setVisibility('visible') })
    expect(reads.n, 'a second after the last read: no read at once').toBe(1)
    expect(screen.getByTestId('note').textContent).toContain(CALM)
    anHour()
    expect(reads.n).toBe(1 + RETRY_DELAYS.length)
    expect(screen.getByTestId('note').textContent).not.toContain(CALM)
  })

  it('a page out of sight (another Ops page in front) waits', () => {
    const reads = { n: 0 }
    render(<Pane code="UNREACHABLE" reads={reads} shown={false} />)
    act(() => { fireEvent.focus(window) })
    anHour()
    expect(reads.n).toBe(0)
  })

  it('SASE not connected: reads again when the gate opens, its own sentence (with 打开 SASE) kept meanwhile', () => {
    const reads = { n: 0 }
    render(<Pane code="SASE_REQUIRED" reads={reads} />)
    expect(screen.getByTestId('note').textContent).toContain('SASE_REQUIRED words')
    expect(within(screen.getByTestId('note')).getByRole('button', { name: 'Open SASE' })).toBeInTheDocument()
    act(() => gateIs(false))
    expect(reads.n).toBe(0)
    act(() => gateIs(true))
    expect(reads.n).toBe(1)
    act(() => { vi.advanceTimersByTime(1_500); gateIs(true) })
    expect(reads.n, 'still open: no new read').toBe(1)
  })

  it('a refused key, a bad query, a query too large: never by itself', () => {
    const reads = { n: 0 }
    for (const code of ['CREDENTIALS_REJECTED', 'QUERY_ERROR', 'TOO_FREQUENT', 'SERVER_ERROR', 'TIMEOUT']) {
      const { unmount } = render(<Pane code={code} reads={reads} />)
      act(() => { gateIs(false); gateIs(true); fireEvent.focus(window) })
      anHour()
      unmount()
    }
    expect(reads.n).toBe(0)
  })
})
