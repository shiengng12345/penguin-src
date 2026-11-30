// The 机器人 redesign (docs/upgrade/final/mockups/bots-2026-11-29, look A): a home list first (never a bot opened by
// itself), the bot page's head and tabs, 动态 by MYT day, and every send behind a centred 确认发送.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { readFileSync } from 'node:fs'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))

import { dismissNotice } from '../components/page'
import type { BotDetail, BotSummary, Command, HistoryEntry } from './botsApi'
import { BotsModule } from './BotsModule'
import { fakeHistory } from './fakeHistory'
import { openTarget, resetOpenTargets } from '../openLink'

// 2026-11-29 15:48 MYT (07:48 UTC), made up.
const NOW = Date.UTC(2026, 10, 29, 7, 48)
const AT = Date.UTC(2026, 10, 28, 1, 14)
const APP: BotDetail = { id: 'bot_a', name: 'Duty helper', config: { kind: 'app', platform: 'lark', appId: 'cli_FIXTUREa1b2', appSecret: 'FIXTUREsecret0123', listen: true }, revision: 3, createdAt: AT, updatedAt: AT, lastTest: { at: AT, ok: true, error: null } }
const HOOK: BotDetail = { id: 'bot_w', name: 'Test alerts', config: { kind: 'webhook', url: 'https://open.larksuite.com/open-apis/bot/v2/hook/FIXTURE-token', secret: null, keyword: 'ALERT' }, revision: 1, createdAt: AT, updatedAt: AT, lastTest: null }
const OLD: BotDetail = { id: 'bot_o', name: 'Old app', config: { kind: 'app', platform: 'feishu', appId: 'cli_FIXTUREold', appSecret: 'FIXTUREold', listen: false }, revision: 2, createdAt: AT, updatedAt: AT,
  lastTest: { at: AT, ok: false, error: { code: 'CREDENTIALS_REJECTED', message_zh: '飞书不认这个 App ID', message_en: 'Feishu refused the App ID', retryable: false } } }
const summary = (bot: BotDetail, extra: Partial<BotSummary> = {}): BotSummary => ({ id: bot.id, name: bot.name, kind: bot.config.kind, platform: bot.config.kind === 'app' ? bot.config.platform : null,
  listen: bot.config.kind === 'app' && bot.config.listen, revision: bot.revision, lastTest: bot.lastTest, updatedAt: bot.updatedAt, today: { sent: 0, failed: 0, unknown: 0 }, lastSent: null, ...extra })
const EMPTY: Command = { trigger: '', op: 'jenkins_status', jobs: [], params: [], site: null, env: null, apps: [], hours: null, project: null, logstore: null, service: null, minutes: null, people: [], chats: [], enabled: false }
const CHAT = (n: number) => ({ chatId: `oc_FIXTURE${n}`, name: `Group ${n}`, avatarUrl: null })
const RULE = (id: string, botId: string, name: string, enabled: boolean, sentToday: number) => ({ id, rule: { name, enabled, mode: 'new', severities: [], folders: [], matchers: [], includeBroken: false, botId, chatId: 'oc_FIXTURE1', chatName: 'Group 1', quiet: null, renotifyHours: 0, sendResolved: true },
  revision: 1, createdAt: AT, updatedAt: AT, botName: null, botKind: null, botListens: false, sentToday })

type Handler = (args: Record<string, unknown>) => unknown
let handlers: Record<string, Handler>
const callsOf = (cmd: string) => tauri.calls.filter((call) => call.cmd === cmd).map((call) => call.args)

