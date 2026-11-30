import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))

import { dismissNotice } from '../../components/page'
import { fakeConvert, fakePreview, type FakeOptions } from '../../../test/fakeCardRust'
import type { BotDetail, BotSummary, Template } from '../botsApi'
import { BotsModule } from '../BotsModule'

const AT = Date.UTC(2026, 10, 29, 6, 30)
const APP: BotDetail = { id: 'bot_a', name: 'Duty helper', config: { kind: 'app', platform: 'lark', appId: 'cli_FIXTUREa1b2', appSecret: 'FIXTUREsecret0123', listen: false }, revision: 1, createdAt: AT, updatedAt: AT, lastTest: null }
const summary: BotSummary = { id: APP.id, name: APP.name, kind: 'app', platform: 'lark', listen: false, revision: 1, lastTest: null, updatedAt: AT, today: { sent: 0, failed: 0, unknown: 0 }, lastSent: null }
const STARTER: Template = { id: 'starter_release', name: 'Release', kind: 'blocks', createdAt: 0, updatedAt: 0, body: {
  doc: { header: { title: 'Release {{service}}', subtitle: '', color: 'green', tags: [] }, blocks: [{ type: 'markdown', id: 'r1', text: '{{service}} is out', align: 'left' }, { type: 'divider', id: 'r2' }], wide: true, atAll: false },
  examples: { service: 'order-service' },
} }

let handlers: Record<string, (args: Record<string, unknown>) => unknown>
let fake: FakeOptions
const callsOf = (cmd: string) => tauri.calls.filter((call) => call.cmd === cmd).map((call) => call.args)
const types = (): string[] => screen.getAllByTestId('card-block').map((el) => `${el.dataset.type}`)
const go = (): HTMLButtonElement => screen.getByTestId('bot-send-go') as HTMLButtonElement

beforeEach(() => {
  tauri.calls = []
  fake = {}
  dismissNotice()
  handlers = {
    bot_list: () => [summary],
    bot_get: () => APP,
    bot_chats: () => ({ items: [{ chatId: 'oc_FIXTURE1', name: 'Group 1', avatarUrl: null }], pageToken: null, hasMore: false }),
    bot_templates_list: () => [],
    bot_history: () => [],
    bot_commands_list: () => [],
    bot_listen_status: () => ({ on: false, state: 'off', since: null, error: null, gaps: [] }),
    grafana_push_rules_list: () => [],
    bot_chat_members: () => ({ items: [], pageToken: null, hasMore: false }),
    bot_card_starters: () => [STARTER],
    bot_card_preview: (a) => fakePreview(a.args as { doc: Record<string, unknown>; values: Record<string, string> }, fake),
    bot_card_convert: (a) => fakeConvert(a as { message: Record<string, unknown> }),
  }
  tauri.answer = (cmd, args) => handlers[cmd]?.(args)
})

async function open(): Promise<void> {
  render(<BotsModule active />)
  fireEvent.click(await screen.findByTestId('bots-card-bot_a'))
  await screen.findByTestId('card-builder')
}
function title(value: string): void {
  fireEvent.click(screen.getByTestId('card-header'))
  fireEvent.change(screen.getByTestId('card-title'), { target: { value } })
}
const ready = async (): Promise<void> => { await waitFor(() => expect(go().disabled).toBe(false)) }
/** A value in the send's variables (they fold away once all are filled). */
const sendVar = async (name: string): Promise<HTMLInputElement> => {
  const toggle = await screen.findByTestId('card-vars-toggle')
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle)
  return within(screen.getByTestId('card-vars-send')).getByTestId(`card-var-${name}`) as HTMLInputElement
}

