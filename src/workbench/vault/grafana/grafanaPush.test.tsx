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

import { GrafanaPane } from './GrafanaPane'
import { GrafanaPush, PushDigestBanner } from './GrafanaPush'
import { emptyRule } from './GrafanaPushDrawer'
import type { DigestOffer, PushLogEntry, PushPreviewItem, PushRule, PushRuleView } from './grafanaPushApi'

const plainOf = (cmd: string) => tauri.calls.filter((c) => c.cmd === cmd).map((c) => c.args)

const RULE: PushRule = {
  name: 'Critical → on-call', enabled: true, mode: 'new', severities: ['critical'], folders: ['Aliyun-DataBase'], matchers: [], includeBroken: false,
  botId: 'bot_duty', chatId: 'oc_duty', chatName: 'On-call', quiet: { start: '23:00', end: '08:00' }, renotifyHours: 4, sendResolved: true,
}
const VIEWS: PushRuleView[] = [
  { id: 'push_1', rule: RULE, revision: 3, createdAt: 1, updatedAt: 1, botName: 'Duty bot', botKind: 'app', botListens: true, sentToday: 2 },
  { id: 'push_2', rule: { ...RULE, name: 'DB → test group', enabled: false, severities: [], folders: [], botId: 'bot_hook', chatId: null, chatName: null, quiet: null, renotifyHours: 0, sendResolved: false }, revision: 1, createdAt: 2, updatedAt: 2, botName: 'Test group', botKind: 'webhook', botListens: false, sentToday: 0 },
  { id: 'push_3', rule: { ...RULE, name: 'Orphan', botId: 'bot_gone' }, revision: 1, createdAt: 3, updatedAt: 3, botName: null, botKind: null, botListens: false, sentToday: 0 },
]
const BOTS = [
  { id: 'bot_duty', name: 'Duty bot', kind: 'app', platform: 'lark', listen: false, revision: 1, lastTest: null, updatedAt: 1 },
  { id: 'bot_hook', name: 'Test group', kind: 'webhook', platform: null, listen: false, revision: 1, lastTest: null, updatedAt: 1 },
]
const PREVIEW: PushPreviewItem[] = [
  { fingerprint: 'a', name: 'MongoDB CPU high', severity: 'critical', folder: 'Aliyun-DataBase', startsAt: new Date(Date.now() - 3 * 60_000).toISOString(), verdict: 'send' },
  { fingerprint: 'b', name: 'EIP bandwidth', severity: 'warning', folder: 'Aliyun-DataBase', startsAt: new Date(Date.now() - 72 * 86_400_000).toISOString(), verdict: 'old' },
  { fingerprint: 'c', name: 'DatasourceError', severity: 'critical', folder: null, startsAt: new Date().toISOString(), verdict: 'broken' },
]
const LOG: PushLogEntry[] = [
  { id: 2, at: Date.now() - 60_000, alert: 'MongoDB CPU high', outcome: 'sent', error: null },
  { id: 1, at: Date.now() - 120_000, alert: 'Disk', outcome: 'unknown', error: null },
]
const OFFER: DigestOffer[] = [
  { ruleId: 'push_1', ruleName: 'Critical → on-call', quiet: false, alerts: [{ fingerprint: 'a', name: 'MongoDB CPU high', severity: 'critical', startsAt: new Date().toISOString() }] },
  { ruleId: 'push_2', ruleName: 'DB → test group', quiet: true, alerts: [{ fingerprint: 'a', name: 'MongoDB CPU high', severity: 'critical', startsAt: new Date().toISOString() }, { fingerprint: 'b', name: 'Disk', severity: 'warning', startsAt: new Date().toISOString() }] },
]

function answers(overrides: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  return (cmd: string, args: Record<string, unknown>): unknown => {
    if (overrides[cmd]) return overrides[cmd]!(args)
    switch (cmd) {
      case 'grafana_push_rules_list': return VIEWS
      case 'grafana_push_rules_log': return LOG
      case 'grafana_push_rules_preview': return PREVIEW
      case 'grafana_push_rules_save': return { id: (args.id as string | null) ?? 'push_new', rule: args.rule, revision: 4, createdAt: 1, updatedAt: 1 }
      case 'grafana_push_rules_test_send': return { status: 'sent', messageId: 'om_1', error: null }
      case 'grafana_push_rules_digest_pending': return []
      case 'grafana_push_rules_digest_send': return []
      case 'bot_list': return BOTS
      case 'bot_chats': return { items: [{ chatId: 'oc_duty', name: 'On-call', avatarUrl: null }, { chatId: 'oc_2', name: 'Payments', avatarUrl: null }], pageToken: null, hasMore: false }
      case 'grafana_alerts': return [{ fingerprint: 'x', name: 'x', alertname: 'x', folder: 'K8s', severity: 'critical', summary: null, description: null, error: null, startsAt: new Date().toISOString(), updatedAt: new Date().toISOString(), silenced: false, dashboardUid: null, panelId: null, ruleUid: null }]
      case 'grafana_search': return [{ uid: 'db1', title: 'MongoDB', folderTitle: 'Aliyun-DataBase', tags: [], url: '/d/db1' }]
      case 'grafana_datasources': return []
      default: return undefined
    }
  }
}

