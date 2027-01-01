// An IDaaS role SLS refuses (owner report 2026-12-06: "Role: Monitoring" got the AccessKey message and "0 in all"):
// the note names the role and offers the owner's roles Rust found able to read it; picking one reads the whole page
// again as that role; a role that may read the logs but not their chart keeps the logs and the count; a count that
// could not be read is said to be unavailable, never 0; the AccessKey path keeps its own note. Fakes only: no Tauri,
// no network.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetOpsCache } from '../opsCache'
import { setRefusalDelaysForTests } from '../autoRetry'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))

import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { setLanguage } from '@/workbench/lib/i18n'
import { OpsModule } from '../OpsModule'
import { OPS_LOCAL_KEY } from '../opsLocal'
import type { OpsError, SlsLog } from '../opsApi'
import { resetIdaasForTests, type IdaasRole, type IdaasStatus } from '../../settings/idaasApi'

const NOW = new Date(2026, 11, 6, 10, 59, 20).getTime()
const NOW_S = Math.floor(NOW / 1000)
const ROLE = 'Monitoring · SNSoft-Dev'
const ROLES: IdaasRole[] = [
  { arn: 'acs:ram::111:role/monitoring', accountName: 'Monitoring', accountId: '111', templateName: 'SNSoft-Dev', roleName: 'monitoring' },
  { arn: 'acs:ram::333:role/platform-prod', accountName: 'platform-prod', accountId: '333', templateName: 'Flink-Reader', roleName: 'Flink-Reader' },
]
const ABLE = { arn: ROLES[1]!.arn, accountName: 'platform-prod', templateName: 'Flink-Reader', roleName: 'Flink-Reader', label: 'platform-prod · Flink-Reader' }
/** Signed in through IDaaS as Monitoring (the role SLS refuses); undefined: the AccessKey is used. */
const IN: IdaasStatus = { domain: 'idaas.example.test', signedIn: true, user: { name: 'Test Person' }, selectedRole: ROLES[0]!, slsAuthMode: 'idaas', stsExpiresAt: NOW_S + 42 * 60 }
let status: IdaasStatus | undefined
const asMonitoring = (): boolean => !status || status.selectedRole?.arn === ROLES[0]!.arn
const roleDenied = (candidates: unknown[]): OpsError => ({
  code: 'ROLE_DENIED',
  message_zh: `当前角色 ${ROLE} 没有权限读这里（阿里云拒绝了 log:GetLogStoreHistogram）。`,
  message_en: `The current role ${ROLE} is not allowed to read this (Alibaba Cloud refused log:GetLogStoreHistogram).${candidates.length ? ' These roles of yours can read it: platform-prod · Flink-Reader; switch to one of them.' : ''}`,
  retryable: false,
  details: { candidates, role: ROLE, action: 'log:GetLogStoreHistogram', fix: 'Ask the owner to switch the SLS role.', unchecked: 0 },
})
/** SLS refused the role with no reason (a 403 page on the way): Rust's ROLE_REFUSED. */
const unexplained: OpsError = { code: 'ROLE_REFUSED', message_zh: `SLS 拒绝了当前角色 ${ROLE} 的请求（HTTP 403），没有说明原因。可以重试，或换一个角色。`, message_en: `SLS refused the request from the current role ${ROLE} (HTTP 403) without giving a reason. Retry, or switch to another role.`, retryable: true, details: { candidates: [], fix: 'fixture' } }
const argsOf = (cmd: string) => tauri.calls.filter((c) => c.cmd === cmd).map((c) => c.args)
const count = (cmd: string): number => tauri.calls.filter((c) => c.cmd === cmd).length
const reads = () => ({ projects: count('sls_projects'), index: count('sls_index'), chart: count('sls_histogram'), logs: count('sls_logs') })
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
const pass = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

const log = (n: number): SlsLog => ({
  time: NOW_S - n, source: `10.0.0.${n}`, topic: '', packId: `PACK-${n}`, packMeta: `0|meta|${n}|0`, tags: {},
  fields: { _container_name_: 'apisix', grpcStatusHdr: '12', content: `grpc call ${n} cancelled` },
})