/** The workbench opens on 卡片; a text is written after picking 文字. */
const textBox = (): HTMLElement => {
  if (!screen.queryByTestId('bot-send-text')) fireEvent.click(within(screen.getByTestId('bot-send-kind')).getByRole('radio', { name: 'Text' }))
  return screen.getByTestId('bot-send-text')
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  try { localStorage.clear() } catch { /* none */ }
  tauri.calls = []
  dismissNotice()
  handlers = {
    bot_list: () => [
      summary(APP, { today: { sent: 4, failed: 1, unknown: 1 }, lastSent: { at: NOW - 17 * 60_000, summary: 'Card · Deploy tonight', title: 'Deploy tonight', status: 'sent' } }),
      summary(HOOK, { lastSent: { at: AT, summary: 'ALERT disk', title: null, status: 'failed' } }),
      summary(OLD),
    ],
    bot_get: (a) => [APP, HOOK, OLD].find((bot) => bot.id === a.id),
    bot_chats: (a) => (a.id === 'bot_a' ? { items: [CHAT(1), CHAT(2), CHAT(3), CHAT(4)], pageToken: null, hasMore: false } : { items: [], pageToken: null, hasMore: false }),
    bot_templates_list: () => [],
    bot_history: () => [],
    bot_commands_list: (a) => (a.botId === 'bot_a' ? [{ id: 'cmd_1', botId: 'bot_a', command: { ...EMPTY, trigger: 'build', op: 'jenkins_build', enabled: true }, revision: 1, createdAt: AT, updatedAt: AT, writes: true },
      { id: 'cmd_2', botId: 'bot_a', command: { ...EMPTY, trigger: 'status', op: 'jenkins_status', enabled: true }, revision: 1, createdAt: AT, updatedAt: AT, writes: false }] : []),
    bot_listen_status: () => ({ on: true, state: 'connected', since: AT, error: null, gaps: [] }),
    bot_chat_members: () => ({ items: [{ openId: 'ou_1', name: 'A' }, { openId: 'ou_2', name: 'B' }, { openId: 'ou_3', name: 'C' }], pageToken: null, hasMore: false }),
    grafana_push_rules_list: () => [RULE('r1', 'bot_a', 'Critical → duty', true, 1), RULE('r2', 'bot_w', 'Database → test', false, 0)],
  }
  tauri.answer = (cmd, args) => handlers[cmd]?.(args)
})
afterEach(() => { vi.useRealTimers() })

const home = async (): Promise<HTMLElement> => { render(<BotsModule active />); return screen.findByTestId('bots-home') }
async function openBot(id = 'bot_a'): Promise<void> {
  await home()
  fireEvent.click(await screen.findByTestId(`bots-card-${id}`))
  await screen.findByTestId('bot-head')
}