beforeEach(() => {
  tauri.calls = []
  tauri.answer = answers()
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})

describe('告警推送: the rules page', () => {
  it('shows each rule as an equal card in plain words, the log of the first by default, and a card a group would see', async () => {
    render(<GrafanaPush />)
    const cards = await screen.findAllByTestId('push-rule-card')
    expect(cards).toHaveLength(3)
    // Equal size: one row height for the whole grid, every card filling its cell, the add tile too.
    expect(screen.getByTestId('push-rule-grid').className).toContain('auto-rows-fr')
    for (const card of [...cards, screen.getByTestId('push-rule-add-tile')]) expect(card.className).toMatch(/\bh-full\b.*\bmin-h-\[208px\]|\bmin-h-\[208px\].*\bh-full\b/)
    const first = cards[0]!.textContent!
    expect(first).toContain('New problems · Critical · folder Aliyun-DataBase')
    expect(first).toContain('Duty bot → On-call')
    expect(first).toContain('23:00–08:00 held, summarised after')
    expect(first).toContain('reminded every 4 h · says when resolved')
    expect(first).toContain('2 sent today')
    expect(cards[1]!.textContent).toContain('Test group (its own group)')
    expect(cards[1]!.textContent).toContain('Off')
    expect(cards[2]!.textContent).toContain('The bot was deleted')
    await waitFor(() => expect(plainOf('grafana_push_rules_log')).toEqual([{ id: 'push_1' }]))
    expect(within(await screen.findByTestId('push-log-list')).getAllByTestId('push-log-item').map((li) => li.dataset.outcome)).toEqual(['sent', 'unknown'])
    expect(screen.getByTestId('push-card-sample').textContent).toContain('Critical · The alert\'s name')
  })

  it('a card from a bot that listens carries 已知道 and 静音 1 小时, said to change only Penguin; others do not', async () => {
    render(<GrafanaPush />)
    const cards = await screen.findAllByTestId('push-rule-card')
    const sample = (): string => screen.getByTestId('push-card-sample').textContent ?? ''
    await waitFor(() => expect(sample()).toContain('Got it'))
    expect(sample()).toContain('Mute 1 hour')
    expect(sample()).toContain('only stop Penguin sending; Grafana is not changed')
    expect(sample()).toContain('Open in Grafana')
    fireEvent.click(within(cards[1]!).getByTestId('push-rule-log'))
    await waitFor(() => expect(sample()).not.toContain('Got it'))
    expect(sample()).not.toContain('Mute 1 hour')
    expect(sample()).toContain('Open in Grafana')
  })

  it('turns a rule on or off with its saved revision, the rest of it unchanged', async () => {
    render(<GrafanaPush />)
    const cards = await screen.findAllByTestId('push-rule-card')
    fireEvent.click(within(cards[1]!).getByRole('switch'))
    await waitFor(() => expect(plainOf('grafana_push_rules_save')).toEqual([{ id: 'push_2', revision: 1, rule: { ...VIEWS[1]!.rule, enabled: true } }]))
    await waitFor(() => expect(plainOf('grafana_push_rules_list')).toHaveLength(2))
  })

  it('previews what a rule would send now, each with its verdict, sending nothing', async () => {
    render(<GrafanaPush />)
    const cards = await screen.findAllByTestId('push-rule-card')
    fireEvent.click(within(cards[0]!).getByTestId('push-rule-preview'))
    const items = await screen.findAllByTestId('push-preview-item')
    expect(plainOf('grafana_push_rules_preview')).toEqual([{ id: 'push_1', rule: RULE }])
    expect(items.map((li) => li.dataset.verdict)).toEqual(['send', 'old', 'broken'])
    expect(items[0]!.textContent).toContain('Will send')
    expect(items[1]!.textContent).toContain('Not sent (old problem)')
    expect(items[2]!.textContent).toContain('Not sent (monitoring broken)')
    expect(plainOf('grafana_push_rules_test_send')).toEqual([])
  })

  it('shows a rule\'s log when asked', async () => {
    render(<GrafanaPush />)
    const cards = await screen.findAllByTestId('push-rule-card')
    fireEvent.click(within(cards[1]!).getByTestId('push-rule-log'))
    await waitFor(() => expect(plainOf('grafana_push_rules_log')).toContainEqual({ id: 'push_2' }))
    expect(screen.getByTestId('push-log').textContent).toContain('Deliveries of "DB → test group"')
  })

  it('no rules: an empty scene with the one way to add one', async () => {
    tauri.answer = answers({ grafana_push_rules_list: () => [] })
    render(<GrafanaPush />)
    expect((await screen.findByTestId('push-empty')).textContent).toContain('No alert push rules yet')
    expect(screen.queryByTestId('push-add')).toBeNull()
  })
})