describe('the card builder', () => {
  it('adds blocks from the palette with the keyboard fallback and moves them with the toolbar and the arrow keys', async () => {
    await open()
    fireEvent.click(screen.getByTestId('card-add-markdown'))
    fireEvent.click(screen.getByTestId('card-add-note'))
    fireEvent.click(screen.getByTestId('card-add-divider'))
    expect(types()).toEqual(['markdown', 'note', 'divider'])
    // The divider is picked (just added): 上移 twice puts it on top; 下移 once under the text.
    fireEvent.click(screen.getByTestId('card-up'))
    fireEvent.click(screen.getByTestId('card-up'))
    expect(types()).toEqual(['divider', 'markdown', 'note'])
    expect((screen.getByTestId('card-up') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId('card-down'))
    expect(types()).toEqual(['markdown', 'divider', 'note'])
    // ↓ on a focused block moves it; ⌘D duplicates; Delete removes.
    const divider = screen.getAllByTestId('card-block')[1]!
    fireEvent.keyDown(divider, { key: 'ArrowDown' })
    expect(types()).toEqual(['markdown', 'note', 'divider'])
    fireEvent.keyDown(screen.getAllByTestId('card-block')[2]!, { key: 'd', metaKey: true })
    expect(types()).toEqual(['markdown', 'note', 'divider', 'divider'])
    fireEvent.keyDown(screen.getAllByTestId('card-block')[3]!, { key: 'Delete' })
    expect(types()).toEqual(['markdown', 'note', 'divider'])
    // 并排: a block and a new text side by side; the line between them snaps 1:1 → 2:1 with the arrow keys.
    fireEvent.click(screen.getAllByTestId('card-block')[0]!)
    fireEvent.click(screen.getByTestId('card-split'))
    expect(types()).toEqual(['columns', 'markdown', 'markdown', 'note', 'divider'])
    const line = screen.getByTestId('card-divider')
    expect(line.getAttribute('aria-valuetext')).toBe('1 : 1')
    fireEvent.keyDown(line, { key: 'ArrowRight' })
    expect(screen.getByTestId('card-divider').getAttribute('aria-valuetext')).toBe('2 : 1')
  })

  it('属性 edits show on the canvas; ⌘Z and ⇧⌘Z undo and redo (typing in one field is one step)', async () => {
    await open()
    fireEvent.click(screen.getByTestId('card-add-markdown'))
    const text = screen.getByTestId('card-text')
    fireEvent.change(text, { target: { value: 'H' } })
    fireEvent.change(text, { target: { value: 'Hello **team**' } })
    const canvas = screen.getByTestId('card-canvas')
    expect(canvas.textContent).toContain('Hello team')
    expect(canvas.querySelector('b')?.textContent).toBe('team')
    fireEvent.keyDown(screen.getByTestId('card-text'), { key: 'z', metaKey: true })
    expect(canvas.textContent).not.toContain('Hello')
    expect(screen.getAllByTestId('card-block')).toHaveLength(1)
    fireEvent.keyDown(screen.getByTestId('card-builder'), { key: 'z', metaKey: true, shiftKey: true })
    expect(canvas.textContent).toContain('Hello team')
    fireEvent.click(screen.getByTestId('card-undo'))
    fireEvent.click(screen.getByTestId('card-undo'))
    expect(screen.queryAllByTestId('card-block')).toHaveLength(0)
  })

  it('finds the variables (Rust says which), asks for every value before sending, and the format bar inserts them', async () => {
    await open()
    title('{{env}} release')
    fireEvent.click(screen.getByTestId('card-add-markdown'))
    fireEvent.change(screen.getByTestId('card-text'), { target: { value: 'Down for {{minutes}} min' } })
    const form = await screen.findByTestId('card-vars-send')
    await waitFor(() => expect(within(form).getAllByRole('textbox')).toHaveLength(2))
    await waitFor(() => expect(screen.getAllByTestId('card-warning').map((w) => w.dataset.code)).toContain('missing_vars'))
    expect(go().disabled).toBe(true)
    fireEvent.change(within(form).getByTestId('card-var-env'), { target: { value: 'QAT' } })
    expect(go().disabled).toBe(true)
    fireEvent.change(within(form).getByTestId('card-var-minutes'), { target: { value: '5' } })
    await ready()
    // 填的值 draws the card with them; the format bar puts a variable or @所有人 into the text.
    fireEvent.click(within(screen.getByTestId('card-show')).getByRole('radio', { name: 'Filled values' }))
    expect(screen.getByTestId('card-canvas').textContent).toContain('QAT release')
    fireEvent.click(within(screen.getByTestId('card-format')).getByTestId('card-fmt-at-all'))
    expect((screen.getByTestId('card-text') as HTMLTextAreaElement).value).toContain('<at id=all></at>')
    expect(screen.getByTestId('card-canvas').textContent).toContain('@All')
  })

  it('确认发送 is bound to the card: a change after confirming asks again, and only the confirmed version goes', async () => {
    await open()
    title('Deploy')
    await ready()
    fireEvent.click(go())
    const confirm = await screen.findByTestId('bot-confirm')
    expect(within(confirm).getByTestId('bot-preview').textContent).toContain('Deploy')
    title('Deploy tonight')
    expect((await within(confirm).findByTestId('bot-confirm-changed')).textContent).toContain('changed after you confirmed')
    expect((within(confirm).getByTestId('bot-confirm-go') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(confirm).getByTestId('bot-confirm-go'))
    expect(callsOf('bot_send')).toEqual([])
    await waitFor(() => expect(screen.getByTestId('card-checks').hasAttribute('data-stale')).toBe(false))
    fireEvent.click(within(confirm).getByTestId('bot-confirm-rebind'))
    await waitFor(() => expect(within(screen.getByTestId('bot-confirm')).queryByTestId('bot-confirm-changed')).toBeNull())
    expect(within(screen.getByTestId('bot-confirm')).getByTestId('bot-preview').textContent).toContain('Deploy tonight')
    handlers.bot_send = () => ({ status: 'sent', messageId: 'om_1', error: null })
    fireEvent.click(within(screen.getByTestId('bot-confirm')).getByTestId('bot-confirm-go'))
    await waitFor(() => expect(callsOf('bot_send')).toHaveLength(1))
    const sent = callsOf('bot_send')[0] as { args: { message: { doc: { header: { title: string } } } } }
    expect(sent.args.message.doc.header.title).toBe('Deploy tonight')
  })

  it('a card that looks like it holds a secret needs one more tick in 确认发送', async () => {
    fake = { secretWord: 'hunter2' }
    await open()
    title('password: hunter2')
    await ready()
    fireEvent.click(go())
    const confirm = await screen.findByTestId('bot-confirm')
    const send = within(confirm).getByTestId('bot-confirm-go') as HTMLButtonElement
    expect(send.disabled).toBe(true)
    fireEvent.click(within(within(confirm).getByTestId('bot-confirm-secret')).getByRole('checkbox'))
    expect(send.disabled).toBe(false)
  })

  it('an example\'s values are only test values: they show on the canvas, but each send value starts empty', async () => {
    await open()
    fireEvent.click(await screen.findByTestId('card-starter-starter_release'))
    expect(types()).toEqual(['markdown', 'divider'])
    // 填的值 draws the example; the send's own value is empty and keeps 预览并发送 locked.
    fireEvent.click(within(screen.getByTestId('card-show')).getByRole('radio', { name: 'Filled values' }))
    expect(screen.getByTestId('card-canvas').textContent).toContain('order-service is out')
    expect((await sendVar('service')).value).toBe('')
    await waitFor(() => expect(screen.getAllByTestId('card-warning').map((w) => w.dataset.code)).toContain('missing_vars'))
    expect(go().disabled).toBe(true)
    fireEvent.change(await sendVar('service'), { target: { value: '   ' } })
    await waitFor(() => expect(screen.getAllByTestId('card-warning').map((w) => w.dataset.code)).toContain('missing_vars'))
    expect(go().disabled).toBe(true)
    fireEvent.change(await sendVar('service'), { target: { value: 'pay-api' } })
    await ready()
    fireEvent.click(screen.getByTestId('card-canvas'))
    fireEvent.click(screen.getByTestId('card-json-open'))
    const json = await screen.findByTestId('card-json-text')
    expect(JSON.parse(json.textContent!).header.title.content).toBe('Release pay-api')
  })

  it('loading a template is one undo step: ⌘Z brings the old canvas back', async () => {
    await open()
    title('Mine')
    fireEvent.click(await screen.findByTestId('card-starter-starter_release'))
    expect(types()).toEqual(['markdown', 'divider'])
    fireEvent.click(screen.getByTestId('card-undo'))
    expect(screen.queryAllByTestId('card-block')).toHaveLength(0)
    expect(screen.getByTestId('card-header').textContent).toContain('Mine')
  })

  it('确认发送 takes one press: a second click while it checks sends nothing more', async () => {
    await open()
    title('Deploy')
    await ready()
    fireEvent.click(go())
    const confirm = await screen.findByTestId('bot-confirm')
    handlers.bot_send = () => ({ status: 'sent', messageId: 'om_1', error: null })
    const button = within(confirm).getByTestId('bot-confirm-go')
    fireEvent.click(button)
    fireEvent.click(button)
    await waitFor(() => expect(callsOf('bot_send')).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(callsOf('bot_send')).toHaveLength(1)
  })

  it('the secret tick belongs to one card: confirming a changed card asks for it again', async () => {
    fake = { secretWord: 'hunter2' }
    await open()
    title('password: hunter2')
    await ready()
    fireEvent.click(go())
    const tick = (): HTMLInputElement => within(screen.getByTestId('bot-confirm-secret')).getByRole('checkbox')
    fireEvent.click(tick())
    expect(tick().checked).toBe(true)
    title('password: hunter2 again')
    await within(screen.getByTestId('bot-confirm')).findByTestId('bot-confirm-changed')
    await waitFor(() => expect(screen.getByTestId('card-checks').hasAttribute('data-stale')).toBe(false))
    fireEvent.click(within(screen.getByTestId('bot-confirm')).getByTestId('bot-confirm-rebind'))
    await waitFor(() => expect(within(screen.getByTestId('bot-confirm')).getByTestId('bot-preview').textContent).toContain('again'))
    expect(tick().checked).toBe(false)
    expect((within(screen.getByTestId('bot-confirm')).getByTestId('bot-confirm-go') as HTMLButtonElement).disabled).toBe(true)
  })

  it('a leftover {{ Rust reports blocks sending', async () => {
    await open()
    title('Deploy {{ oops')
    await waitFor(() => expect(screen.getAllByTestId('card-warning').map((w) => w.dataset.code)).toContain('unfilled_braces'))
    expect(go().disabled).toBe(true)
  })

  const MINE: Template = { id: 'tpl_9', name: 'Weekly', kind: 'blocks', createdAt: AT, updatedAt: AT, body: {
    doc: { header: { title: 'Weekly {{week}}', subtitle: '', color: 'indigo', tags: [] }, blocks: [{ type: 'note', id: 'w1', text: 'by ops' }], wide: true, atAll: false },
    examples: { week: '48' },
  } }

  it('loads one of the owner\'s templates from the bar; 保存 overwrites it, 另存为 makes a new one, 改名 keeps its card', async () => {
    handlers.bot_templates_list = () => [MINE]
    handlers.bot_template_save = (a) => ({ ...(a.template as object), id: (a.template as { id?: string }).id ?? 'tpl_new', createdAt: AT, updatedAt: AT })
    await open()
    fireEvent.change(await screen.findByRole('combobox', { name: 'Use a template' }), { target: { value: 'tpl_9' } })
    expect(types()).toEqual(['note'])
    expect(screen.getByTestId('card-header').textContent).toContain('week')
    await waitFor(async () => expect((await sendVar('week')).value).toBe(''))
    title('Weekly {{week}} report')
    await waitFor(() => expect(screen.getByTestId('bot-template-save').hasAttribute('disabled')).toBe(false))
    fireEvent.click(screen.getByTestId('bot-template-save'))
    expect((screen.getByTestId('bot-template-name') as HTMLInputElement).value).toBe('Weekly')
    fireEvent.click(screen.getByTestId('bot-template-overwrite'))
    await waitFor(() => expect(callsOf('bot_template_save')).toHaveLength(1))
    const over = callsOf('bot_template_save')[0]!.template as { id: string; kind: string; body: { doc: { header: { title: string } }; examples: Record<string, string> } }
    expect(over.id).toBe('tpl_9')
    expect(over.kind).toBe('blocks')
    expect(over.body.doc.header.title).toBe('Weekly {{week}} report')
    expect(over.body.examples).toEqual({ week: '48' })
    fireEvent.click(screen.getByTestId('bot-template-save'))
    fireEvent.change(screen.getByTestId('bot-template-name'), { target: { value: 'Weekly copy' } })
    handlers.bot_templates_list = () => [MINE, { ...MINE, id: 'tpl_new', name: 'Weekly copy' }]
    fireEvent.click(screen.getByTestId('bot-template-save-go'))
    await waitFor(() => expect(callsOf('bot_template_save')).toHaveLength(2))
    expect(callsOf('bot_template_save')[1]!.template).not.toHaveProperty('id')
    expect((callsOf('bot_template_save')[1]!.template as { name: string }).name).toBe('Weekly copy')
    // 改名: the saved one (now tpl_new) keeps its body; only the name changes.
    await waitFor(() => expect(screen.getByTestId('bot-template-rename')).toBeTruthy())
    fireEvent.click(screen.getByTestId('bot-template-rename'))
    fireEvent.change(screen.getByTestId('bot-template-name'), { target: { value: 'Weekly v2' } })
    fireEvent.click(screen.getByTestId('bot-template-save-go'))
    await waitFor(() => expect(callsOf('bot_template_save')).toHaveLength(3))
    expect(callsOf('bot_template_save')[2]).toEqual({ template: { id: 'tpl_new', name: 'Weekly v2', kind: 'blocks', body: MINE.body } })
  })

  it('an example can only be saved as a new template', async () => {
    await open()
    fireEvent.click(await screen.findByTestId('card-starter-starter_release'))
    await waitFor(() => expect(screen.getByTestId('bot-template-save').hasAttribute('disabled')).toBe(false))
    expect(screen.queryByTestId('bot-template-rename')).toBeNull()
    fireEvent.click(screen.getByTestId('bot-template-save'))
    expect(screen.queryByTestId('bot-template-overwrite')).toBeNull()
    fireEvent.click(screen.getByTestId('bot-template-save-go'))
    await waitFor(() => expect(callsOf('bot_template_save')).toHaveLength(1))
    expect(callsOf('bot_template_save')[0]!.template).not.toHaveProperty('id')
  })

  it('再用这张 puts a sent card back with its values and template; sending keeps the template', async () => {
    handlers.bot_templates_list = () => [MINE]
    handlers.bot_history = () => [{ id: 31, botId: 'bot_a', at: AT, direction: 'out', destination: 'chat:oc_FIXTURE1', summary: 'Card · Weekly 47', status: 'sent', error: null, messageId: 'om_1', title: 'Weekly 47', body: 'by ops', color: 'blue' }]
    handlers.bot_card_from_history = () => ({ doc: (MINE.body as { doc: unknown }).doc, values: { week: '47' }, templateId: 'tpl_9', exact: true })
    await open()
    fireEvent.click(await screen.findByTestId('bot-history-reuse'))
    await waitFor(() => expect(types()).toEqual(['note']))
    expect(callsOf('bot_card_from_history')).toEqual([{ historyId: 31 }])
    await waitFor(async () => expect((await sendVar('week')).value).toBe('47'))
    expect(screen.getByTestId('bot-template-rename')).toBeTruthy()
    handlers.bot_send = () => ({ status: 'sent', messageId: 'om_2', error: null })
    await ready()
    fireEvent.click(go())
    fireEvent.click(within(await screen.findByTestId('bot-confirm')).getByTestId('bot-confirm-go'))
    await waitFor(() => expect(callsOf('bot_send')).toHaveLength(1))
    expect((callsOf('bot_send')[0] as { args: { message: { templateId?: string; values: unknown } } }).args.message).toMatchObject({ kind: 'blocks', templateId: 'tpl_9', values: { week: '47' } })
  })
})
