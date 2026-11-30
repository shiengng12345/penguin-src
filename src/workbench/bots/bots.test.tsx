import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))

import { dismissNotice, noticesNow } from '../components/page'
import type { BotDetail, BotSummary, Command, CommandDetail, HistoryEntry, Template } from './botsApi'
import { BotsModule } from './BotsModule'
import { fakeHistory } from './fakeHistory'
import { webhookPlatform } from './BotForm'
import { openLink, openTarget, resetOpenTargets } from '../openLink'
import { resetSitesForTests, setSitesForTests } from '../sites/sitesApi'
import { fakeConvert, fakePreview } from '../../test/fakeCardRust'

const AT = Date.UTC(2026, 10, 25, 6, 30)
const APP: BotDetail = { id: 'bot_a', name: 'Duty helper', config: { kind: 'app', platform: 'lark', appId: 'cli_FIXTUREa1b2', appSecret: 'FIXTUREsecret0123', listen: false }, revision: 3, createdAt: AT, updatedAt: AT, lastTest: { at: AT, ok: true, error: null } }
const HOOK: BotDetail = { id: 'bot_w', name: 'Test alerts', config: { kind: 'webhook', url: 'https://open.larksuite.com/open-apis/bot/v2/hook/FIXTURE-token', secret: null, keyword: 'ALERT' }, revision: 1, createdAt: AT, updatedAt: AT, lastTest: null }
const summary = (bot: BotDetail, today: BotSummary['today'] = { sent: 0, failed: 0, unknown: 0 }): BotSummary => ({ id: bot.id, name: bot.name, kind: bot.config.kind, platform: bot.config.kind === 'app' ? bot.config.platform : null, listen: false, revision: bot.revision, lastTest: bot.lastTest, updatedAt: bot.updatedAt, today, lastSent: null })
const CHAT = (n: number) => ({ chatId: `oc_FIXTURE${n}`, name: `Group ${n}`, avatarUrl: null })
const failure = (code: string, en: string) => ({ code, message_zh: en, message_en: en, retryable: false })

type Handler = (args: Record<string, unknown>) => unknown
let handlers: Record<string, Handler>
const callsOf = (cmd: string) => tauri.calls.filter((call) => call.cmd === cmd).map((call) => call.args)

/** The workbench opens on 卡片; a text is written after picking 文字. */
const textBox = (): HTMLElement => {
  if (!screen.queryByTestId('bot-send-text')) fireEvent.click(within(screen.getByTestId('bot-send-kind')).getByRole('radio', { name: 'Text' }))
  return screen.getByTestId('bot-send-text')
}
const toasts = () => noticesNow().map((notice) => notice.text)

// A fixed clock: "today" and the day headings never depend on when the suite runs (2026-11-25 22:30 MYT).
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(AT + 8 * 3_600_000) })
afterEach(() => { vi.useRealTimers() })

beforeEach(() => {
  tauri.calls = []
  dismissNotice()
  handlers = {
    bot_list: () => [summary(APP), summary(HOOK)],
    bot_get: (a) => (a.id === APP.id ? APP : HOOK),
    bot_profile: () => ({ name: 'Duty helper in Lark', avatarUrl: null, openId: 'ou_FIXTURE' }),
    bot_chats: () => ({ items: [CHAT(1)], pageToken: null, hasMore: false }),
    bot_templates_list: () => [],
    bot_history: () => [],
    bot_commands_list: () => [],
    bot_listen_status: () => ({ on: false, state: 'off', since: null, error: null, gaps: [] }),
    grafana_push_rules_list: () => [],
    bot_chat_members: () => ({ items: [], pageToken: null, hasMore: false }),
    bot_card_starters: () => [],
    bot_card_preview: (a) => { const args = a.args as { doc: Record<string, unknown>; values: Record<string, string>; botId?: string }; return fakePreview(args, args.botId === 'bot_w' ? { keyword: 'ALERT' } : {}) },
    bot_card_convert: (a) => fakeConvert(a as { message: Record<string, unknown> }),
  }
  tauri.answer = (cmd, args) => handlers[cmd]?.(args)
})

/** The home list first (nothing opens by itself), then the bot's card. */
async function openModule(bot = 'bot_a'): Promise<void> {
  render(<BotsModule active />)
  fireEvent.click(await screen.findByTestId(`bots-card-${bot}`))
  await screen.findByTestId('bot-head')
}

/** Back to the home list, and another bot's card. */
async function switchTo(bot: string): Promise<void> {
  fireEvent.click(screen.getByTestId('bot-back'))
  fireEvent.click(await screen.findByTestId(`bots-card-${bot}`))
  await waitFor(() => expect(screen.getByTestId('bot-head').textContent).toContain(bot === 'bot_w' ? 'Test alerts' : 'Duty helper'))
}

/** 预览并发送… then 确认发送: every send asks first. */
async function confirmSend(): Promise<void> {
  fireEvent.click(screen.getByTestId('bot-send-go'))
  fireEvent.click(within(await screen.findByTestId('bot-confirm')).getByTestId('bot-confirm-go'))
}

/** The card's title, typed in 属性 after picking the header on the canvas. */
function cardTitle(value: string): void {
  fireEvent.click(screen.getByTestId('card-header'))
  fireEvent.change(screen.getByTestId('card-title'), { target: { value } })
}
/** 预览并发送 once Rust's (fake) preview of the card as it stands has come back. */
const sendReady = async (): Promise<void> => { await waitFor(() => expect((screen.getByTestId('bot-send-go') as HTMLButtonElement).disabled).toBe(false)) }

/** 凭据 is a centred popup now (it was the 概要 tab). */
async function openCreds(): Promise<HTMLElement> {
  fireEvent.click(screen.getByTestId('bot-open-creds'))
  return screen.findByTestId('bot-credentials')
}