describe('告警推送: the drawer', () => {
  it('a new rule starts empty and off; it saves only with a name, a bot and (an app bot) a chat, with exactly what was chosen', async () => {
    render(<GrafanaPush />)
    fireEvent.click(await screen.findByTestId('push-add'))
    const drawer = await screen.findByTestId('push-drawer')
    expect((within(drawer).getByTestId('push-name') as HTMLInputElement).value).toBe('')
    expect((within(drawer).getByTestId('push-bot') as HTMLSelectElement).value).toBe('')
    expect(within(drawer).getAllByRole('switch')[0]!.getAttribute('aria-checked')).toBe('false')
    const save = within(drawer).getByTestId('push-save') as HTMLButtonElement
    expect(save.disabled).toBe(true)
    expect(within(drawer).getByTestId('push-missing').textContent).toBe('Enter a name')

    fireEvent.change(within(drawer).getByTestId('push-name'), { target: { value: 'Payments' } })
    await waitFor(() => expect(within(drawer).getByTestId('push-bot').querySelectorAll('option')).toHaveLength(3))
    fireEvent.change(within(drawer).getByTestId('push-bot'), { target: { value: 'bot_duty' } })
    expect(within(drawer).getByTestId('push-missing').textContent).toBe('Choose a chat')
    await waitFor(() => expect(within(drawer).getByTestId('push-chat').querySelectorAll('option')).toHaveLength(3))
    fireEvent.change(within(drawer).getByTestId('push-chat'), { target: { value: 'oc_2' } })
    fireEvent.click(within(drawer).getByTestId('push-sev-warning'))
    await waitFor(() => expect(within(drawer).getByTestId('push-folders').textContent).toContain('K8s'))
    fireEvent.click(within(within(drawer).getByTestId('push-folders')).getByText('K8s'))
    fireEvent.click(within(drawer).getByTestId('push-matcher-add'))
    fireEvent.change(within(drawer).getByTestId('push-matcher-key'), { target: { value: 'env' } })
    fireEvent.change(within(drawer).getByTestId('push-matcher-op'), { target: { value: '=~' } })
    fireEvent.change(within(drawer).getByTestId('push-matcher-value'), { target: { value: 'prod-.*' } })
    fireEvent.click(within(within(drawer).getByTestId('push-again')).getByText('12 h'))
    fireEvent.click(save)
    await waitFor(() => expect(plainOf('grafana_push_rules_save')).toEqual([{
      id: null, revision: null,
      rule: { ...emptyRule(), name: 'Payments', botId: 'bot_duty', chatId: 'oc_2', chatName: 'Payments', severities: ['warning'], folders: ['K8s'], matchers: [{ key: 'env', op: '=~', value: 'prod-.*' }], renotifyHours: 12 },
    }]))
    await waitFor(() => expect(screen.queryByTestId('push-drawer')).toBeNull())
  })

  it('edits with the saved revision, previews the draft, sends a test card and deletes', async () => {
    render(<GrafanaPush />)
    const cards = await screen.findAllByTestId('push-rule-card')
    fireEvent.click(within(cards[1]!).getByTestId('push-rule-edit'))
    const drawer = await screen.findByTestId('push-drawer')
    expect(within(drawer).getByTestId('push-own-group')).toBeTruthy()
    fireEvent.change(within(drawer).getByTestId('push-name'), { target: { value: 'DB → QA' } })
    const draft = { ...VIEWS[1]!.rule, name: 'DB → QA' }

    fireEvent.click(within(drawer).getByTestId('push-preview-run'))
    await within(drawer).findAllByTestId('push-preview-item')
    expect(plainOf('grafana_push_rules_preview')).toEqual([{ id: 'push_2', rule: draft }])

    fireEvent.click(within(drawer).getByTestId('push-test-send'))
    await waitFor(() => expect(plainOf('grafana_push_rules_test_send')).toEqual([{ rule: draft }]))

    fireEvent.click(within(drawer).getByTestId('push-save'))
    await waitFor(() => expect(plainOf('grafana_push_rules_save')).toEqual([{ id: 'push_2', revision: 1, rule: draft }]))

    fireEvent.click(within(await screen.findAllByTestId('push-rule-card').then((c) => c[1]!)).getByTestId('push-rule-edit'))
    fireEvent.click(within(await screen.findByTestId('push-drawer')).getByTestId('push-delete'))
    fireEvent.click(await screen.findByTestId('push-delete-confirm'))
    await waitFor(() => expect(plainOf('grafana_push_rules_delete')).toEqual([{ id: 'push_2', revision: 1 }]))
  })

  it('a test that may not have arrived says so instead of claiming success', async () => {
    tauri.answer = answers({ grafana_push_rules_test_send: () => ({ status: 'unknown', messageId: null, error: null }) })
    render(<GrafanaPush />)
    const cards = await screen.findAllByTestId('push-rule-card')
    fireEvent.click(within(cards[1]!).getByTestId('push-rule-edit'))
    const drawer = await screen.findByTestId('push-drawer')
    await waitFor(() => expect((within(drawer).getByTestId('push-test-send') as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(within(drawer).getByTestId('push-test-send'))
    expect(await within(drawer).findByText('Unknown whether it arrived; look in the group')).toBeTruthy()
  })
})

describe('告警推送: 你不在时 and the view switch', () => {
  it('offers the alerts that began while Penguin was closed, and sends only when asked', async () => {
    tauri.answer = answers({ grafana_push_rules_digest_pending: () => OFFER, grafana_push_rules_digest_send: () => [{ ruleId: 'push_1', outcome: 'sent' }, { ruleId: 'push_2', outcome: 'held' }] })
    render(<PushDigestBanner />)
    const banner = await screen.findByTestId('push-digest')
    expect(banner.textContent).toContain('While you were away, 2 alerts started and are still firing')
    expect(banner.textContent).toContain('Critical → on-call · DB → test group')
    expect(banner.textContent).toContain('Rules in quiet hours send when those end.')
    expect(plainOf('grafana_push_rules_digest_send')).toEqual([])
    fireEvent.click(screen.getByTestId('push-digest-send'))
    await waitFor(() => expect(plainOf('grafana_push_rules_digest_send')).toEqual([{ ruleIds: ['push_1', 'push_2'] }]))
    await waitFor(() => expect(screen.queryByTestId('push-digest')).toBeNull())
  })

  it('不用了 answers with no rule: nothing is sent and the offer goes', async () => {
    tauri.answer = answers({ grafana_push_rules_digest_pending: () => OFFER })
    render(<PushDigestBanner />)
    fireEvent.click(await screen.findByTestId('push-digest-skip'))
    await waitFor(() => expect(plainOf('grafana_push_rules_digest_send')).toEqual([{ ruleIds: [] }]))
    await waitFor(() => expect(screen.queryByTestId('push-digest')).toBeNull())
  })

  it('nothing pending: no banner', async () => {
    render(<PushDigestBanner />)
    await waitFor(() => expect(plainOf('grafana_push_rules_digest_pending')).toHaveLength(1))
    expect(screen.queryByTestId('push-digest')).toBeNull()
  })

  it('the Grafana pane switches between 图表 and 告警推送', async () => {
    render(<GrafanaPane grafanaUrl="https://grafana.example.invalid" />)
    const view = await screen.findByTestId('grafana-view')
    expect(within(view).getByRole('radio', { name: 'Charts' }).getAttribute('aria-checked')).toBe('true')
    const picker = screen.getByTestId('grafana-picker')
    expect(picker).toBeVisible()
    expect(screen.queryByTestId('grafana-push')).toBeNull()
    fireEvent.click(within(view).getByRole('radio', { name: 'Alert push' }))
    expect(await screen.findByTestId('grafana-push')).toBeVisible()
    // The charts are kept, hidden, while the rules are shown (and the rules once they have been shown).
    expect(picker).not.toBeVisible()
    await screen.findAllByTestId('push-rule-card')
    fireEvent.click(within(view).getByRole('radio', { name: 'Charts' }))
    expect(screen.getByTestId('grafana-picker')).toBe(picker)
    expect(picker).toBeVisible()
    expect(screen.getByTestId('grafana-push')).not.toBeVisible()
  })
})