describe('the home list', () => {
  it('opens on the list of bots and never opens one by itself', async () => {
    await home()
    await screen.findByTestId('bots-card-bot_a')
    expect(screen.queryByTestId('bot-head')).toBeNull()
    expect(callsOf('bot_get')).toEqual([])
    expect(callsOf('bot_history')).toEqual([])
  })

  it('says per bot its kind, where it sends, its status, today\'s sends, the last one, and its rules and commands', async () => {
    await home()
    const app = await screen.findByTestId('bots-card-bot_a')
    expect(app.textContent).toContain('App bot · Lark')
    expect(app.textContent).toContain('Connection works')
    await waitFor(() => expect(within(app).getByTestId('bot-card-to').textContent).toBe('Group 1Group 2Group 3+1'))
    expect(within(app).getByTestId('bot-card-today').textContent).toBe('4 · 1 not delivered · 1 unknown')
    expect(within(app).getByTestId('bot-card-last').textContent).toBe('Today 15:31 · Deploy tonight')
    await waitFor(() => expect(within(app).getByTestId('bot-card-links').textContent).toContain('Grafana: Critical → duty · 1 today'))
    expect(within(app).getByTestId('bot-card-links').textContent).toContain('@ commands 2 · 1 change things')

    const hook = screen.getByTestId('bots-card-bot_w')
    expect(hook.textContent).toContain('Group bot')
    expect(hook.textContent).toContain('Not tested yet')
    expect(within(hook).getByTestId('bot-card-to').textContent).toBe('Its own group')
    expect(within(hook).getByTestId('bot-card-today').textContent).toBe('Nothing sent today')
    expect(within(hook).getByTestId('bot-card-last').textContent).toBe('11-28 09:14 · ALERT disk')
    await waitFor(() => expect(within(hook).getByTestId('bot-card-links').textContent).toContain('Grafana: Database → test · off'))
  })

  it('says, quietly, how old a kept list of chats is (Rust keeps it 5 minutes); a fresh one says nothing', async () => {
    handlers.bot_chats = (a) => ({ items: a.id === 'bot_a' ? [CHAT(1)] : [CHAT(9)], pageToken: null, hasMore: false, readAt: a.id === 'bot_a' ? NOW - 3 * 60_000 : NOW - 10_000 })
    await home()
    const app = await screen.findByTestId('bots-card-bot_a')
    await waitFor(() => expect(within(app).getByTestId('bot-card-chats-age').textContent).toBe('read 3 min ago'))
    expect(within(screen.getByTestId('bots-card-bot_o')).queryByTestId('bot-card-chats-age')).toBeNull()
    expect(callsOf('bot_chats').every((a) => a.fresh === undefined)).toBe(true)
  })

  it('puts a bot whose credentials fail first, in 要处理, with the reason', async () => {
    await home()
    const todo = await screen.findByTestId('bots-todo')
    const card = within(todo).getByTestId('bots-card-bot_o')
    expect(card.textContent).toContain('Credentials have a problem')
    expect(card.textContent).toContain('Feishu refused the App ID')
    expect(within(screen.getByTestId('bots-rest')).queryByTestId('bots-card-bot_o')).toBeNull()
    const order = screen.getAllByTestId(/^bots-card-/).map((el) => el.dataset.testid)
    expect(order).toEqual(['bots-card-bot_o', 'bots-card-bot_a', 'bots-card-bot_w'])
  })

  it('searches by name and filters by kind', async () => {
    await home()
    await screen.findByTestId('bots-card-bot_a')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search bots' }), { target: { value: 'alerts' } })
    expect(screen.getAllByTestId(/^bots-card-/).map((el) => el.dataset.testid)).toEqual(['bots-card-bot_w'])
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search bots' }), { target: { value: '' } })
    fireEvent.click(screen.getByRole('radio', { name: 'App bots 2' }))
    expect(screen.getAllByTestId(/^bots-card-/).map((el) => el.dataset.testid)).toEqual(['bots-card-bot_o', 'bots-card-bot_a'])
  })

  it('has no 「上次看的」 shortcut (owner 11-30): opening a bot and coming back shows only the list', async () => {
    const view = render(<BotsModule active />)
    await screen.findByTestId('bots-card-bot_a')
    fireEvent.click(screen.getByTestId('bots-card-bot_w'))
    await screen.findByTestId('bot-head')
    fireEvent.click(screen.getByTestId('bot-back'))
    await screen.findByTestId('bots-home')
    view.unmount()
    render(<BotsModule active />)
    await screen.findByTestId('bots-card-bot_a')
    expect(screen.queryByTestId('bots-last-viewed')).toBeNull()
  })

  it('an empty list says so and offers 添加机器人', async () => {
    handlers.bot_list = () => []
    render(<BotsModule active />)
    expect(await screen.findByTestId('bots-empty')).toBeTruthy()
    expect(screen.getByTestId('bots-empty').querySelectorAll('[data-testid="empty-steps"] li')).toHaveLength(3)
    fireEvent.click(screen.getByTestId('bots-add-first'))
    expect(await screen.findByTestId('bot-drawer')).toBeTruthy()
  })
})