type Patch = Record<string, (args: Record<string, unknown>) => unknown>
function answerSls(patch: Patch = {}) {
  return (cmd: string, args: Record<string, unknown>): unknown => {
    const a = (args.args ?? {}) as Record<string, unknown>
    if (patch[cmd]) return patch[cmd]!(cmd.startsWith('aliyun_') ? args : a)
    switch (cmd) {
      case 'aliyun_idaas_status': return status
      case 'aliyun_idaas_list_roles': return ROLES
      case 'aliyun_idaas_select_role': status = { ...status!, selectedRole: ROLES.find((role) => role.arn === args.arn)! }; return null
      case 'sites_list': return []
      case 'sls_settings_get': return { endpoint: 'ap-southeast-1.log.aliyuncs.com', region: 'ap-southeast-1', defaultProject: 'demo-prod-logs' }
      case 'grafana_url_get': return null
      case 'jenkins_url_get': return null
      case 'ops_credential_status': return status ? { set: false } : { set: true, username: 'LTAI-fixture-id', kind: 'token', secret: 'fixture-secret', securityToken: null }
      case 'sls_projects': return { total: 1, projects: [{ name: 'demo-prod-logs', description: '', region: 'ap-southeast-1', status: 'Normal' }] }
      // The other role sees one logstore more.
      case 'sls_logstores': return asMonitoring() ? { total: 1, logstores: ['gateway-prod'] } : { total: 2, logstores: ['gateway-prod', 'audit-prod'] }
      case 'sls_index': return { fullText: true, fields: [], hints: [] }
      case 'sls_histogram': return { buckets: [{ from: NOW_S - 900, to: NOW_S, count: 3, complete: true }], total: 3, complete: true }
      case 'sls_logs': return { logs: [log(1), log(2), log(3)], count: 3, complete: true, processedRows: 3, elapsedMs: 9 }
      default: return undefined
    }
  }
}
/** The project list as it comes over IPC: a moment later, never in the tick it was asked in (the pane then draws its
 *  "loading", and everything under it is read again). */
const overIpc: Patch = { sls_projects: () => new Promise((done) => setTimeout(() => done(answerSls()('sls_projects', {})), 30)) }
/** Refused while Monitoring is the role in use; read as usual once another is. */
const refusedAsMonitoring = (...cmds: string[]): Patch => Object.fromEntries(cmds.map((cmd) => [cmd, (a: Record<string, unknown>) => {
  if (asMonitoring()) throw roleDenied([ABLE])
  return answerSls()(cmd, { args: a })
}]))

const open = async (): Promise<void> => {
  render(<OpsModule active />)
  const row = (await screen.findAllByTestId('sls-logstore')).find((one) => one.textContent === 'gateway-prod')!
  fireEvent.click(row)
  await waitFor(() => expect(argsOf('sls_histogram').length).toBeGreaterThan(0))
}
const switchDialog = (): HTMLElement => screen.getByRole('dialog', { name: 'Switch role' })