describe('the bot list', () => {
  it('shows each bot as a card with its kind and status, opens the one picked, and its credentials in full in a centred popup', async () => {
    render(<BotsModule active />)
    const app = await screen.findByTestId('bots-card-bot_a')
    expect(app.textContent).toContain('App bot · Lark')
    expect(app.textContent).toContain('Connection works')
    expect(screen.getByTestId('bots-card-bot_w').textContent).toContain('Group bot')
    expect(screen.getByTestId('bots-card-bot_w').textContent).toContain('Not tested yet')
    fireEvent.click(app)
    await screen.findByTestId('bot-head')
    expect(screen.getByTestId('bot-head').textContent).toContain('App bot · Lark')
    let creds = await openCreds()
    expect(screen.getByTestId('bot-app-secret-value').textContent).toContain('FIXTUREsecret0123')
    expect((await screen.findByTestId('bot-lark-name')).textContent).toContain('Duty helper in Lark')
    fireEvent.click(within(creds).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByTestId('bot-credentials')).toBeNull())

    await switchTo('bot_w')
    creds = await openCreds()
    expect(within(creds).getByTestId('bot-url-value').textContent).toContain('hook/FIXTURE-token')
    expect(within(creds).getByTestId('bot-keyword-value').textContent).toContain('ALERT')
    // 签名密钥 and 关键词 each say what they are; an empty one says 没设.
    expect(within(creds).getByTestId('bot-secret-value').textContent).toBe('Not set')
    expect(creds.textContent).toContain('signature verification on')
    expect(creds.textContent).toContain('Lark only takes messages that contain it')
    expect(within(creds).getByTestId('bot-own-group').textContent).toContain('one group it was made in')
    expect(callsOf('bot_get')).toEqual([{ id: 'bot_a' }, { id: 'bot_w' }])
  })

  it('tests the connection and says what came back, in the popup', async () => {
    await openModule()
    const creds = await openCreds()
    handlers.bot_test = () => ({ status: 'failed', checked: 'credentials', profile: null, error: failure('CREDENTIALS_REJECTED', 'Lark refused the App ID or Secret') })
    fireEvent.click(within(creds).getByTestId('bot-test'))
    await waitFor(() => expect(within(creds).getByTestId('bot-probe').textContent).toContain('Lark refused the App ID or Secret'))
    expect(callsOf('bot_test')).toEqual([{ id: 'bot_a' }])
    handlers.bot_test = () => ({ status: 'ok', checked: 'credentials', profile: null, error: null })
    fireEvent.click(within(creds).getByTestId('bot-test'))
    await waitFor(() => expect(within(creds).getByTestId('bot-probe').textContent).toContain('Connection works'))
  })

  it('pages through the chats an app bot is in, and refreshes from the start', async () => {
    handlers.bot_chats = (a) => (a.pageToken === 'p2' ? { items: [CHAT(2)], pageToken: null, hasMore: false } : { items: [CHAT(1)], pageToken: 'p2', hasMore: true })
    await openModule()
    // The home card read the first page too: count the bot page's reads only.
    const opened = tauri.calls.map((call) => call.cmd).lastIndexOf('bot_get')
    tauri.calls = tauri.calls.filter((call, at) => call.cmd !== 'bot_chats' || at > opened)
    const creds = await openCreds()
    await within(creds).findByText('Group 1')
    fireEvent.click(within(creds).getByTestId('bot-chats-more'))
    await within(creds).findByText('Group 2')
    expect(screen.getAllByTestId('bot-chat')).toHaveLength(2)
    expect(screen.queryByTestId('bot-chats-more')).toBeNull()
    expect(callsOf('bot_chats')).toEqual([{ id: 'bot_a' }, { id: 'bot_a', pageToken: 'p2' }])
    fireEvent.click(screen.getByTestId('bot-chats-refresh'))
    await waitFor(() => expect(callsOf('bot_chats')).toHaveLength(3))
    expect(callsOf('bot_chats')[2]).toEqual({ id: 'bot_a', fresh: true })
  })

  it('every popup is centred and scales in: nothing slides from the side', async () => {
    handlers.bot_commands_list = () => []
    await openModule()
    const centred = (testId: string): void => {
      const wrap = screen.getByTestId(testId)
      expect(wrap.className).toContain('pg-bot-pop-wrap')
      expect(wrap.querySelector('[role="dialog"]')!.className).toContain('pg-bot-pop')
      expect(document.querySelector('.pg-drawer-in, [class*="right-0"]')).toBeNull()
    }
    await openCreds(); centred('bot-credentials')
    fireEvent.click(screen.getByTestId('bot-edit')); centred('bot-drawer')
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByTestId('bot-tab-commands'))
    fireEvent.click(await screen.findByTestId('cmd-add')); centred('cmd-drawer')
    fireEvent.click(within(screen.getByTestId('cmd-drawer')).getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByTestId('bot-tab-feed'))
    fireEvent.change(textBox(), { target: { value: 'x' } })
    fireEvent.click(screen.getByTestId('bot-send-go')); centred('bot-confirm')
    fireEvent.click(screen.getByTestId('bot-confirm-back'))
    fireEvent.click(screen.getByTestId('bot-back'))
    fireEvent.click(await screen.findByTestId('bots-add')); centred('bot-drawer')
  })
})

describe('webhookPlatform: the backend\'s address rule', () => {
  it('takes exactly a Lark or Feishu group bot address and nothing else', () => {
    expect(webhookPlatform('https://open.larksuite.com/open-apis/bot/v2/hook/FIXTURE-0a1b')).toBe('lark')
    expect(webhookPlatform('  https://open.feishu.cn/open-apis/bot/v2/hook/FIXTURE_9z8y  ')).toBe('feishu')
    for (const bad of [
      'http://open.larksuite.com/open-apis/bot/v2/hook/FIXTURE-0a1b',
      'https://open.larksuite.com.evil.example/open-apis/bot/v2/hook/FIXTURE-0a1b',
      'https://open.larksuite.com:8443/open-apis/bot/v2/hook/FIXTURE-0a1b',
      'https://user@open.larksuite.com/open-apis/bot/v2/hook/FIXTURE-0a1b',
      'https://open.larksuite.com/open-apis/bot/v2/hook/FIXTURE-0a1b?x=1',
      'https://open.larksuite.com/open-apis/bot/v2/hook/FIXTURE-0a1b#x',
      'https://open.larksuite.com/open-apis/bot/v2/hook/FIXTURE-0a1b/',
      'https://open.larksuite.com/open-apis/bot/v2/hook/short',
      'https://open.larksuite.com/open-apis/bot/v1/hook/FIXTURE-0a1b',
      'https://example.com/hook/123',
      'not a url',
    ]) expect(webhookPlatform(bad)).toBeNull()
  })
})