describe('the bot page', () => {
  it('heads with the name, kind, where it sends and status, and goes back to the list', async () => {
    await openBot()
    const head = screen.getByTestId('bot-head')
    expect(head.textContent).toContain('Duty helper')
    expect(head.textContent).toContain('App bot · Lark')
    expect(head.textContent).toContain('Connection works')
    await waitFor(() => expect(within(head).getByTestId('bot-head-to').textContent).toBe('Group 1Group 2Group 3Group 4'))
    expect(within(head).getByTestId('bot-tally').textContent).toBe('4 · 1 not delivered · 1 unknown')
    fireEvent.click(screen.getByTestId('bot-back'))
    expect(await screen.findByTestId('bots-home')).toBeTruthy()
  })

  it('a group bot sends to 「它自己那个群」', async () => {
    await openBot('bot_w')
    expect(within(screen.getByTestId('bot-head')).getByTestId('bot-head-to').textContent).toBe('Its own group')
    expect(screen.queryByTestId('bot-tab-commands')).toBeNull()
  })

  it('Grafana 告警 lists the rules that push through this bot, edited in the Grafana module', async () => {
    await openBot()
    fireEvent.click(screen.getByTestId('bot-tab-grafana'))
    const rules = await screen.findAllByTestId('bot-grafana-rule')
    expect(rules).toHaveLength(1)
    expect(rules[0]!.textContent).toContain('Critical → duty')
    expect(rules[0]!.textContent).toContain('Group 1')
    expect(screen.getByTestId('bot-grafana').textContent).toContain('Ops › Grafana › Alert push')
  })
})