beforeEach(() => {
  // These tests are about the refusal that is finally said: no quiet reading again first (that has its own tests below).
  setRefusalDelaysForTests([])
  resetOpsCache()
  resetIdaasForTests()
  status = IN
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  tauri.calls = []
  tauri.answer = answerSls()
  setLanguage('en')
  deletePersistedValue(OPS_LOCAL_KEY)
  setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls' }))
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { vi.useRealTimers(); setRefusalDelaysForTests() })

describe('a role SLS refuses', () => {
  it('names the role and offers the one that can read; picking it reads the whole page again as that role, once', async () => {
    tauri.answer = answerSls({ ...overIpc, ...refusedAsMonitoring('sls_histogram', 'sls_logs', 'sls_index') })
    await open()
    const note = await screen.findByTestId('sls-problem')
    expect(note.dataset.code).toBe('ROLE_DENIED')
    expect(note.textContent).toContain(`The current role ${ROLE} is not allowed to read this`)
    expect(note.textContent).not.toMatch(/AccessKey|Connections and credentials/)
    // Not the AccessKey's way: no "fix the connection here" and no trip to Settings.
    expect(screen.queryByTestId('ops-fix-here')).toBeNull()
    expect(note.querySelector('a[href*="settings"]')).toBeNull()
    // The top bar names the role as the note does: the account and its permission set.
    expect(screen.getByTestId('sls-role-name').textContent).toBe(`Role: ${ROLE}`)
    const button = screen.getByTestId('ops-role-switch')
    expect(button.textContent).toBe('Switch role')
    await waitFor(() => expect(count('sls_logs')).toBeGreaterThan(0))
    await pause(100)
    const before = reads()
    fireEvent.click(button)
    const dialog = switchDialog()
    // A centred popup inside the page's own scope (its colours in every theme; centred in a narrow window too).
    expect(dialog.parentElement).toHaveClass('place-items-center')
    expect(dialog.closest('.pg-layered')).not.toBeNull()
    expect(dialog).toHaveAttribute('data-pg-popup')
    expect(within(dialog).getByTestId('ops-role-switch-lead').textContent).toBe(`You are using ${ROLE}, which cannot read this. After you pick one below, every Logs search and the AI's log reads use the new role.`)
    expect(argsOf('aliyun_idaas_select_role')).toEqual([])
    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch to platform-prod · Flink-Reader' }))
    await waitFor(() => expect(screen.getAllByTestId('sls-log').length).toBe(3))
    await pause(300)
    expect(argsOf('aliyun_idaas_select_role')).toEqual([{ arn: ABLE.arn }])
    // Everything once more, nothing twice: the project list, the index, the chart and the logs.
    expect(reads()).toEqual({ projects: before.projects + 1, index: before.index + 1, chart: before.chart + 1, logs: before.logs + 1 })
    expect(screen.queryByTestId('sls-problem')).toBeNull()
    expect(screen.queryByTestId('ops-role-switch-dialog')).toBeNull()
    expect(screen.getByTestId('sls-role-name').textContent).toBe('Role: platform-prod · Flink-Reader')
    expect(screen.getAllByTestId('sls-logstore').map((one) => one.textContent)).toEqual(['gateway-prod', 'audit-prod'])
  })

  it('with no other role able, says so and offers no switch; no count is said to be 0', async () => {
    tauri.answer = answerSls({ sls_histogram: () => { throw roleDenied([]) }, sls_logs: () => { throw roleDenied([]) } })
    await open()
    const note = await screen.findByTestId('sls-problem')
    expect(note.dataset.code).toBe('ROLE_DENIED')
    expect(screen.queryByTestId('ops-role-switch')).toBeNull()
    expect(screen.getByTestId('sls-total').textContent).toBe('Total unavailable')
    expect(screen.getByTestId('sls-count').textContent).toBe('Total unavailable')
    // Nothing read, nothing drawn: the chart's card holds only that line, with no axis, ticks or empty plot.
    const chart = screen.getByTestId('sls-histogram')
    expect(chart.textContent).toBe('Total unavailable')
    expect(within(chart).queryByRole('group')).toBeNull()
  })

  it('a search that finds nothing keeps its chart as before: the empty plot, its axis and the times under it', async () => {
    tauri.answer = answerSls({
      sls_histogram: () => ({ buckets: [{ from: NOW_S - 900, to: NOW_S - 450, count: 0, complete: true }, { from: NOW_S - 450, to: NOW_S, count: 0, complete: true }], total: 0, complete: true }),
      sls_logs: () => ({ logs: [], count: 0, complete: true, processedRows: 0, elapsedMs: 9 }),
    })
    await open()
    await screen.findByTestId('sls-note-none')
    const chart = screen.getByTestId('sls-histogram')
    expect(screen.getByTestId('sls-total').textContent).toBe('Logs: 0')
    const plot = within(chart).getByRole('group')
    expect(within(plot).getAllByTestId('sls-bar')).toHaveLength(2)
    // The axis: the tallest count shown (at least 1) and 0; then a time under each bar.
    expect(plot.querySelector('[aria-hidden="true"]')?.textContent).toBe('10')
    expect(Array.from(plot.nextElementSibling?.children ?? []).map((one) => one.textContent)).toEqual([expect.stringMatching(/^\d\d:\d\d:\d\d$/), expect.stringMatching(/^\d\d:\d\d:\d\d$/)])
    expect(screen.queryByTestId('sls-problem')).toBeNull()
  })

  it('a role that may read the logs but not the chart: the logs and the count stay, only the chart says why; the role picked there draws it', async () => {
    tauri.answer = answerSls({ ...overIpc, sls_histogram: (a) => (asMonitoring() ? { buckets: [], total: 474, complete: true, chartDenied: roleDenied([ABLE]) } : answerSls()('sls_histogram', { args: a })) })
    await open()
    const why = await screen.findByTestId('sls-chart-denied')
    expect(why.textContent).toContain(`Role ${ROLE} lacks permission to view the chart.`)
    fireEvent.click(within(why).getByRole('button', { name: 'Switch role' }))
    expect(within(switchDialog()).getByTestId('ops-role-switch-lead').textContent).toBe(`You are using ${ROLE}, which can read the logs but lacks permission to view the chart. After you pick one below, every Logs search and the AI's log reads use the new role.`)
    expect(within(switchDialog()).getByRole('button', { name: 'Switch to platform-prod · Flink-Reader' })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('ops-role-switch-dialog')).toBeNull()
    expect(screen.getByTestId('sls-total').textContent).toBe('Logs: 474')
    expect(screen.getByTestId('sls-count').textContent).toContain('474')
    expect(screen.queryByTestId('sls-problem')).toBeNull()
    await waitFor(() => expect(screen.getAllByTestId('sls-log').length).toBe(3))
    expect(screen.queryAllByTestId('sls-bar')).toEqual([])
    fireEvent.click(within(why).getByRole('button', { name: 'Switch role' }))
    fireEvent.click(within(switchDialog()).getByTestId('ops-role-switch-option'))
    await waitFor(() => expect(screen.getAllByTestId('sls-bar').length).toBe(1))
    expect(screen.queryByTestId('sls-chart-denied')).toBeNull()
    expect(screen.getByTestId('sls-total').textContent).toBe('Logs: 3')
  })

  it('shows the page count and can page forward when the full count is unavailable', async () => {
    tauri.answer = answerSls({
      sls_histogram: () => ({ buckets: [], total: null, complete: false, chartDenied: roleDenied([]) }),
      sls_logs: (args) => ({
        logs: args.offset ? [log(4)] : [log(1), log(2), log(3)],
        count: args.offset ? 1 : 3,
        nextCursor: args.offset ? undefined : 'fixture-page-two',
        complete: true,
        elapsedMs: 9,
      }),
    })
    await open()
    expect((await screen.findByTestId('sls-chart-denied')).textContent).toContain(ROLE)
    expect(screen.getByTestId('sls-total').textContent).toBe('Total unavailable')
    await waitFor(() => expect(screen.getByTestId('sls-count').textContent).toBe('3 on this page'))
    fireEvent.click(screen.getByTestId('sls-page-next'))
    await waitFor(() => expect(screen.getByTestId('sls-count').textContent).toBe('1 on this page'))
    expect(screen.getByTestId('sls-page-next')).toBeDisabled()
  })

  it('a search that failed for any other reason: the count is unavailable, never 0; logs that were read are counted per page', async () => {
    const expired: OpsError = { code: 'IDAAS_LOGIN_REQUIRED', message_zh: `SLS 没有接受角色 ${ROLE} 的临时凭据，请重新登录 IDaaS。`, message_en: `SLS did not accept the temporary credentials for role ${ROLE}. Sign in to IDaaS again.`, retryable: false }
    tauri.answer = answerSls({ sls_histogram: () => { throw expired }, sls_logs: () => { throw expired } })
    await open()
    expect((await screen.findByTestId('sls-problem')).textContent).not.toMatch(/AccessKey/)
    expect(screen.getByTestId('sls-total').textContent).toBe('Total unavailable')
    expect(screen.getByTestId('sls-count').textContent).toBe('Total unavailable')
    // The chart's read alone failed: the logs stay, counted as far as they were read.
    const failed: OpsError = { code: 'QUERY_ERROR', message_zh: '查询语句写错了', message_en: 'The query is not valid', retryable: false }
    tauri.answer = answerSls({ sls_histogram: () => { throw failed } })
    fireEvent.click(screen.getByTestId('sls-run'))
    await waitFor(() => expect(screen.getAllByTestId('sls-log').length).toBe(3))
    expect(screen.getByTestId('sls-total').textContent).toBe('Total unavailable')
    expect(screen.getByTestId('sls-count').textContent).toBe('3 on this page')
  })

  it('自动刷新 meeting a refusal: the count and the pages read before it stand', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(NOW)
    tauri.answer = answerSls({ sls_histogram: () => ({ buckets: [{ from: NOW_S - 900, to: NOW_S, count: 474, complete: true }], total: 474, complete: true }) })
    await open()
    await waitFor(() => expect(screen.getByTestId('sls-count').textContent).toBe('474 in all'))
    const pagesShown = (): Array<string | null> => Array.from(screen.getByTestId('sls-pager').querySelectorAll('[data-testid^="sls-page-"]')).map((one) => one.getAttribute('data-testid'))
    const pages = pagesShown()
    fireEvent.click(screen.getByTestId('sls-auto'))
    fireEvent.click(screen.getByTestId('sls-auto-5'))
    tauri.answer = answerSls({ sls_histogram: () => { throw roleDenied([]) }, sls_logs: () => { throw roleDenied([]) } })
    await pass(5000)
    expect((await screen.findByTestId('sls-problem')).dataset.code).toBe('ROLE_DENIED')
    expect(screen.getByTestId('sls-total').textContent).toBe('Logs: 474')
    expect(screen.getByTestId('sls-count').textContent).toBe('474 in all')
    expect(pagesShown()).toEqual(pages)
    expect(screen.getAllByTestId('sls-log').length).toBe(3)
  })

  it('keeps the dialog open when a role switch fails', async () => {
    tauri.answer = answerSls({
      sls_histogram: () => { throw roleDenied([ABLE]) },
      sls_logs: () => { throw roleDenied([ABLE]) },
      aliyun_idaas_select_role: () => { throw new Error('Fixture switch failed') },
    })
    await open()
    fireEvent.click(within(await screen.findByTestId('sls-problem')).getByRole('button', { name: 'Switch role' }))
    const dialog = switchDialog()
    const role = within(dialog).getByTestId('ops-role-switch-option')
    fireEvent.click(role)
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Fixture switch failed')
    expect(role).not.toBeDisabled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('ops-role-switch-dialog')).toBeNull()
  })

  it('offered inside the 索引 panel: a press or Escape in the dialog leaves the panel open, and the role picked reads the index again', async () => {
    tauri.answer = answerSls({ ...overIpc, ...refusedAsMonitoring('sls_index') })
    await open()
    fireEvent.click(screen.getByTestId('sls-index'))
    const panel = await screen.findByTestId('sls-index-panel')
    fireEvent.click(await within(panel).findByTestId('ops-role-switch'))
    const option = within(switchDialog()).getByTestId('ops-role-switch-option')
    // A real click is mousedown, mouseup, click; the panel closes on a mousedown outside it.
    fireEvent.mouseDown(option)
    await pause(200)
    expect(screen.queryByTestId('ops-role-switch-dialog')).not.toBeNull()
    expect(screen.queryByTestId('sls-index-panel')).not.toBeNull()
    fireEvent.keyDown(option, { key: 'Escape' })
    expect(screen.queryByTestId('ops-role-switch-dialog')).toBeNull()
    expect(screen.queryByTestId('sls-index-panel')).not.toBeNull()
    const index = count('sls_index')
    fireEvent.click(within(panel).getByTestId('ops-role-switch'))
    fireEvent.click(within(switchDialog()).getByTestId('ops-role-switch-option'))
    await waitFor(() => expect(count('sls_index')).toBe(index + 1))
    await waitFor(() => expect(screen.getAllByTestId('sls-log').length).toBe(3))
    expect(screen.queryByTestId('ops-role-switch')).toBeNull()
  })

  it('offered in a log\'s context: the role picked reads the page again, the old refusal is not left standing', async () => {
    tauri.answer = answerSls({
      ...overIpc,
      sls_context: () => { if (asMonitoring()) throw roleDenied([ABLE]); return { logs: [], backLines: 0, forwardLines: 0, complete: true } },
    })
    await open()
    fireEvent.click((await screen.findAllByTestId('sls-log-context'))[0]!)
    const sheet = await screen.findByTestId('sls-context')
    fireEvent.click(await within(sheet).findByTestId('ops-role-switch'))
    const before = reads()
    fireEvent.click(within(switchDialog()).getByTestId('ops-role-switch-option'))
    await waitFor(() => expect(reads()).toEqual({ projects: before.projects + 1, index: before.index + 1, chart: before.chart + 1, logs: before.logs + 1 }))
    expect(screen.queryByTestId('sls-context')).toBeNull()
    expect(screen.queryByTestId('ops-role-switch')).toBeNull()
  })

  it('the keys: focus goes into the dialog, Tab stays in it, Escape closes it and gives focus back', async () => {
    // jsdom lays nothing out, so every element counts as hidden to the focus trap (useModalFocus): give each a parent.
    const real = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get(this: HTMLElement) { return this.parentNode } })
    try {
      tauri.answer = answerSls({ sls_histogram: () => { throw roleDenied([ABLE]) }, sls_logs: () => { throw roleDenied([ABLE]) } })
      await open()
      const trigger = within(await screen.findByTestId('sls-problem')).getByTestId('ops-role-switch')
      trigger.focus()
      fireEvent.click(trigger)
      const dialog = switchDialog()
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))
      const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      document.dispatchEvent(tab)
      expect(tab.defaultPrevented).toBe(true)
      expect(document.activeElement).toBe(within(dialog).getByTestId('ops-role-switch-option'))
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByTestId('ops-role-switch-dialog')).toBeNull()
      expect(document.activeElement).toBe(trigger)
    } finally {
      if (real) Object.defineProperty(HTMLElement.prototype, 'offsetParent', real)
    }
  })

  it('in Chinese: the chart note, the count, the chip and the dialog', async () => {
    setLanguage('zh')
    tauri.answer = answerSls({ sls_histogram: () => ({ buckets: [], total: null, complete: false, chartDenied: roleDenied([ABLE]) }) })
    await open()
    const why = await screen.findByTestId('sls-chart-denied')
    expect(why.textContent).toBe(`角色 ${ROLE} 没有查看图表的权限。切换角色`)
    expect(screen.getByTestId('sls-total').textContent).toBe('总数不可用')
    expect(screen.getByTestId('sls-role-name').textContent).toBe(`角色：${ROLE}`)
    fireEvent.click(within(why).getByRole('button', { name: '切换角色' }))
    const dialog = screen.getByRole('dialog', { name: '切换角色' })
    expect(within(dialog).getByTestId('ops-role-switch-lead').textContent).toBe(`现在用的是 ${ROLE}，它能读日志，但没有查看图表的权限。换成下面任一个后，日志页的所有查询和 AI 查日志都会用新角色。`)
    expect(within(dialog).getByTestId('ops-role-switch-option').textContent).toBe('换成 platform-prod · Flink-Reader')
    expect(within(dialog).getByRole('button', { name: '取消' })).toBeTruthy()
  })

  it('refused with no reason (a 403 page on the way): 重试 and 切换角色, which opens the role picker; the role picked reads the page again, once', async () => {
    const refusedNoReason = (cmd: string) => (a: Record<string, unknown>) => { if (asMonitoring()) throw unexplained; return answerSls()(cmd, { args: a }) }
    tauri.answer = answerSls({ ...overIpc, sls_histogram: refusedNoReason('sls_histogram'), sls_logs: refusedNoReason('sls_logs') })
    await open()
    const note = await screen.findByTestId('sls-problem')
    expect(note.dataset.code).toBe('ROLE_REFUSED')
    expect(note.textContent).toContain(`SLS refused the request from the current role ${ROLE} (HTTP 403) without giving a reason.`)
    // Not the AccessKey's way: no AccessKey words, no "change it here", no trip to Settings.
    expect(note.textContent).not.toMatch(/AccessKey|Connections and credentials/)
    expect(within(note).queryByTestId('ops-fix-here')).toBeNull()
    expect(note.querySelector('a[href*="settings"]')).toBeNull()
    expect(within(note).getByRole('button', { name: 'Retry' })).toBeTruthy()
    await waitFor(() => expect(count('sls_logs')).toBeGreaterThan(0))
    await pause(100)
    const before = reads()
    fireEvent.click(within(note).getByRole('button', { name: 'Switch role' }))
    // Not the first-time picker: it is a switch away from the role refused, which it names and does not pick.
    const picker = screen.getByRole('dialog', { name: 'Switch role' })
    expect(picker).toHaveAttribute('data-testid', 'idaas-roles')
    expect(within(picker).getByTestId('idaas-roles-lead').textContent).toBe(`You are using ${ROLE}, which SLS refused. After you pick another role below, every Logs search and the AI's log reads use the new role.`)
    expect(within(picker).getByTestId('idaas-roles-later').textContent).toBe('Cancel')
    const refusedRole = await within(picker).findByRole('radio', { name: /Monitoring/ })
    expect(within(picker).getAllByRole('radio').filter((one) => one.getAttribute('aria-checked') === 'true')).toEqual([])
    const use = within(picker).getByRole('button', { name: 'Use this role' })
    expect(use).toBeDisabled()
    fireEvent.click(refusedRole)
    expect(use).toBeDisabled()
    fireEvent.click(within(picker).getByRole('radio', { name: /platform-prod/ }))
    fireEvent.click(use)
    await waitFor(() => expect(screen.getAllByTestId('sls-log').length).toBe(3))
    await pause(300)
    expect(argsOf('aliyun_idaas_select_role')).toEqual([{ arn: ROLES[1]!.arn }])
    expect(reads()).toEqual({ projects: before.projects + 1, index: before.index + 1, chart: before.chart + 1, logs: before.logs + 1 })
    expect(screen.queryByTestId('sls-problem')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('refused with no reason inside the 索引 panel, in Chinese: 重试 reads the index again; 切换角色\'s picker is drawn over the page, not in the panel', async () => {
    setLanguage('zh')
    tauri.answer = answerSls({ ...overIpc, sls_index: (a) => { if (asMonitoring()) throw unexplained; return answerSls()('sls_index', { args: a }) } })
    await open()
    fireEvent.click(screen.getByTestId('sls-index'))
    const panel = await screen.findByTestId('sls-index-panel')
    const note = await within(panel).findByRole('alert')
    expect(note.textContent).toContain(`SLS 拒绝了当前角色 ${ROLE} 的请求（HTTP 403），没有说明原因。可以重试，或换一个角色。`)
    const index = count('sls_index')
    fireEvent.click(within(note).getByRole('button', { name: '重试' }))
    await waitFor(() => expect(count('sls_index')).toBe(index + 1))
    fireEvent.click(await within(panel).findByRole('button', { name: '切换角色' }))
    const picker = screen.getByRole('dialog', { name: '切换角色' })
    expect(picker.closest('[data-pop-panel]')).toBeNull()
    expect(picker.closest('.pg-layered')).not.toBeNull()
    expect(picker.parentElement).toHaveClass('place-items-center')
    expect(within(picker).getByTestId('idaas-roles-lead').textContent).toBe(`现在用的是 ${ROLE}，SLS 拒绝了它的请求。换成下面另一个角色后，日志页的所有查询和 AI 查日志都会用新角色。`)
    expect(within(picker).getByTestId('idaas-roles-later').textContent).toBe('取消')
    // A press in the picker is the picker's own: the panel under it stays open.
    const other = await within(picker).findByRole('radio', { name: /platform-prod/ })
    fireEvent.mouseDown(other)
    fireEvent.click(other)
    expect(screen.queryByTestId('sls-index-panel')).not.toBeNull()
    const before = count('sls_index')
    fireEvent.click(within(picker).getByRole('button', { name: '用这个角色' }))
    await waitFor(() => expect(count('sls_index')).toBe(before + 1))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('refused with no reason in a log\'s context: 重试 asks for the same lines again; 切换角色\'s picker is drawn over the sheet, and the role picked reads the page again', async () => {
    tauri.answer = answerSls({ ...overIpc, sls_context: () => { if (asMonitoring()) throw unexplained; return { logs: [], backLines: 0, forwardLines: 0, complete: true } } })
    await open()
    fireEvent.click((await screen.findAllByTestId('sls-log-context'))[0]!)
    const sheet = await screen.findByTestId('sls-context')
    const note = await within(sheet).findByRole('alert')
    expect(note.textContent).toContain('without giving a reason')
    const asked = argsOf('sls_context')
    fireEvent.click(within(note).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(count('sls_context')).toBe(asked.length + 1))
    expect(argsOf('sls_context').at(-1)).toEqual(asked.at(-1))
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Switch role' }))
    const picker = screen.getByRole('dialog', { name: 'Switch role' })
    expect(sheet.contains(picker)).toBe(false)
    expect(picker.closest('.pg-layered')).not.toBeNull()
    const before = reads()
    fireEvent.click(await within(picker).findByRole('radio', { name: /platform-prod/ }))
    fireEvent.click(within(picker).getByRole('button', { name: 'Use this role' }))
    await waitFor(() => expect(reads()).toEqual({ projects: before.projects + 1, index: before.index + 1, chart: before.chart + 1, logs: before.logs + 1 }))
    expect(screen.queryByTestId('sls-context')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('the chart alone refused with no reason: no permission is known, so the same note (重试, 切换角色) and not the chart\'s; the logs stay', async () => {
    tauri.answer = answerSls({ sls_histogram: () => { throw unexplained } })
    await open()
    const note = await screen.findByTestId('sls-problem')
    expect(note.dataset.code).toBe('ROLE_REFUSED')
    expect(within(note).getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(within(note).getByRole('button', { name: 'Switch role' })).toBeTruthy()
    await waitFor(() => expect(screen.getAllByTestId('sls-log').length).toBe(3))
    expect(screen.queryByTestId('sls-chart-denied')).toBeNull()
    expect(screen.getByTestId('sls-total').textContent).toBe('Total unavailable')
    expect(within(screen.getByTestId('sls-histogram')).queryByRole('group')).toBeNull()
    expect(screen.getByTestId('sls-count').textContent).toBe('3 on this page')
  })

  it('the AccessKey path keeps its own note and its way to fix the key', async () => {
    status = undefined
    const rejected: OpsError = { code: 'CREDENTIALS_REJECTED', message_zh: 'SLS 拒绝了 AccessKey', message_en: 'SLS rejected the AccessKey: the ID or secret is wrong or disabled', retryable: false }
    tauri.answer = answerSls({ sls_histogram: () => { throw rejected }, sls_logs: () => { throw rejected } })
    await open()
    const note = await screen.findByTestId('sls-problem')
    expect(note.textContent).toContain('SLS rejected the AccessKey')
    expect(screen.queryByTestId('ops-role-switch')).toBeNull()
    expect(screen.queryByTestId('sls-role')).toBeNull()
    expect(screen.queryByTestId('ops-fix-here') ?? note.querySelector('a')).not.toBeNull()
  })
})

// Owner 2026-12-30 (after a restart the page said the role may not read, a minute later the same reads worked): a
// refusal is read again quietly, about 2 s, 5 s, 15 s, then every 30 s up to about 2 minutes, saying only 正在重试…;
// a refusal that lasts is said as above; the owner's own search starts the waits over; a bad query is said at once.
describe('a refusal read again quietly', () => {
  /** Refused the first `times` reads of `cmd`, then answered as usual. */
  const refusedFor = (cmd: string, times: number, error: OpsError = roleDenied([])): Patch => {
    let n = 0
    return { [cmd]: (a) => { if (n++ < times) throw error; return answerSls()(cmd, { args: a }) } }
  }
  beforeEach(() => {
    setRefusalDelaysForTests()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(NOW)
  })

  it('the logs and the chart refused, then read: no red box, only 正在重试… while it waits', async () => {
    tauri.answer = answerSls({ ...refusedFor('sls_logs', 2), ...refusedFor('sls_histogram', 1) })
    await open()
    const line = await screen.findByTestId('sls-retrying')
    expect(line.textContent).toBe('Retrying…')
    expect(line).toHaveAttribute('role', 'status')
    expect(screen.queryByTestId('sls-problem')).toBeNull()
    await pass(2_000)
    expect(count('sls_logs')).toBe(2)
    expect(screen.queryByTestId('sls-problem')).toBeNull()
    expect(screen.getByTestId('sls-retrying')).toBeTruthy()
    await pass(5_000)
    await waitFor(() => expect(screen.getAllByTestId('sls-log').length).toBe(3))
    expect(screen.queryByTestId('sls-retrying')).toBeNull()
    expect(screen.queryByTestId('sls-problem')).toBeNull()
    expect(screen.getByTestId('sls-total').textContent).toBe('Logs: 3')
    expect(reads()).toMatchObject({ chart: 2, logs: 3 })
  })

  it('a refusal that lasts about 2 minutes: then the red box as before, 7 reads each, and no more', async () => {
    tauri.answer = answerSls({ sls_histogram: () => { throw roleDenied([ABLE]) }, sls_logs: () => { throw roleDenied([ABLE]) } })
    await open()
    await screen.findByTestId('sls-retrying')
    await pass(111_000)
    expect(screen.queryByTestId('sls-problem')).toBeNull()
    expect(screen.getByTestId('sls-retrying')).toBeTruthy()
    expect(reads()).toMatchObject({ chart: 6, logs: 6 })
    await pass(1_500)
    const note = await screen.findByTestId('sls-problem')
    expect(note.dataset.code).toBe('ROLE_DENIED')
    expect(within(note).getByTestId('ops-role-switch')).toBeTruthy()
    expect(screen.queryByTestId('sls-retrying')).toBeNull()
    expect(reads()).toMatchObject({ chart: 7, logs: 7 })
    await pass(300_000)
    expect(reads()).toMatchObject({ chart: 7, logs: 7 })
  })

  it('自动刷新 on a refusal that lasted: the red box stays said while the timer reads again, not hidden by 正在重试…', async () => {
    tauri.answer = answerSls({ sls_histogram: () => { throw roleDenied([ABLE]) }, sls_logs: () => { throw roleDenied([ABLE]) } })
    await open()
    await pass(112_500)
    await screen.findByTestId('sls-problem')
    fireEvent.click(screen.getByTestId('sls-auto'))
    fireEvent.click(screen.getByTestId('sls-auto-5'))
    await pass(5_500)
    expect(reads()).toMatchObject({ chart: 8, logs: 8 })
    for (let s = 0; s < 120; s += 10) {
      await pass(10_000)
      expect(screen.getByTestId('sls-problem').dataset.code).toBe('ROLE_DENIED')
      expect(screen.queryByTestId('sls-retrying')).toBeNull()
    }
  })

  it('the owner\'s search (and its 重试) starts the waits over: the red box only 2 minutes after it, the old waits read nothing', async () => {
    tauri.answer = answerSls({ sls_histogram: () => { throw roleDenied([]) }, sls_logs: () => { throw roleDenied([]) } })
    await open()
    await pass(7_500) // reads at 0, 2 s and 7 s: the next waits 15 s
    expect(count('sls_logs')).toBe(3)
    fireEvent.click(screen.getByTestId('sls-run'))
    await waitFor(() => expect(count('sls_logs')).toBe(4))
    await pass(100_000)
    // Only the new search's reads (at +2, +7, +22, +52, +82 s), none of the old one's.
    expect(count('sls_logs')).toBe(9)
    expect(screen.queryByTestId('sls-problem')).toBeNull()
    await pass(13_000)
    const note = await screen.findByTestId('sls-problem')
    expect(count('sls_logs')).toBe(10)
    // 重试 on the red box: quiet again, and its own 2 minutes.
    fireEvent.click(within(note).getByRole('button', { name: 'Retry' }))
    await screen.findByTestId('sls-retrying')
    expect(screen.queryByTestId('sls-problem')).toBeNull()
    await waitFor(() => expect(count('sls_logs')).toBe(11))
  })

  it('another role picked while it waits (the top bar): the page is read anew as that role, the old waits read nothing', async () => {
    tauri.answer = answerSls({ ...overIpc, ...refusedAsMonitoring('sls_histogram', 'sls_logs') })
    await open()
    await screen.findByTestId('sls-retrying')
    const before = reads()
    fireEvent.click(screen.getByTestId('sls-role'))
    fireEvent.click((await screen.findAllByTestId('sls-role-option'))[1]!)
    await waitFor(() => expect(screen.getAllByTestId('sls-log').length).toBe(3))
    expect(screen.queryByTestId('sls-retrying')).toBeNull()
    const after = reads()
    expect(after.logs).toBe(before.logs + 1)
    await pass(120_000)
    expect(reads()).toEqual(after)
    expect(screen.queryByTestId('sls-problem')).toBeNull()
  })

  it('a bad query is said at once and read once', async () => {
    const bad: OpsError = { code: 'QUERY_ERROR', message_zh: '查询语句写错了', message_en: 'The query is not valid', retryable: false }
    tauri.answer = answerSls({ sls_histogram: () => { throw bad }, sls_logs: () => { throw bad } })
    await open()
    expect((await screen.findByTestId('sls-problem')).dataset.code).toBe('QUERY_ERROR')
    expect(screen.queryByTestId('sls-retrying')).toBeNull()
    await pass(120_000)
    expect(reads()).toMatchObject({ chart: 1, logs: 1 })
  })

  it('the chart refused (chartDenied) is read again too: drawn once it is allowed, its note never shown meanwhile', async () => {
    let n = 0
    tauri.answer = answerSls({ sls_histogram: (a) => (n++ < 2 ? { buckets: [], total: 474, complete: true, chartDenied: roleDenied([ABLE]) } : answerSls()('sls_histogram', { args: a })) })
    await open()
    await waitFor(() => expect(screen.getAllByTestId('sls-log').length).toBe(3))
    await screen.findByTestId('sls-retrying')
    expect(screen.queryByTestId('sls-chart-denied')).toBeNull()
    await pass(7_000)
    await waitFor(() => expect(screen.getAllByTestId('sls-bar').length).toBe(1))
    expect(screen.queryByTestId('sls-chart-denied')).toBeNull()
    expect(screen.queryByTestId('sls-retrying')).toBeNull()
    expect(count('sls_histogram')).toBe(3)
  })

  it('the logstore list refused, then read: 正在重试… where it is read, in Chinese, then the list', async () => {
    setLanguage('zh')
    tauri.answer = answerSls(refusedFor('sls_logstores', 2, unexplained))
    render(<OpsModule active />)
    await waitFor(() => expect(screen.getByTestId('sls-logstores-loading').textContent).toBe('正在重试…'))
    expect(screen.queryByTestId('sls-logstores-problem')).toBeNull()
    await pass(7_000)
    await waitFor(() => expect(screen.getAllByTestId('sls-logstore').map((one) => one.textContent)).toEqual(['gateway-prod']))
    expect(screen.queryByTestId('sls-logstores-problem')).toBeNull()
    expect(count('sls_logstores')).toBe(3)
  })

  it('the logstore list refused for good: the red box after the waits', async () => {
    tauri.answer = answerSls({ sls_logstores: () => { throw unexplained } })
    render(<OpsModule active />)
    await waitFor(() => expect(screen.getByTestId('sls-logstores-loading').textContent).toBe('Retrying…'))
    await pass(112_500)
    expect((await screen.findByTestId('sls-logstores-problem')).dataset.code).toBe('ROLE_REFUSED')
    expect(count('sls_logstores')).toBe(7)
  })
})