describe('adding and changing a bot', () => {
  it('adds a webhook bot in three steps: the kind, the checked address, then a real test message', async () => {
    handlers.bot_list = () => []
    render(<BotsModule active />)
    fireEvent.click(await screen.findByTestId('bots-add-first'))
    const popup = screen.getByTestId('bot-drawer')
    expect(within(popup).getByTestId('bot-form-step-1')).toBeTruthy()
    expect(popup.querySelectorAll('input')).toHaveLength(0)
    fireEvent.click(within(popup).getByTestId('bot-kind-webhook'))
    const inputs = [...popup.querySelectorAll('input')]
    expect(inputs.map((input) => input.value)).toEqual(['', '', '', ''])
    expect(inputs.some((input) => input.hasAttribute('placeholder'))).toBe(false)
    const save = within(popup).getByTestId('bot-save') as HTMLButtonElement
    expect(save.disabled).toBe(true)
    // A wrong address: said in plain words once it is pasted or left, and the box shakes.
    fireEvent.change(within(popup).getByTestId('bot-url'), { target: { value: 'https://example.com/hook/123' } })
    expect(within(popup).queryByTestId('bot-url-error')).toBeNull()
    fireEvent.blur(within(popup).getByTestId('bot-url'))
    expect(within(popup).getByTestId('bot-url-error').textContent).toContain('not a Lark group bot address')
    expect(within(popup).getByTestId('bot-url').parentElement!.dataset.v).toBe('bad')
    fireEvent.change(within(popup).getByTestId('bot-url'), { target: { value: 'https://open.feishu.cn/open-apis/bot/v2/hook/FIXTURE-0a1b' } })
    expect(within(popup).queryByTestId('bot-url-error')).toBeNull()
    expect(within(popup).getByTestId('bot-url').parentElement!.dataset.v).toBe('good')
    expect(within(popup).getByTestId('bot-url-ok').textContent).toBe('Feishu ✓')
    expect(save.disabled).toBe(true)
    fireEvent.change(within(popup).getByTestId('bot-name'), { target: { value: 'Release news' } })
    expect(save.disabled).toBe(false)
    // 安全设定 folds away; its fields say what they are.
    expect(within(popup).getByTestId('bot-security').getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(within(popup).getByTestId('bot-security'))
    expect(popup.textContent).toContain('signature verification on')
    fireEvent.change(within(popup).getByTestId('bot-keyword'), { target: { value: 'ALERT' } })
    handlers.bot_create = (a) => ({ ...HOOK, id: 'bot_new', name: 'Release news', config: (a.draft as { config: BotDetail['config'] }).config })
    handlers.bot_test_send = () => ({ status: 'sent', messageId: 'om_t', error: null })
    fireEvent.click(save)
    const test = await within(popup).findByTestId('bot-form-test')
    await waitFor(() => expect(test.dataset.s).toBe('ok'))
    expect(callsOf('bot_create')).toEqual([{ draft: { name: 'Release news', config: { kind: 'webhook', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/FIXTURE-0a1b', secret: null, keyword: 'ALERT' } } }])
    // The same real test message 「发一条测试消息」 sends, carrying the keyword Lark checks for.
    expect(callsOf('bot_test_send')).toEqual([{ id: 'bot_new', text: 'Test message from Penguin · ALERT' }])
    expect(within(popup).getByTestId('bot-form-card').textContent).toBe('Test message from Penguin · ALERT')
    expect(test.textContent).toContain('It arrived')
    fireEvent.click(within(popup).getByTestId('bot-form-done'))
    await waitFor(() => expect(screen.queryByTestId('bot-drawer')).toBeNull())
  })

  it('a failed test says Lark\'s reason; 回去改 changes the same bot, 先存起来 keeps it', async () => {
    render(<BotsModule active />)
    fireEvent.click(await screen.findByTestId('bots-add'))
    const popup = screen.getByTestId('bot-drawer')
    fireEvent.click(within(popup).getByTestId('bot-kind-webhook'))
    fireEvent.change(within(popup).getByTestId('bot-url'), { target: { value: 'https://open.larksuite.com/open-apis/bot/v2/hook/FIXTURE-0a1b' } })
    fireEvent.change(within(popup).getByTestId('bot-name'), { target: { value: 'Pay group' } })
    handlers.bot_create = () => ({ ...HOOK, id: 'bot_new', name: 'Pay group', revision: 1 })
    handlers.bot_test_send = () => ({ status: 'failed', messageId: null, error: failure('SIGN_MISMATCH', 'Lark says the signature is wrong (19021)') })
    fireEvent.click(within(popup).getByTestId('bot-save'))
    await waitFor(() => expect(within(popup).getByTestId('bot-form-test').dataset.s).toBe('fail'))
    expect(within(popup).getByTestId('bot-form-test').textContent).toContain('Lark says the signature is wrong (19021)')
    expect(within(popup).getByTestId('bot-form-done').textContent).toBe('Keep it for now')
    fireEvent.click(within(popup).getByTestId('bot-form-fix'))
    expect((within(popup).getByTestId('bot-url') as HTMLInputElement).value).toBe('https://open.larksuite.com/open-apis/bot/v2/hook/FIXTURE-0a1b')
    fireEvent.click(within(popup).getByTestId('bot-security'))
    fireEvent.change(within(popup).getByTestId('bot-secret'), { target: { value: 'FIXTUREsign' } })
    handlers.bot_update = (a) => ({ ...HOOK, id: 'bot_new', name: 'Pay group', revision: 2, config: (a.draft as { config: BotDetail['config'] }).config })
    fireEvent.click(within(popup).getByTestId('bot-save'))
    await waitFor(() => expect(callsOf('bot_update')).toHaveLength(1))
    expect(callsOf('bot_create')).toHaveLength(1)
    expect(callsOf('bot_update')[0]).toEqual({ id: 'bot_new', revision: 1, draft: { name: 'Pay group', config: { kind: 'webhook', url: 'https://open.larksuite.com/open-apis/bot/v2/hook/FIXTURE-0a1b', secret: 'FIXTUREsign', keyword: null } } })
    await waitFor(() => expect(within(popup).getByTestId('bot-form-test').dataset.s).toBe('fail'))
    fireEvent.click(within(popup).getByTestId('bot-form-done'))
    await waitFor(() => expect(screen.queryByTestId('bot-drawer')).toBeNull())
  })

  it('adds an app bot on Feishu (going back to switch the kind), shows the backend\'s refusal, then tests its credentials', async () => {
    render(<BotsModule active />)
    fireEvent.click(await screen.findByTestId('bots-add'))
    const popup = screen.getByTestId('bot-drawer')
    fireEvent.click(within(popup).getByTestId('bot-kind-webhook'))
    fireEvent.click(within(popup).getByTestId('bot-form-back'))
    fireEvent.click(within(popup).getByTestId('bot-kind-app'))
    expect([...popup.querySelectorAll('input[type="text"]')].map((input) => (input as HTMLInputElement).value)).toEqual(['', '', ''])
    expect(within(popup).getAllByRole('radio').filter((radio) => (radio as HTMLInputElement).checked)).toHaveLength(0)
    expect(popup.textContent).toContain('Bot capability')
    fireEvent.change(within(popup).getByTestId('bot-name'), { target: { value: 'On-call' } })
    fireEvent.click(within(popup).getByTestId('bot-save'))
    expect(within(popup).getByRole('alert').textContent).toBe('Pick Lark or Feishu')
    fireEvent.click(within(popup).getByLabelText('Feishu'))
    fireEvent.change(within(popup).getByTestId('bot-app-id'), { target: { value: 'cli_FIXTURE9' } })
    handlers.bot_create = () => { throw failure('INVALID_ARGS', 'Enter the App Secret') }
    fireEvent.click(within(popup).getByTestId('bot-save'))
    await within(popup).findByText('Enter the App Secret')
    fireEvent.change(within(popup).getByTestId('bot-app-secret'), { target: { value: 'FIXTUREs' } })
    handlers.bot_create = () => ({ ...APP, id: 'bot_n', name: 'On-call' })
    handlers.bot_test = () => ({ status: 'ok', checked: 'credentials', profile: { name: 'On-call in Feishu', avatarUrl: null, openId: null }, error: null })
    fireEvent.click(within(popup).getByTestId('bot-save'))
    await waitFor(() => expect(within(popup).getByTestId('bot-form-test').dataset.s).toBe('ok'))
    expect(callsOf('bot_create')[1]).toEqual({ draft: { name: 'On-call', config: { kind: 'app', platform: 'feishu', appId: 'cli_FIXTURE9', appSecret: 'FIXTUREs', listen: false } } })
    expect(callsOf('bot_test')).toEqual([{ id: 'bot_n' }])
    expect(callsOf('bot_test_send')).toEqual([])
    expect(within(popup).getByTestId('bot-form-test').textContent).toContain('On-call in Feishu')
  })

  it('edits with the saved values and the revision it read; a stale revision says what to do', async () => {
    await openModule()
    await openCreds()
    fireEvent.click(screen.getByTestId('bot-edit'))
    const popup = screen.getByTestId('bot-drawer')
    expect(within(popup).queryByTestId('bot-kind-app')).toBeNull()
    expect(within(popup).queryByTestId('bot-form-back')).toBeNull()
    expect((within(popup).getByTestId('bot-app-secret') as HTMLInputElement).value).toBe('FIXTUREsecret0123')
    expect((within(popup).getByLabelText('Lark (international)') as HTMLInputElement).checked).toBe(true)
    fireEvent.change(within(popup).getByTestId('bot-name'), { target: { value: 'Duty bot' } })
    handlers.bot_update = () => { throw failure('CONFLICT', 'changed elsewhere') }
    fireEvent.click(within(popup).getByTestId('bot-save'))
    await within(popup).findByText(/was just changed somewhere else/)
    expect(callsOf('bot_update')).toEqual([{ id: 'bot_a', revision: 3, draft: { name: 'Duty bot', config: { kind: 'app', platform: 'lark', appId: 'cli_FIXTUREa1b2', appSecret: 'FIXTUREsecret0123', listen: false } } }])
    expect(callsOf('bot_test')).toEqual([])
  })

  it('deletes only after the confirmation, with the revision, and says Lark is untouched', async () => {
    await openModule()
    await openCreds()
    fireEvent.click(screen.getByTestId('bot-delete'))
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('Nothing changes in Lark')
    expect(callsOf('bot_delete')).toEqual([])
    handlers.bot_delete = () => null
    handlers.bot_list = () => [summary(HOOK)]
    fireEvent.click(within(dialog).getByTestId('bot-delete-go'))
    await waitFor(() => expect(callsOf('bot_delete')).toEqual([{ id: 'bot_a', revision: 3 }]))
    await waitFor(() => expect(screen.getByTestId('bots-home')).toBeTruthy())
    expect(screen.queryByTestId('bots-card-bot_a')).toBeNull()
    expect(toasts()).toContain('Deleted Duty helper')
  })
})

describe('sending', () => {
  async function openSend(bot = 'bot_a'): Promise<void> {
    await openModule(bot)
    await screen.findByTestId('bot-send')
  }

  it('sends text to a chat with the exact arguments; the button says where to, and the card lands on the rail', async () => {
    await openSend()
    await within(screen.getByTestId('bot-send')).findByRole('option', { name: 'Group 1' })
    await waitFor(() => expect((screen.getByTestId('bot-send-dest') as HTMLSelectElement).value).toBe('chat:oc_FIXTURE1'))
    expect(screen.getByTestId('bot-send-go').textContent).toBe('Preview and send…')
    expect(screen.getByTestId('bot-head-to').textContent).toBe('Group 1')
    fireEvent.change(textBox(), { target: { value: 'Deploy at 22:00' } })
    handlers.bot_send = () => ({ status: 'sent', messageId: 'om_1', error: null })
    handlers.bot_history = () => [{ id: 7, botId: 'bot_a', at: Date.now(), direction: 'out', destination: 'chat:oc_FIXTURE1', summary: 'Deploy at 22:00', status: 'sent', error: null, messageId: 'om_1', title: null, body: 'Deploy at 22:00', color: null }]
    handlers.bot_list = () => [summary(APP, { sent: 1, failed: 0, unknown: 0 }), summary(HOOK)]
    await confirmSend()
    await waitFor(() => expect(toasts()).toContain('Sent'))
    expect(callsOf('bot_send')).toEqual([{ args: { id: 'bot_a', target: { kind: 'chat', id: 'oc_FIXTURE1' }, message: { kind: 'text', text: 'Deploy at 22:00' } } }])
    const row = await screen.findByTestId('bot-history-row')
    expect(row.hasAttribute('data-landed')).toBe(true)
    expect(row.textContent).toContain('Delivered')
    expect(screen.queryByTestId('bot-draft')).toBeNull()
    expect((textBox() as HTMLTextAreaElement).value).toBe('')
    // Today's count is Rust's (bot_list), read again after the send.
    await waitFor(() => expect(screen.getByTestId('bot-tally').textContent).toBe('1'))
  })

  it('sends a builder card to a person, its colour and buttons as drawn in the preview on the rail', async () => {
    await openSend()
    fireEvent.change(screen.getByTestId('bot-send-dest'), { target: { value: 'user' } })
    fireEvent.change(screen.getByTestId('bot-send-open-id'), { target: { value: 'ou_FIXTURE7' } })
    cardTitle('Release done')
    fireEvent.click(within(screen.getByTestId('card-header-color')).getByRole('radio', { name: 'Green' }))
    // The palette's keyboard fallback: pressing a block adds it (after the picked one); it is picked for 属性.
    fireEvent.click(screen.getByTestId('card-add-markdown'))
    fireEvent.change(screen.getByTestId('card-text'), { target: { value: 'All green.' } })
    fireEvent.click(screen.getByTestId('card-add-buttons'))
    fireEvent.change(screen.getByLabelText('Button 1 text'), { target: { value: 'Open' } })
    fireEvent.change(screen.getByLabelText('Button 1 link'), { target: { value: 'https://jenkins.example.invalid/job/1' } })
    const draft = screen.getByTestId('bot-draft')
    expect(draft.dataset.state).toBe('draft')
    expect(draft.textContent).toContain('Preview, not sent yet')
    const preview = within(draft).getByTestId('bot-preview')
    expect(preview.textContent).toContain('Release done')
    expect(preview.textContent).toContain('All green.')
    expect(preview.querySelector('[data-color="green"]')).not.toBeNull()
    expect(screen.getByTestId('card-canvas').textContent).toContain('Open')
    handlers.bot_send = () => ({ status: 'sent', messageId: 'om_2', error: null })
    await sendReady()
    await confirmSend()
    await waitFor(() => expect(callsOf('bot_send')).toHaveLength(1))
    const sent = callsOf('bot_send')[0] as { args: { id: string; target: unknown; message: { kind: string; values: unknown; doc: { header: unknown; blocks: Array<Record<string, unknown>> } } } }
    expect(sent.args.target).toEqual({ kind: 'user', id: 'ou_FIXTURE7' })
    expect(sent.args.message.kind).toBe('blocks')
    expect(sent.args.message.doc.header).toEqual({ title: 'Release done', subtitle: '', color: 'green', tags: [] })
    expect(sent.args.message.doc.blocks.map(({ id: _id, ...rest }) => rest)).toEqual([
      { type: 'markdown', text: 'All green.', align: 'left' },
      { type: 'buttons', buttons: [{ text: 'Open', url: 'https://jenkins.example.invalid/job/1', style: 'primary' }] },
    ])
  })

  it('the preview card comes while typing and goes when the box is empty', async () => {
    await openSend('bot_w')
    expect(screen.queryByTestId('bot-draft')).toBeNull()
    fireEvent.change(textBox(), { target: { value: 'ALERT disk' } })
    expect(within(screen.getByTestId('bot-draft')).getByTestId('bot-preview').textContent).toBe('ALERT disk')
    fireEvent.change(textBox(), { target: { value: '' } })
    expect(screen.queryByTestId('bot-draft')).toBeNull()
  })

  it('a webhook with a keyword warns and waits until the message carries it; it goes to its own group', async () => {
    await openSend('bot_w')
    expect(screen.getByTestId('bot-send-own-group').textContent).toBe('Its own group')
    expect(screen.getByTestId('bot-head-to').textContent).toBe('Its own group')
    fireEvent.change(textBox(), { target: { value: 'Disk is full' } })
    expect(screen.getByRole('alert').textContent).toContain('“ALERT”')
    expect((screen.getByTestId('bot-send-go') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(textBox(), { target: { value: 'ALERT disk is full' } })
    expect(screen.queryByRole('alert')).toBeNull()
    handlers.bot_send = () => ({ status: 'unknown', messageId: null, error: null })
    await confirmSend()
    expect((await screen.findByTestId('bot-send-unknown')).textContent).toContain('will not send it again')
    expect(callsOf('bot_send')).toEqual([{ args: { id: 'bot_w', message: { kind: 'text', text: 'ALERT disk is full' } } }])
  })

  it('a send that could not go shakes the card red with the backend\'s words, keeps them, and 重试 sends again', async () => {
    await openSend('bot_w')
    cardTitle('ALERT')
    handlers.bot_send = () => { throw failure('RATE_LIMITED', 'Too many messages; wait a minute') }
    await sendReady()
    await confirmSend()
    await screen.findByText('Not delivered. Too many messages; wait a minute')
    const draft = screen.getByTestId('bot-draft')
    expect(draft.dataset.state).toBe('fail')
    expect(draft.hasAttribute('data-shake')).toBe(true)
    expect((screen.getByTestId('card-title') as HTMLInputElement).value).toBe('ALERT')
    handlers.bot_send = () => ({ status: 'sent', messageId: 'om_3', error: null })
    // 重试 asks again: the same card in 确认发送 (once Rust has compiled it again), sent only on its 确认发送.
    fireEvent.click(within(draft).getByRole('button', { name: 'Retry' }))
    fireEvent.click(within(await screen.findByTestId('bot-confirm')).getByTestId('bot-confirm-go'))
    await waitFor(() => expect(callsOf('bot_send')).toHaveLength(2))
    expect(callsOf('bot_send')[1]!.args).toEqual(callsOf('bot_send')[0]!.args)
  })

  it('saves a card as a blocks template; an old card template opens converted to blocks; 模板 uses and deletes', async () => {
    const saved: Template = { id: 'tpl_1', name: 'Notice', kind: 'card', body: { title: 'QAT release', color: 'orange', body: 'Five minutes down.', buttons: [] }, createdAt: AT, updatedAt: AT }
    await openSend()
    cardTitle('Mine')
    fireEvent.click(screen.getByTestId('bot-template-save'))
    fireEvent.change(screen.getByTestId('bot-template-name'), { target: { value: 'My card' } })
    handlers.bot_template_save = () => saved
    handlers.bot_templates_list = () => [saved]
    fireEvent.click(screen.getByTestId('bot-template-save-go'))
    await waitFor(() => expect(callsOf('bot_template_save')).toEqual([{ template: { name: 'My card', kind: 'blocks', body: { doc: { header: { title: 'Mine', subtitle: '', color: 'blue', tags: [] }, blocks: [], wide: true, atAll: false }, examples: {} } } }]))
    // In the workbench: 用模板. The old card comes back as blocks (Rust converts it).
    fireEvent.change(await screen.findByRole('combobox', { name: 'Use a template' }), { target: { value: 'tpl_1' } })
    await waitFor(() => expect(within(screen.getByTestId('card-header')).getByText('QAT release')).toBeTruthy())
    expect(callsOf('bot_card_convert')).toEqual([{ message: { kind: 'card', title: 'QAT release', color: 'orange', body: 'Five minutes down.', buttons: [] } }])
    expect(screen.getByTestId('card-canvas').textContent).toContain('Five minutes down.')
    expect(screen.getByTestId('card-header').querySelector('[data-color="orange"]')).not.toBeNull()
    // In 模板: its card, 用这个 back in the workbench, and 删除.
    fireEvent.click(screen.getByTestId('bot-tab-templates'))
    const tab = await screen.findByTestId('bot-template')
    expect(within(tab).getByTestId('bot-preview').textContent).toContain('QAT release')
    cardTitle('Edited')
    fireEvent.click(within(tab).getByRole('button', { name: 'Use template Notice' }))
    await waitFor(() => expect(screen.getByTestId('card-header').textContent).toContain('QAT release'))
    expect(screen.getByTestId('bot-tab-feed').getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByTestId('bot-tab-templates'))
    fireEvent.click(await screen.findByRole('button', { name: 'Delete template Notice' }))
    handlers.bot_template_delete = () => null
    handlers.bot_templates_list = () => []
    fireEvent.click(screen.getByTestId('bot-template-delete-go'))
    await waitFor(() => expect(callsOf('bot_template_delete')).toEqual([{ id: 'tpl_1' }]))
    await waitFor(() => expect(screen.queryByTestId('bot-template')).toBeNull())
  })
})

describe('the timeline (动态)', () => {
  const row = (id: number, status: HistoryEntry['status'], extra: Partial<HistoryEntry> = {}): HistoryEntry => ({ id, botId: 'bot_a', at: AT - id * 60_000, direction: 'out', destination: 'chat:oc_FIXTURE1', summary: `Message ${id}`, status, error: status === 'failed' ? failure('LARK_ERROR', 'Lark said no') : null, messageId: null, ...extra })

  it('draws each send as its card, newest at the top; older lines fall back to their summary', async () => {
    handlers.bot_history = () => [
      row(3, 'sent', { title: 'Release done', body: 'All green.', color: 'green' }),
      row(2, 'failed', { title: null, body: 'Deploy at 22:00', color: null }),
      row(1, 'sent', { summary: '卡片 · Old card' }),
    ]
    await openModule()
    const rows = await screen.findAllByTestId('bot-history-row')
    expect(rows.map((r) => Number(r.dataset.status === 'failed'))).toEqual([0, 1, 0])
    expect(rows[2]!.querySelector('h4')!.textContent).toBe('Old card')
    expect(rows[1]!.querySelector('h4')).toBeNull()
    expect(rows[1]!.textContent).toContain('Deploy at 22:00')
    expect(rows[1]!.textContent).toContain('Not delivered. Lark said no')
    expect(within(rows[1]!).getByRole('button', { name: 'Check credentials' })).toBeTruthy()
    expect(rows[0]!.querySelector('h4[data-color="green"]')!.textContent).toBe('Release done')
    expect(rows[0]!.textContent).toContain('Delivered')
    expect(rows[0]!.textContent).toContain('To Group 1')
    // 重试 on a line Penguin no longer has exactly puts it back in the box to send again.
    fireEvent.click(within(rows[1]!).getByTestId('bot-history-retry'))
    await waitFor(() => expect((textBox() as HTMLTextAreaElement).value).toBe('Deploy at 22:00'))
    expect(callsOf('bot_send')).toEqual([])
    fireEvent.click(within(rows[1]!).getByRole('button', { name: 'Check credentials' }))
    expect(await screen.findByTestId('bot-credentials')).toBeTruthy()
  })

  it('loads older ones before the last shown, at the bottom', async () => {
    const first = Array.from({ length: 50 }, (_, i) => row(100 - i, i === 0 ? 'unknown' : i === 1 ? 'failed' : 'sent'))
    handlers.bot_history = (a) => ((a.args as { before?: number }).before === 51 ? [row(50, 'sent')] : first)
    await openModule()
    const rows = await screen.findAllByTestId('bot-history-row')
    expect(rows).toHaveLength(50)
    expect(rows[0]!.textContent).toContain('Result unknown')
    expect(rows[1]!.textContent).toContain('Lark said no')
    expect(screen.getByRole('radio', { name: 'Sent out' })).toBeTruthy()
    fireEvent.click(screen.getByTestId('bot-history-more'))
    await waitFor(() => expect(screen.getAllByTestId('bot-history-row')).toHaveLength(51))
    expect(screen.getAllByTestId('bot-history-row')[50]!.textContent).toContain('Message 50')
    expect(callsOf('bot_history')).toEqual([{ args: { id: 'bot_a', limit: 50 } }, { args: { id: 'bot_a', limit: 50, before: 51 } }])
    expect(screen.queryByTestId('bot-history-more')).toBeNull()
    await act(async () => undefined)
  })
})

describe('inbound history', () => {
  const at = (minutes: number): number => AT - minutes * 60_000
  const ROWS: HistoryEntry[] = [
    { id: 9, botId: 'bot_a', at: at(1), direction: 'in', destination: 'chat:oc_FIXTURE1', summary: 'build pay-qat', status: 'done', error: null, messageId: 'om_9', actor: 'ou_alice',
      steps: [{ step: 'received', at: at(1) }, { step: 'confirm_asked', at: at(1) }, { step: 'replied', at: at(1) }, { step: 'confirm_refused', at: at(1), who: 'ou_bob' }, { step: 'confirmed', at: at(1), who: 'ou_alice' }, { step: 'executed', at: at(1) }, { step: 'replied', at: at(1) }] },
    { id: 8, botId: 'bot_a', at: at(5), direction: 'in', destination: 'chat:oc_FIXTURE1', summary: 'restart wallet', status: 'refused', error: null, messageId: 'om_8', actor: 'ou_carol',
      steps: [{ step: 'received', at: at(5) }, { step: 'refused', at: at(5), note: 'not on the list' }, { step: 'replied', at: at(5) }] },
    { id: 7, botId: 'bot_a', at: at(9), direction: 'out', destination: 'chat:oc_FIXTURE1', summary: 'Card · release', status: 'unknown', error: failure('UNKNOWN_RESULT', 'No answer came'), messageId: null },
    { id: 6, botId: 'bot_a', at: at(60), direction: 'gap', destination: 'listen', summary: 'gap', status: 'closed', error: null, messageId: null,
      steps: [{ step: 'down', at: at(60), note: 'the computer slept' }, { step: 'up', at: at(35) }] },
  ]

  it('shows sends, commands with their steps, refusals and gaps on one rail, and filters them', async () => {
    handlers.bot_history = fakeHistory(ROWS)
    handlers.bot_commands_list = () => [{ id: 'cmd_1', botId: 'bot_a', command: { ...EMPTY, trigger: 'build', op: 'jenkins_build', jobs: ['pay-qat'], chats: [{ chatId: 'oc_FIXTURE1', name: 'Group 1' }], people: [{ openId: 'ou_alice', name: 'Alice' }], enabled: true }, revision: 1, createdAt: AT, updatedAt: AT, writes: true }]
    await openModule()
    const rows = await screen.findAllByTestId('bot-history-row')
    expect(rows.map((r) => r.dataset.direction)).toEqual(['in', 'in', 'out', 'gap'])
    await waitFor(() => expect(rows[0]!.textContent).toContain('Alice in Group 1'))
    expect(within(rows[0]!).getByTestId('bot-history-steps').textContent).toBe('Received → Confirm card sent → Confirmed → Ran → Replied')
    expect(rows[0]!.textContent).toContain('Done')
    expect(within(rows[1]!).getByTestId('bot-history-steps').textContent).toBe('Received → Not allowed (not on the list) → Replied')
    expect(rows[1]!.textContent).toContain('Refused')
    expect(rows[2]!.textContent).toContain('Result unknown')
    expect(rows[2]!.textContent).toContain('No answer came')
    expect(rows[3]!.textContent).toContain('Disconnected')
    expect(rows[3]!.textContent).toContain('(the computer slept)')
    expect(rows[3]!.textContent).toContain('@s in this time were not heard')
    expect(rows[3]!.textContent).toContain('Down 25 min')

    fireEvent.click(screen.getByRole('radio', { name: '@ commands' }))
    await waitFor(() => expect(screen.getAllByTestId('bot-history-row').map((r) => r.dataset.direction)).toEqual(['in', 'in']))
    fireEvent.click(screen.getByRole('radio', { name: /^Needs a look/ }))
    await waitFor(() => expect(screen.getAllByTestId('bot-history-row').map((r) => r.dataset.status)).toEqual(['unknown']))
    fireEvent.click(screen.getByRole('radio', { name: 'Sent out' }))
    await waitFor(() => expect(screen.getAllByTestId('bot-history-row').map((r) => r.dataset.direction)).toEqual(['out']))
    await act(async () => undefined)
  })
})

const EMPTY: Command = { trigger: '', op: 'jenkins_status', jobs: [], params: [], site: null, env: null, apps: [], hours: null, project: null, logstore: null, service: null, minutes: null, people: [], chats: [], enabled: false }

describe('listening for @ commands', () => {
  it('shows the live status and the gaps, and turns listening on with the saved revision', async () => {
    handlers.bot_listen_status = () => ({ on: false, state: 'off', since: null, error: null, gaps: [] })
    await openModule()
    fireEvent.click(screen.getByTestId('bot-tab-commands'))
    const sheet = await screen.findByTestId('bot-listen')
    expect(within(sheet).getByTestId('bot-listen-state').textContent).toContain('Not listening')
    expect(sheet.textContent).toContain('Only while Penguin is open')
    expect(sheet.textContent).toContain('another program using the same app')
    handlers.bot_listen_set = () => ({ ...APP, revision: 4, config: { ...APP.config, listen: true } })
    handlers.bot_get = () => ({ ...APP, revision: 4, config: { ...APP.config, listen: true } })
    handlers.bot_listen_status = () => ({ on: true, state: 'connected', since: AT, error: null, gaps: [
      { id: 6, botId: 'bot_a', at: AT - 3_600_000, direction: 'gap', destination: 'listen', summary: 'gap', status: 'closed', error: null, messageId: null, steps: [{ step: 'down', at: AT - 3_600_000, note: 'the computer slept' }, { step: 'up', at: AT - 1_800_000 }] },
    ] })
    fireEvent.click(within(sheet).getByRole('switch'))
    await waitFor(() => expect(callsOf('bot_listen_set')).toEqual([{ id: 'bot_a', revision: 3, on: true }]))
    await waitFor(() => expect(toasts()).toContain('Listening for @ commands'))
    await waitFor(() => expect(screen.getByTestId('bot-listen-state').textContent).toContain('Connected'))
    expect(screen.getByTestId('bot-listen-state').textContent).toContain('until now')
    expect(screen.getAllByTestId('bot-listen-gap')).toHaveLength(1)
    expect(screen.getByTestId('bot-listen-gap').textContent).toContain('(the computer slept)')
    expect(screen.getByTestId('bot-head-listening').textContent).toContain('Listening for @')
  })

  it('says why it could not start listening (the same app is listened to elsewhere)', async () => {
    handlers.bot_listen_set = () => { throw failure('LISTEN_TAKEN', 'Something already listens for this app') }
    await openModule()
    fireEvent.click(screen.getByTestId('bot-tab-commands'))
    fireEvent.click(within(await screen.findByTestId('bot-listen')).getByRole('switch'))
    await waitFor(() => expect(toasts()).toContain('Something already listens for this app'))
  })

  it('a group bot has no listening and no commands tab', async () => {
    await openModule('bot_w')
    await screen.findByTestId('bot-send-own-group')
    expect(screen.queryByTestId('bot-listen')).toBeNull()
    expect(screen.queryByTestId('bot-tab-commands')).toBeNull()
  })
})

describe('commands', () => {
  const STATUS: CommandDetail = { id: 'cmd_s', botId: 'bot_a', command: { ...EMPTY, trigger: 'status', op: 'jenkins_status', jobs: ['a-qat', 'b-qat'], enabled: true }, revision: 2, createdAt: AT, updatedAt: AT, writes: false }

  async function openCommands(): Promise<void> {
    await openModule()
    fireEvent.click(screen.getByTestId('bot-tab-commands'))
    await screen.findByTestId('bot-commands')
  }

  it('lists each command in plain words and turns one off with its revision', async () => {
    handlers.bot_commands_list = () => [STATUS]
    await openCommands()
    const row = await screen.findByTestId('cmd-row')
    expect(row.textContent).toContain('status <job>')
    expect(row.textContent).toContain('Jenkins build status (a-qat, b-qat)')
    expect(row.textContent).toContain('Anyone · Every group')
    expect(row.textContent).toContain('Read only')
    expect(screen.getByTestId('cmd-not-listening')).toBeTruthy()
    handlers.bot_command_save = (a) => ({ ...STATUS, revision: 3, command: a.command })
    fireEvent.click(within(row).getByRole('switch'))
    await waitFor(() => expect(callsOf('bot_command_save')).toEqual([{ botId: 'bot_a', id: 'cmd_s', revision: 2, command: { ...STATUS.command, enabled: false } }]))
  })

  it('adds a command with exactly what was chosen: the operation, its jobs and parameters, the groups and the people', async () => {
    handlers.bot_commands_list = () => []
    handlers.bot_chat_members = () => ({ items: [{ openId: 'ou_alice', name: 'Alice' }, { openId: 'ou_bob', name: 'Bob' }], pageToken: null, hasMore: false })
    handlers.bot_command_save = (a) => ({ id: 'cmd_new', botId: 'bot_a', command: a.command, revision: 1, createdAt: AT, updatedAt: AT, writes: true })
    await openCommands()
    fireEvent.click(await screen.findByTestId('cmd-add'))
    const drawer = await screen.findByTestId('cmd-drawer')
    expect(within(drawer).getByTestId('cmd-save').hasAttribute('disabled')).toBe(true)
    fireEvent.change(within(drawer).getByTestId('cmd-trigger'), { target: { value: 'build' } })
    fireEvent.change(within(drawer).getByTestId('cmd-op'), { target: { value: 'jenkins_build' } })
    expect(within(drawer).getByTestId('cmd-op-help').textContent).toContain('Asks first')
    expect(within(drawer).queryByTestId('cmd-chat-all')).toBeNull()
    fireEvent.change(within(drawer).getByTestId('cmd-jobs-input'), { target: { value: 'pay-qat' } })
    fireEvent.click(within(drawer).getByTestId('cmd-jobs-add'))
    fireEvent.change(within(drawer).getByTestId('cmd-params-input'), { target: { value: 'BRANCH' } })
    fireEvent.click(within(drawer).getByTestId('cmd-params-add'))
    expect(within(drawer).getByTestId('cmd-missing').textContent).toContain('Pick the groups first')
    fireEvent.click(within(drawer).getByTestId('cmd-chat-oc_FIXTURE1'))
    fireEvent.click(within(drawer).getByRole('radio', { name: 'Only these people' }))
    fireEvent.change(within(drawer).getByTestId('cmd-member-chat'), { target: { value: 'oc_FIXTURE1' } })
    fireEvent.click(await within(drawer).findByTestId('cmd-member-ou_alice'))
    fireEvent.change(within(drawer).getByTestId('cmd-open-id'), { target: { value: 'ou_lead' } })
    fireEvent.click(within(drawer).getByTestId('cmd-open-id-add'))
    fireEvent.click(within(drawer).getByRole('switch', { name: 'On' }))
    fireEvent.click(within(drawer).getByTestId('cmd-save'))
    await waitFor(() => expect(callsOf('bot_command_save')).toEqual([{ botId: 'bot_a', id: null, revision: null, command: {
      ...EMPTY, trigger: 'build', op: 'jenkins_build', jobs: ['pay-qat'], params: ['BRANCH'],
      chats: [{ chatId: 'oc_FIXTURE1', name: 'Group 1' }], people: [{ openId: 'ou_alice', name: 'Alice' }, { openId: 'ou_lead', name: '' }], enabled: true,
    } }]))
    expect(callsOf('bot_chat_members')).toEqual([{ id: 'bot_a', chatId: 'oc_FIXTURE1' }])
    await waitFor(() => expect(screen.queryByTestId('cmd-drawer')).toBeNull())
    expect(toasts()).toContain('Command saved')
  })

  it('offers every configured environment of the site, PROD too, and saves the one picked', async () => {
    const env = (one: string) => ({ env: one, vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null })
    setSitesForTests([{ key: 'CP', environments: [env('QAT'), env('PROD'), env('PRD-SG'), env('LIVE')] }])
    handlers.bot_commands_list = () => []
    handlers.bot_command_save = (a) => ({ id: 'cmd_new', botId: 'bot_a', command: a.command, revision: 1, createdAt: AT, updatedAt: AT, writes: true })
    try {
      await openCommands()
      fireEvent.click(await screen.findByTestId('cmd-add'))
      const drawer = await screen.findByTestId('cmd-drawer')
      fireEvent.change(within(drawer).getByTestId('cmd-trigger'), { target: { value: 'sync' } })
      fireEvent.change(within(drawer).getByTestId('cmd-op'), { target: { value: 'argocd_sync' } })
      fireEvent.change(within(drawer).getByTestId('cmd-site'), { target: { value: 'CP' } })
      const options = [...within(drawer).getByTestId('cmd-env').querySelectorAll('option')].filter((one) => one.value !== '')
      expect(options.map((one) => [one.value, one.textContent, one.disabled])).toEqual([['QAT', 'QAT', false], ['PROD', 'PROD', false], ['PRD-SG', 'PRD-SG', false], ['LIVE', 'LIVE', false]])
      fireEvent.change(within(drawer).getByTestId('cmd-env'), { target: { value: 'PROD' } })
      expect((within(drawer).getByTestId('cmd-env') as HTMLSelectElement).value).toBe('PROD')
      fireEvent.change(within(drawer).getByTestId('cmd-apps-input'), { target: { value: 'wallet' } })
      fireEvent.click(within(drawer).getByTestId('cmd-apps-add'))
      fireEvent.click(within(drawer).getByTestId('cmd-chat-oc_FIXTURE1'))
      fireEvent.click(within(drawer).getByTestId('cmd-save'))
      await waitFor(() => expect(callsOf('bot_command_save')).toEqual([{ botId: 'bot_a', id: null, revision: null, command: {
        ...EMPTY, trigger: 'sync', op: 'argocd_sync', site: 'CP', env: 'PROD', apps: ['wallet'], chats: [{ chatId: 'oc_FIXTURE1', name: 'Group 1' }],
      } }]))
    } finally {
      resetSitesForTests()
    }
  })

  it('edits with the saved revision and deletes with it; a write command shows the cards a group sees', async () => {
    const BUILD: CommandDetail = { id: 'cmd_b', botId: 'bot_a', command: { ...EMPTY, trigger: 'build', op: 'jenkins_build', jobs: ['pay-qat'], chats: [{ chatId: 'oc_FIXTURE1', name: 'Group 1' }], enabled: true }, revision: 5, createdAt: AT, updatedAt: AT, writes: true }
    handlers.bot_commands_list = () => [STATUS, BUILD]
    handlers.bot_command_save = (a) => ({ ...BUILD, revision: 6, command: a.command })
    handlers.bot_command_delete = () => null
    await openCommands()
    const sample = await screen.findByTestId('cmd-sample')
    expect(sample.textContent).toContain('Start the build?')
    expect(sample.textContent).toContain('Confirm')
    expect(sample.textContent).toContain('Build queued · pay-qat')
    expect(sample.textContent).toContain('Open in Jenkins')
    const rows = screen.getAllByTestId('cmd-row')
    expect(rows[1]!.textContent).toContain('Asks first')
    fireEvent.click(within(rows[1]!).getByTestId('cmd-edit'))
    const drawer = await screen.findByTestId('cmd-drawer')
    fireEvent.change(within(drawer).getByTestId('cmd-trigger'), { target: { value: 'deploy' } })
    fireEvent.click(within(drawer).getByTestId('cmd-save'))
    await waitFor(() => expect(callsOf('bot_command_save')).toEqual([{ botId: 'bot_a', id: 'cmd_b', revision: 5, command: { ...BUILD.command, trigger: 'deploy' } }]))
    await waitFor(() => expect(screen.queryByTestId('cmd-drawer')).toBeNull())
    fireEvent.click(within(screen.getAllByTestId('cmd-row')[1]!).getByTestId('cmd-edit'))
    fireEvent.click(await screen.findByTestId('cmd-delete'))
    fireEvent.click(await screen.findByTestId('cmd-delete-confirm'))
    await waitFor(() => expect(callsOf('bot_command_delete')).toEqual([{ id: 'cmd_b', revision: 5 }]))
  })
})

describe('opened from a link (penguin://open/bots)', () => {
  const row = (id: number): HistoryEntry => ({ id, botId: 'bot_w', at: AT - id * 60_000, direction: 'out', destination: 'webhook', summary: `Message ${id}`, status: 'sent', error: null, messageId: null })
  const noSend = (): void => expect(tauri.calls.map((call) => call.cmd).filter((cmd) => /send|delete|save|test/.test(cmd))).toEqual([])
  beforeEach(() => { resetOpenTargets(); window.location.hash = '#bots' })

  it('selects the bot and shows the history line the link names, reading older pages until it is there', async () => {
    const first = Array.from({ length: 50 }, (_, i) => row(100 - i))
    handlers.bot_history = (a) => ((a.args as { before?: number }).before === 51 ? [row(50), row(49)] : first)
    await openModule()
    act(() => openTarget({ module: 'bots', bot: 'bot_w', entry: 49, params: {} }, 'ai'))
    await waitFor(() => expect(document.querySelector('[data-focused="true"]')?.textContent).toContain('Message 49'))
    expect(screen.getByTestId('bot-head').textContent).toContain('Test alerts')
    expect(screen.getByTestId('bot-tab-feed').getAttribute('aria-selected')).toBe('true')
    expect(callsOf('bot_history').filter((call) => (call.args as { id: string }).id === 'bot_w')).toEqual([{ args: { id: 'bot_w', limit: 50 } }, { args: { id: 'bot_w', limit: 50, before: 51 } }])
    expect(toasts()).toContain('AI opened Bots · bot_w')
    noSend()
  })

  it('opens the send studio with the template and its variables filled in, and never sends', async () => {
    const tpl: Template = { id: 'tpl_1', name: 'Notice', kind: 'card', body: { title: '{{env}} release', color: 'orange', body: 'ALERT {{env}} down {{ minutes }} min, {{other}}', buttons: [{ text: 'Open {{env}}', url: 'https://x.example/{{env}}' }] }, createdAt: AT, updatedAt: AT }
    handlers.bot_templates_list = () => [tpl]
    await openModule()
    act(() => { openLink('penguin://open/bots?bot=bot_w&compose=1&template=tpl_1&p.env=QAT&p.minutes=5') })
    // The old card opens as blocks; the link's values fill its variables; one without a value keeps sending locked.
    await waitFor(() => expect((within(screen.getByTestId('card-vars-send')).getByTestId('card-var-env') as HTMLInputElement).value).toBe('QAT'))
    expect((within(screen.getByTestId('card-vars-send')).getByTestId('card-var-minutes') as HTMLInputElement).value).toBe('5')
    expect((within(screen.getByTestId('card-vars-send')).getByTestId('card-var-other') as HTMLInputElement).value).toBe('')
    expect(within(screen.getByTestId('card-vars-send')).getByTestId('card-var-other').getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByTestId('bot-send-prefilled')).toBeTruthy()
    expect((screen.getByTestId('bot-send-go') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(within(screen.getByTestId('card-vars-send')).getByTestId('card-var-other'), { target: { value: 'call ops' } })
    await waitFor(() => expect((screen.getByTestId('bot-send-go') as HTMLButtonElement).disabled).toBe(false))
    noSend()
  })

  it('an unknown bot is said, and nothing changes', async () => {
    await openModule()
    act(() => openTarget({ module: 'bots', bot: 'bot_gone', params: {} }))
    await waitFor(() => expect(toasts().some((text) => text.includes('bot_gone'))).toBe(true))
    expect(screen.getByTestId('bot-head').textContent).toContain('Duty helper')
    noSend()
  })
})