describe('动态 by day, in MYT', () => {
  const row = (id: number, at: number, extra: Partial<HistoryEntry> = {}): HistoryEntry => ({ id, botId: 'bot_a', at, direction: 'out', destination: 'chat:oc_FIXTURE1', summary: `Message ${id}`, status: 'sent', error: null, messageId: null, title: null, body: `Message ${id}`, color: null, ...extra })
  beforeEach(() => {
    handlers.bot_history = fakeHistory([
      row(3, Date.UTC(2026, 10, 29, 7, 31, 8), { source: 'ai', sourceDetail: 'claude-code' }),
      row(2, Date.UTC(2026, 10, 29, 1, 5), { destination: 'chat:oc_FIXTURE2', status: 'failed', error: { code: 'X', message_zh: '不行', message_en: 'no', retryable: false }, source: 'grafana', sourceDetail: 'Disk full' }),
      row(1, Date.UTC(2026, 10, 28, 10, 0, 59)),
    ])
  })

  it('groups lines under their day, newest first, each with its MYT time and the seconds on hover', async () => {
    await openBot()
    const days = await screen.findAllByTestId('bot-day')
    expect(days.map((d) => d.querySelector('h3')!.textContent)).toEqual(['Today · Sun, Nov 29MYT', 'Yesterday · Sat, Nov 28MYT'])
    const times = screen.getAllByTestId('bot-history-row').map((r) => r.querySelector('time')!)
    expect(times.map((t) => t.textContent)).toEqual(['15:31', '09:05', '18:00'])
    expect(times[0]!.getAttribute('title')).toBe('2026-11-29 15:31:08 MYT')
  })

  it('says who caused each line: the AI by its client, a Grafana rule by name, an older line as unknown', async () => {
    await openBot()
    await screen.findAllByTestId('bot-history-row')
    expect(screen.getAllByTestId('bot-history-source').map((chip) => chip.textContent)).toEqual(['Prepared by AI · claude-code', 'Grafana alert · Disk full', 'Source unknown'])
  })

  it('filters by kind, chat, time, source and words in Rust, over all of the history', async () => {
    await openBot()
    await screen.findAllByTestId('bot-history-row')
    const ids = () => screen.queryAllByTestId('bot-history-row').map((r) => r.querySelector('.pg-bot-lk p')?.textContent)
    const lastArgs = () => callsOf('bot_history').at(-1)!.args
    fireEvent.change(screen.getByTestId('bot-history-chat'), { target: { value: 'chat:oc_FIXTURE2' } })
    await waitFor(() => expect(ids()).toEqual(['Message 2']))
    expect(lastArgs()).toEqual({ id: 'bot_a', limit: 50, destination: 'chat:oc_FIXTURE2' })
    fireEvent.change(screen.getByTestId('bot-history-chat'), { target: { value: '' } })
    fireEvent.change(screen.getByTestId('bot-history-when'), { target: { value: 'today' } })
    await waitFor(() => expect(ids()).toEqual(['Message 3', 'Message 2']))
    // Today starts at the MYT midnight: 2026-11-28 16:00 UTC.
    expect(lastArgs()).toEqual({ id: 'bot_a', limit: 50, since: Date.UTC(2026, 10, 28, 16) })
    fireEvent.change(screen.getByTestId('bot-history-when'), { target: { value: 'all' } })
    fireEvent.change(screen.getByTestId('bot-history-source-filter'), { target: { value: 'unknown' } })
    await waitFor(() => expect(ids()).toEqual(['Message 1']))
    fireEvent.change(screen.getByTestId('bot-history-source-filter'), { target: { value: '' } })
    await waitFor(() => expect(ids()).toHaveLength(3))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search activity' }), { target: { value: 'message 1' } })
    await waitFor(() => expect(ids()).toEqual(['Message 1']))
    expect(lastArgs()).toEqual({ id: 'bot_a', limit: 50, query: 'message 1' })
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search activity' }), { target: { value: '' } })
    await waitFor(() => expect(ids()).toHaveLength(3))
    fireEvent.click(screen.getByRole('radio', { name: 'Needs a look 1' }))
    await waitFor(() => expect(ids()).toEqual(['Message 2']))
    expect(lastArgs()).toEqual({ id: 'bot_a', limit: 50, problem: true })
  })

  it('a filter picked while the search still waits is kept when the words arrive', async () => {
    await openBot()
    await screen.findAllByTestId('bot-history-row')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search activity' }), { target: { value: 'message' } })
    fireEvent.click(screen.getByRole('radio', { name: /^Needs a look/ }))
    await waitFor(() => expect(callsOf('bot_history').at(-1)!.args).toEqual({ id: 'bot_a', limit: 50, problem: true, query: 'message' }))
    expect(screen.getAllByTestId('bot-history-row').map((r) => r.dataset.status)).toEqual(['failed'])
  })

  it('更早的 keeps the filter, and a slow answer for an older filter is dropped', async () => {
    const many = Array.from({ length: 120 }, (_, i) => row(120 - i, Date.UTC(2026, 10, 29, 7) - i * 60_000, i % 2 === 0 ? { status: 'failed' } : {}))
    handlers.bot_history = fakeHistory(many)
    await openBot()
    await screen.findAllByTestId('bot-history-row')
    fireEvent.click(screen.getByRole('radio', { name: /^Needs a look/ }))
    await waitFor(() => expect(screen.getAllByTestId('bot-history-row')).toHaveLength(50))
    fireEvent.click(screen.getByTestId('bot-history-more'))
    await waitFor(() => expect(screen.getAllByTestId('bot-history-row')).toHaveLength(60))
    expect(callsOf('bot_history').at(-1)!.args).toEqual({ id: 'bot_a', limit: 50, problem: true, before: 22 })
    expect(screen.getAllByTestId('bot-history-row').every((r) => r.dataset.status === 'failed')).toBe(true)
  })
})

describe('every send asks first', () => {
  it('预览并发送 opens 确认发送 with the bot, the chat and its members, and the preview; only 确认发送 sends', async () => {
    await openBot()
    await waitFor(() => expect((screen.getByTestId('bot-send-dest') as HTMLSelectElement).value).toBe('chat:oc_FIXTURE1'))
    fireEvent.change(textBox(), { target: { value: 'Deploy at 22:00' } })
    handlers.bot_send = () => ({ status: 'sent', messageId: 'om_1', error: null })
    fireEvent.click(screen.getByTestId('bot-send-go'))
    const confirm = await screen.findByTestId('bot-confirm')
    expect(confirm.querySelector('[role="dialog"]')!.getAttribute('aria-label')).toBe('Confirm send')
    expect(confirm.textContent).toContain('Duty helper')
    await waitFor(() => expect(within(confirm).getByTestId('bot-confirm-to').textContent).toBe('Group 1 (3 people)'))
    expect(within(confirm).getByTestId('bot-preview').textContent).toContain('Deploy at 22:00')
    expect(callsOf('bot_send')).toEqual([])
    fireEvent.click(within(confirm).getByTestId('bot-confirm-back'))
    await waitFor(() => expect(screen.queryByTestId('bot-confirm')).toBeNull())
    expect(callsOf('bot_send')).toEqual([])
    expect((textBox() as HTMLTextAreaElement).value).toBe('Deploy at 22:00')
    fireEvent.click(screen.getByTestId('bot-send-go'))
    fireEvent.click(within(await screen.findByTestId('bot-confirm')).getByTestId('bot-confirm-go'))
    await waitFor(() => expect(callsOf('bot_send')).toEqual([{ args: { id: 'bot_a', target: { kind: 'chat', id: 'oc_FIXTURE1' }, message: { kind: 'text', text: 'Deploy at 22:00' } } }]))
    await waitFor(() => expect(screen.queryByTestId('bot-confirm')).toBeNull())
  })

  it('a group bot\'s confirmation says its own group and that the keyword is there', async () => {
    await openBot('bot_w')
    fireEvent.change(textBox(), { target: { value: 'ALERT disk' } })
    fireEvent.click(screen.getByTestId('bot-send-go'))
    const confirm = await screen.findByTestId('bot-confirm')
    expect(within(confirm).getByTestId('bot-confirm-to').textContent).toBe('Its own group')
    expect(confirm.textContent).toContain('The message has “ALERT”: Lark will take it')
    expect(callsOf('bot_chat_members')).toEqual([])
  })
})

describe('review fixes', () => {
  const failed = (id: number): HistoryEntry => ({ id, botId: 'bot_a', at: NOW - id * 60_000, direction: 'out', destination: 'chat:oc_FIXTURE1', summary: 'Old one', status: 'failed', error: null, messageId: null, title: null, body: 'Old one', color: null })

  it('what 确认发送 shows is what it sends, even if the composer changes behind it', async () => {
    await openBot()
    await waitFor(() => expect((screen.getByTestId('bot-send-dest') as HTMLSelectElement).value).toBe('chat:oc_FIXTURE1'))
    fireEvent.change(textBox(), { target: { value: 'First' } })
    fireEvent.click(screen.getByTestId('bot-send-go'))
    const confirm = await screen.findByTestId('bot-confirm')
    fireEvent.change(textBox(), { target: { value: 'Changed behind it' } })
    expect(within(confirm).getByTestId('bot-preview').textContent).toContain('First')
    handlers.bot_send = () => ({ status: 'sent', messageId: 'om_1', error: null })
    fireEvent.click(within(confirm).getByTestId('bot-confirm-go'))
    await waitFor(() => expect(callsOf('bot_send')).toEqual([{ args: { id: 'bot_a', target: { kind: 'chat', id: 'oc_FIXTURE1' }, message: { kind: 'text', text: 'First' } } }]))
  })

  it('重试 sends the line again marked as a retry (its history line says 重试); a plain send is the owner\'s', async () => {
    await openBot()
    await waitFor(() => expect((screen.getByTestId('bot-send-dest') as HTMLSelectElement).value).toBe('chat:oc_FIXTURE1'))
    handlers.bot_send = () => ({ status: 'failed', messageId: null, error: null })
    handlers.bot_history = () => [{ ...failed(7), summary: 'One', body: 'One' }]
    fireEvent.change(textBox(), { target: { value: 'One' } })
    fireEvent.click(screen.getByTestId('bot-send-go'))
    fireEvent.click(within(await screen.findByTestId('bot-confirm')).getByTestId('bot-confirm-go'))
    fireEvent.click(await screen.findByTestId('bot-history-retry'))
    fireEvent.click(within(await screen.findByTestId('bot-confirm')).getByTestId('bot-confirm-go'))
    await waitFor(() => expect(callsOf('bot_send')).toHaveLength(2))
    const [first, again] = callsOf('bot_send')
    expect(first).not.toHaveProperty('retry')
    expect(again).toEqual({ ...first, retry: true })
  })

  it('确认发送 cannot send while another send is on its way', async () => {
    await openBot()
    await waitFor(() => expect((screen.getByTestId('bot-send-dest') as HTMLSelectElement).value).toBe('chat:oc_FIXTURE1'))
    // One goes out and its line comes back failed: 重试 on it asks with exactly One again.
    handlers.bot_send = () => ({ status: 'failed', messageId: null, error: null })
    handlers.bot_history = () => [{ ...failed(7), summary: 'One', body: 'One' }]
    fireEvent.change(textBox(), { target: { value: 'One' } })
    fireEvent.click(screen.getByTestId('bot-send-go'))
    fireEvent.click(within(await screen.findByTestId('bot-confirm')).getByTestId('bot-confirm-go'))
    await screen.findByTestId('bot-history-retry')
    // Two is on its way when 重试 is pressed: the popup shows One, and its 确认发送 waits.
    let finish: (value: unknown) => void = () => undefined
    handlers.bot_send = () => new Promise((resolve) => { finish = resolve })
    fireEvent.change(textBox(), { target: { value: 'Two' } })
    fireEvent.click(screen.getByTestId('bot-send-go'))
    fireEvent.click(within(await screen.findByTestId('bot-confirm')).getByTestId('bot-confirm-go'))
    await waitFor(() => expect(callsOf('bot_send')).toHaveLength(2))
    fireEvent.click(screen.getByTestId('bot-history-retry'))
    const confirm = await screen.findByTestId('bot-confirm')
    expect(within(confirm).getByTestId('bot-preview').textContent).toContain('One')
    expect((within(confirm).getByTestId('bot-confirm-go') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(confirm).getByTestId('bot-confirm-go'))
    expect(callsOf('bot_send')).toHaveLength(2)
    await act(async () => { finish({ status: 'sent', messageId: 'om_2', error: null }) })
    expect(within(screen.getByTestId('bot-confirm')).getByTestId('bot-preview').textContent).toContain('One')
  })

  it('a link after a cancelled 重试 does not bring the old message back, nor open 确认发送 by itself', async () => {
    resetOpenTargets(); window.location.hash = '#bots'
    handlers.bot_history = () => [failed(5)]
    await openBot()
    fireEvent.click(await screen.findByTestId('bot-history-retry'))
    await waitFor(() => expect((textBox() as HTMLTextAreaElement).value).toBe('Old one'))
    act(() => openTarget({ module: 'bots', bot: 'bot_a', entry: 5, params: {} }, 'ai'))
    await waitFor(() => expect(document.querySelector('[data-focused="true"]')).not.toBeNull())
    expect((textBox() as HTMLTextAreaElement).value).toBe('')
    expect(screen.queryByTestId('bot-confirm')).toBeNull()
  })

  it('a link to a line clears the filters that would hide it', async () => {
    resetOpenTargets(); window.location.hash = '#bots'
    handlers.bot_history = fakeHistory([failed(5)])
    await openBot()
    fireEvent.click(await screen.findByRole('radio', { name: '@ commands' }))
    await waitFor(() => expect(screen.queryAllByTestId('bot-history-row')).toHaveLength(0))
    act(() => openTarget({ module: 'bots', bot: 'bot_a', entry: 5, params: {} }, 'ai'))
    await waitFor(() => expect(document.querySelector('[data-focused="true"]')).not.toBeNull())
  })
})

describe('popups at 728', () => {
  it('no longer keeps the bots\' popups small under 768 px: they fill the screen like every Penguin dialog', () => {
    const botsCss = readFileSync('src/workbench/bots/bots.css', 'utf8')
    const narrow = /@media \(max-width: 767px\) \{([\s\S]*?)\n\}/.exec(botsCss)?.[1] ?? ''
    expect(narrow).not.toMatch(/position:\s*relative/)
    expect(narrow).toMatch(/\.pg-bot-pop-wrap\s*\{[^}]*padding:\s*0/)
  })
})
