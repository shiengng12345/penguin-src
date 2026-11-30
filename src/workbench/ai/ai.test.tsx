import { readFileSync } from 'node:fs'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}))
// Penguin's app storage and store read their values, saved requests and history at start: none here.
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return storageAtStart(cmd) ?? tauri.answer(cmd, args) }),
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => { tauri.listeners.set(name, handler); return () => tauri.listeners.delete(name) }),
}))

import manifest from '../../../packages/mcp/src/bridge-manifest.json'
import { setLanguage } from '../lib/i18n'
import { a, capabilityLabel } from './ai.strings'
import { AiAuditPanel } from './AiAuditPanel'
import { AiConfirmDialog, AiConfirmHost, ARM_MS, clientName } from './AiConfirmHost'
import { AiPermissionsPanel } from './AiPermissionsPanel'
import { SaseGate, SaseGatePage } from './SaseGate'
import { lastOutage, SaseSettingsPanel } from './SaseSettingsPanel'
import type { AuditEntry, CapabilityRow, ConfirmRequest, GateStatus } from './aiApi'

const request = (patch: Partial<ConfirmRequest> = {}): ConfirmRequest => ({
  id: 'r1',
  client: 'claude-code 2.1.0',
  tool: 'argocd_sync',
  capability: 'argocd.sync',
  site: 'CP',
  env: 'QAT',
  summary: { title: '同步 fpms-nt', target: 'fpms-nt', operation: '同步到 0e24814，不删除多余资源', payloadPreview: '', diff: null, aiReason: '修复 ccms-rollout 一直重启的问题后重新部署' },
  timeoutSeconds: 300,
  canRemember: true,
  ...patch,
})

/** Past the arming delay, then a real press and click (a click carries detail 1). */
function press(element: HTMLElement): void {
  act(() => { vi.advanceTimersByTime(ARM_MS) })
  fireEvent.pointerDown(element)
  fireEvent.click(element, { detail: 1 })
}

beforeEach(() => {
  tauri.calls = []
  tauri.answer = () => undefined
  tauri.listeners.clear()
  setLanguage('zh')
})
afterEach(() => { cleanup(); setLanguage('en'); vi.useRealTimers() })

describe('the confirm dialog', () => {
  it('shows site and environment, the operation and the AI reason, as the approved mock does', () => {
    const onAnswer = vi.fn()
    render(<AiConfirmDialog waiting={{ request: request(), until: Date.now() + 300_000 }} more={0} now={Date.now()} onAnswer={onAnswer} />)
    expect(screen.getByTestId('ai-confirm-title').textContent).toBe('claude-code 想同步 fpms-nt')
    expect(screen.getByText('通过 MCP 发起，等你确认')).toBeTruthy()
    expect(screen.getByTestId('ai-confirm-place').textContent).toContain('CP，QAT')
    expect(screen.getByTestId('ai-confirm-operation').textContent).toContain('同步到 0e24814')
    expect(screen.getByTestId('ai-confirm-reason').textContent).toContain('修复 ccms-rollout')
    expect(screen.getByText('1 小时内同类操作不再询问')).toBeTruthy()
    expect(screen.getByTestId('ai-confirm-countdown').textContent).toContain('300 秒后自动拒绝')
    expect(document.activeElement).toBe(screen.getByTestId('ai-confirm-reject'))
  })

  it('allow carries the 1-hour choice; reject and Escape never do', () => {
    vi.useFakeTimers()
    const onAnswer = vi.fn()
    const { unmount } = render(<AiConfirmDialog waiting={{ request: request(), until: Date.now() + 1000 }} more={0} now={Date.now()} onAnswer={onAnswer} />)
    fireEvent.click(screen.getByTestId('ai-confirm-remember'))
    press(screen.getByTestId('ai-confirm-allow'))
    expect(onAnswer).toHaveBeenCalledWith(true, true)
    unmount()
    const second = vi.fn()
    render(<AiConfirmDialog waiting={{ request: request({ id: 'r2' }), until: Date.now() + 1000 }} more={2} now={Date.now()} onAnswer={second} />)
    fireEvent.click(screen.getByTestId('ai-confirm-remember'))
    fireEvent.keyDown(screen.getByTestId('ai-confirm'), { key: 'Escape' })
    expect(second).toHaveBeenCalledWith(false, false)
    expect(screen.getByTestId('ai-confirm-countdown').textContent).toContain('还有 2 个请求在等待')
  })

  it('a change shows the current and the proposed side by side; no site reads as not site specific', () => {
    render(<AiConfirmDialog waiting={{ request: request({ site: null, env: null, summary: { ...request().summary, diff: ['{"A":"1"}', '{"A":"2"}'], aiReason: null } }), until: Date.now() }} more={0} now={Date.now()} onAnswer={vi.fn()} />)
    const diff = screen.getByTestId('ai-confirm-diff')
    expect(diff.textContent).toContain('当前')
    expect(diff.textContent).toContain('{"A":"2"}')
    expect(screen.getByTestId('ai-confirm-place').textContent).toContain('不分站点')
    expect(screen.getByTestId('ai-confirm-reason').textContent).toContain('AI 没有说明理由')
  })

  it('the buttons arm only after a moment, and a click needs its own press after that', () => {
    vi.useFakeTimers()
    const onAnswer = vi.fn()
    render(<AiConfirmDialog waiting={{ request: request(), until: Date.now() + 300_000 }} more={0} now={Date.now()} onAnswer={onAnswer} />)
    const allow = screen.getByTestId('ai-confirm-allow')
    // A click that was on its way when this request replaced another one.
    fireEvent.pointerDown(allow)
    fireEvent.click(allow, { detail: 1 })
    expect(onAnswer).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(ARM_MS) })
    // Its press began before the buttons armed: still ignored.
    fireEvent.click(allow, { detail: 1 })
    expect(onAnswer).not.toHaveBeenCalled()
    fireEvent.pointerDown(allow)
    fireEvent.click(allow, { detail: 1 })
    expect(onAnswer).toHaveBeenCalledWith(true, false)
  })

  it('offers no 1-hour approval where Rust does not (Deny by default, destructive)', () => {
    vi.useFakeTimers()
    const onAnswer = vi.fn()
    render(<AiConfirmDialog waiting={{ request: request({ canRemember: false }), until: Date.now() + 300_000 }} more={0} now={Date.now()} onAnswer={onAnswer} />)
    expect(screen.queryByTestId('ai-confirm-remember')).toBeNull()
    expect(screen.getByTestId('ai-confirm-ai-supplied').textContent).toContain('由 AI 提供')
    press(screen.getByTestId('ai-confirm-allow'))
    expect(onAnswer).toHaveBeenCalledWith(true, false)
  })

  it('the host says it is ready, shows a request from Rust, and answers it', async () => {
    tauri.answer = (cmd) => (cmd === 'ai_confirm_ready' ? [] : true)
    render(<AiConfirmHost />)
    await waitFor(() => expect(tauri.calls.some((c) => c.cmd === 'ai_confirm_ready')).toBe(true))
    expect(tauri.listeners.has('ai-confirm')).toBe(true)
    act(() => tauri.listeners.get('ai-confirm')!({ payload: request() }))
    const allow = await screen.findByTestId('ai-confirm-allow')
    await new Promise((resolve) => setTimeout(resolve, ARM_MS + 50))
    fireEvent.pointerDown(allow)
    fireEvent.click(allow, { detail: 1 })
    expect(tauri.calls.find((c) => c.cmd === 'ai_confirm_respond')!.args).toEqual({ id: 'r1', approve: true, rememberHour: false })
    await waitFor(() => expect(screen.queryByTestId('ai-confirm')).toBeNull())
  })

  it('a withdrawn request (timed out or cancelled in Rust) leaves the screen', async () => {
    tauri.answer = (cmd) => (cmd === 'ai_confirm_ready' ? [request({ id: 'early' })] : true)
    render(<AiConfirmHost />)
    await screen.findByTestId('ai-confirm')
    act(() => tauri.listeners.get('ai-confirm-withdrawn')!({ payload: 'early' }))
    await waitFor(() => expect(screen.queryByTestId('ai-confirm')).toBeNull())
  })

  it('shows the client by name, without its version', () => {
    expect(clientName('claude-code 2.1.0')).toBe('claude-code')
    expect(clientName('   ')).toBe('AI')
  })
})

const PERM_NAMES = ['deny', 'ask', 'allow'] as const

const rows = (): CapabilityRow[] => [
  { module: 'client', op: 'manage_packages', default: 'ask', needsSite: false, perm: 'ask', invalid: false, overrides: [], tools: ['install_package'] },
  { module: 'vault', op: 'read_value', default: 'deny', needsSite: true, perm: 'deny', invalid: false, overrides: [{ site: 'CP', env: 'QAT', perm: 'allow' }], tools: ['vault_read'] },
  { module: 'vault', op: 'list', default: 'allow', needsSite: true, perm: 'allow', invalid: true, overrides: [], tools: ['vault_list'] },
]

describe('AI permissions', () => {
  it('lists every operation by module with its three choices, and saves a choice', async () => {
    tauri.answer = (cmd) => (cmd === 'ai_permissions_list' ? rows() : cmd === 'sites_list' ? [] : undefined)
    render(<AiPermissionsPanel />)
    await screen.findByTestId('ai-permissions')
    expect(screen.getByText('读取键名和版本')).toBeTruthy()
    expect(screen.getByText('不含值，值只在 Vault 页面给你看')).toBeTruthy()
    // The whole table at a glance: how many of each.
    expect(PERM_NAMES.map((perm) => screen.getByTestId(`ai-perm-count-${perm}`).textContent)).toEqual(['1禁止', '1先问我', '1允许'])
    expect([...screen.getByTestId('ai-permissions').querySelectorAll('[data-testid^="ai-perm-module-"]')].map((card) => card.getAttribute('aria-label'))).toEqual(['Client', 'Vault'])
    const row = screen.getByTestId('ai-perm-switch-vault.read_value')
    expect(row.querySelector('[aria-checked="true"]')!.textContent).toBe('禁止')
    fireEvent.click(row.querySelector('[data-perm="ask"]')!)
    await waitFor(() => expect(tauri.calls.find((c) => c.cmd === 'ai_permission_set')!.args).toEqual({ module: 'vault', op: 'read_value', site: null, env: null, perm: 'ask' }))
    expect(screen.getByTestId('ai-perm-vault.list').textContent).toContain('无法识别')
    // The page claims only what Penguin's own tools do: nothing about what else can read this computer.
    expect(screen.getByTestId('ai-permissions').textContent).toContain('Penguin 的 AI 工具不会把你存的令牌和密码交给 AI')
  })

  it('a choice that is not the default is marked, with the way back to it', async () => {
    const changed = rows().map((row) => (row.op === 'read_value' ? { ...row, perm: 'allow' as const } : row))
    tauri.answer = (cmd) => (cmd === 'ai_permissions_list' ? changed : cmd === 'sites_list' ? [] : undefined)
    render(<AiPermissionsPanel />)
    const row = await screen.findByTestId('ai-perm-vault.read_value')
    expect(row.textContent).toContain('已改')
    expect(screen.getByTestId('ai-perm-client.manage_packages').textContent).not.toContain('已改')
    expect(screen.queryByTestId('ai-perm-reset-client.manage_packages')).toBeNull()
    const reset = screen.getByTestId('ai-perm-reset-vault.read_value')
    expect(reset.getAttribute('aria-label')).toBe('把「读取键名和版本」改回默认（禁止）')
    fireEvent.click(reset)
    await waitFor(() => expect(tauri.calls.find((c) => c.cmd === 'ai_permission_reset')!.args).toEqual({ module: 'vault', op: 'read_value', site: null, env: null }))
  })

  it('the search and the filter narrow the table; a module with nothing left is not drawn', async () => {
    tauri.answer = (cmd) => (cmd === 'ai_permissions_list' ? rows() : cmd === 'sites_list' ? [] : undefined)
    render(<AiPermissionsPanel />)
    await screen.findByTestId('ai-permissions')
    const shown = (): string[] => [...screen.getByTestId('ai-permissions').querySelectorAll('[data-testid^="ai-perm-switch-"]')].map((one) => one.getAttribute('data-testid')!.replace('ai-perm-switch-', ''))
    expect(shown()).toEqual(['client.manage_packages', 'vault.read_value', 'vault.list'])
    const show = within(screen.getByTestId('ai-perm-show'))
    fireEvent.click(show.getByRole('radio', { name: '禁止' }))
    expect(shown()).toEqual(['vault.read_value'])
    expect(screen.queryByTestId('ai-perm-module-client')).toBeNull()
    // 改过的: a choice off its default, or an operation with a site set apart.
    fireEvent.click(show.getByRole('radio', { name: '改过的' }))
    expect(shown()).toEqual(['vault.read_value'])
    fireEvent.click(show.getByRole('radio', { name: '全部' }))
    const search = screen.getByTestId('ai-perm-search') as HTMLInputElement
    expect(search.placeholder).toBe('')
    // An MCP tool's name finds its operation.
    fireEvent.change(search, { target: { value: 'install_package' } })
    expect(shown()).toEqual(['client.manage_packages'])
    fireEvent.change(search, { target: { value: 'nothing-like-this' } })
    expect(screen.getByTestId('ai-perm-none').textContent).toBe('没有符合的操作。')
  })

  it('an operation tied to a site opens to its per-site settings: change one, remove one, set a site apart', async () => {
    tauri.answer = (cmd) => (cmd === 'ai_permissions_list' ? rows() : cmd === 'sites_list' ? [{ key: 'NP', environments: [{ env: 'UAT', vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null }] }] : undefined)
    render(<AiPermissionsPanel />)
    const opener = await screen.findByTestId('ai-perm-open-vault.read_value')
    // Said before it is opened: one place is set apart.
    expect(opener.textContent).toBe('1 处另设')
    expect(screen.getByTestId('ai-perm-open-vault.list').textContent).toBe('按站点')
    fireEvent.click(opener)
    const detail = screen.getByTestId('ai-perm-detail-vault.read_value')
    expect(detail.textContent).toContain('默认：禁止')
    expect(detail.textContent).toContain('MCP 工具：vault_read')
    const override = screen.getByTestId('ai-perm-override-vault.read_value-CP × QAT')
    expect(override.querySelector('[aria-checked="true"]')!.textContent).toBe('允许')
    fireEvent.click(within(override).getByRole('button', { name: '移除 CP × QAT 的单独设置' }))
    await waitFor(() => expect(tauri.calls.find((c) => c.cmd === 'ai_permission_reset')!.args).toEqual({ module: 'vault', op: 'read_value', site: 'CP', env: 'QAT' }))
    const adder = await screen.findByTestId('ai-perm-add-vault.read_value')
    fireEvent.click(within(adder).getByRole('button', { name: /站点/ }))
    fireEvent.click(await screen.findByRole('option', { name: 'NP' }))
    fireEvent.click(within(adder).getByRole('button', { name: /环境/ }))
    fireEvent.click(await screen.findByRole('option', { name: 'UAT' }))
    fireEvent.click(within(adder).getByRole('button', { name: '单独设置' }))
    await waitFor(() => expect(tauri.calls.filter((c) => c.cmd === 'ai_permission_set').at(-1)!.args).toEqual({ module: 'vault', op: 'read_value', site: 'NP', env: 'UAT', perm: 'deny' }))
    // An operation not tied to a site opens to its details only: no per-site rows.
    fireEvent.click(screen.getByTestId('ai-perm-open-client.manage_packages'))
    expect(screen.getByTestId('ai-perm-detail-client.manage_packages').textContent).toContain('MCP 工具：install_package')
    expect(screen.queryByTestId('ai-perm-add-client.manage_packages')).toBeNull()
  })

  it('sending says it always asks, and a refused Allow says why in the page\'s words', async () => {
    const send: CapabilityRow = { module: 'broker', op: 'send', default: 'ask', needsSite: false, perm: 'ask', invalid: false, overrides: [], tools: ['broker_send_execute'] }
    tauri.answer = (cmd) => {
      // What Rust answers (ai_permission_set): Allow is refused for an operation that always asks.
      if (cmd === 'ai_permission_set') throw 'ALWAYS_ASKS: this operation always asks you first; it cannot be set to Allow'
      return cmd === 'ai_permissions_list' ? [send] : cmd === 'sites_list' ? [] : undefined
    }
    // jsdom does not scroll: record what the page brings into view.
    const shownAt: Element[] = []
    Element.prototype.scrollIntoView = function (this: Element) { shownAt.push(this) }
    render(<AiPermissionsPanel />)
    expect((await screen.findByTestId('ai-perm-broker.send')).textContent).toContain('发送消息（每次都会先问你）')
    const choice = screen.getByTestId('ai-perm-switch-broker.send')
    fireEvent.click(choice.querySelector('[data-perm="allow"]')!)
    const why = await screen.findByText('这一项每次都会先问你，不能设成「允许」。')
    // It is said above the modules, far from the row pressed near the page's end: the page goes to it.
    await waitFor(() => expect(shownAt).toContain(why))
    expect(choice.querySelector('[aria-checked="true"]')!.textContent).toBe('先问我')
  })
})

const entry = (patch: Partial<AuditEntry>): AuditEntry => ({
  id: 1, at: Date.UTC(2026, 10, 23, 8), client: 'claude-code 2.1.0', tool: 'install_package', capability: 'client.manage_packages', site: null, env: null,
  title: '安装 @snsoft/a-grpc@1', target: 'Client grpc packages', operation: 'npm install', payloadShape: '{"packageSpec":"<string>"}', aiReason: '需要它',
  decision: 'approved', outcome: 'ok', errorCode: null, durationMs: 1200, ...patch,
})

describe('AI activity', () => {
  const day = { total: 12, done: 9, rejected: 1, blocked: 0, failed: 2, hours: Array.from({ length: 24 }, (_, hour) => ({ total: hour === 9 ? 12 : 0, problems: hour === 9 ? 3 : 0 })) }
  const answers = (rows: AuditEntry[]) => (cmd: string): unknown => (cmd === 'ai_audit_list' ? { entries: rows, limit: 50, offset: 0, total: rows.length } : cmd === 'ai_audit_summary' ? day : undefined)

  it('says the day in one sentence, draws its hours, and lists each call with what became of it', async () => {
    tauri.answer = answers([entry({}), entry({ id: 2, decision: 'denied', outcome: 'error', errorCode: 'PERMISSION_DENIED' }), entry({ id: 3, decision: 'invalid', outcome: 'error' })])
    render(<AiAuditPanel />)
    const items = await screen.findAllByTestId('ai-audit-row')
    expect(items.map((i) => i.dataset.problem)).toEqual(['false', 'true', 'true'])
    expect(items[0]!.textContent).toContain('完成')
    expect(items[1]!.textContent).toContain('权限禁止')
    // A call stopped before it ran is refused, not failed, although Rust ends both with the outcome `error`.
    expect(items[1]!.textContent).not.toContain('失败')
    expect(items[2]!.textContent).toContain('失败：参数不对')
    // The day: 完成 is always said, a group with nothing in it is left out.
    await waitFor(() => expect(screen.getByTestId('ai-audit-day').textContent).toBe('今天 AI 用了 Penguin 12 次：9 次完成，1 次被你拒绝，2 次失败。'))
    expect(screen.getAllByTestId('ai-audit-bar').map((bar) => [bar.getAttribute('title'), bar.dataset.problems])).toEqual([['9 点：12 次', '3']])
    // "Today" is the owner's day: counted from midnight on this computer's clock.
    expect(tauri.calls.find((c) => c.cmd === 'ai_audit_summary')!.args).toEqual({ since: new Date().setHours(0, 0, 0, 0) })
  })

  it('a row opens to its details: the tool, the AI\'s reason and the names of the arguments, never a value', async () => {
    tauri.answer = answers([entry({})])
    render(<AiAuditPanel />)
    const row = await screen.findByTestId('ai-audit-row')
    expect(row.textContent).not.toContain('需要它')
    const toggle = within(row).getByRole('button')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    const detail = screen.getByTestId('ai-audit-detail')
    for (const shown of ['install_package', 'npm install', '需要它', '{"packageSpec":"<string>"}']) expect(detail.textContent).toContain(shown)
    fireEvent.click(toggle)
    expect(screen.queryByTestId('ai-audit-detail')).toBeNull()
  })

  it('the filter asks Rust for the calls that were refused, or that failed; the search field carries no hint text', async () => {
    tauri.answer = answers([entry({})])
    render(<AiAuditPanel />)
    await screen.findByTestId('ai-audit-row')
    const asked = (): unknown => tauri.calls.filter((c) => c.cmd === 'ai_audit_list').at(-1)!.args
    fireEvent.click(within(screen.getByTestId('ai-audit-kind')).getByRole('radio', { name: '被拒绝' }))
    await waitFor(() => expect(asked()).toEqual({ query: { limit: 50, offset: 0, kind: 'refused', text: undefined } }))
    fireEvent.click(within(screen.getByTestId('ai-audit-kind')).getByRole('radio', { name: '失败' }))
    await waitFor(() => expect(asked()).toEqual({ query: { limit: 50, offset: 0, kind: 'failed', text: undefined } }))
    const search = screen.getByTestId('ai-audit-search') as HTMLInputElement
    expect([search.placeholder, search.getAttribute('aria-label')]).toEqual(['', '搜索工具、目标或 AI 工具的名字'])
    fireEvent.change(search, { target: { value: ' vault ' } })
    await waitFor(() => expect(asked()).toEqual({ query: { limit: 50, offset: 0, kind: 'failed', text: 'vault' } }))
  })

  it('with no call at all it says so; a day whose counts cannot be read leaves the list as it is', async () => {
    tauri.answer = (cmd) => { if (cmd === 'ai_audit_summary') throw new Error('database is locked'); return cmd === 'ai_audit_list' ? { entries: [], limit: 50, offset: 0, total: 0 } : undefined }
    render(<AiAuditPanel />)
    expect((await screen.findByTestId('ai-audit-empty')).textContent).toBe('还没有 AI 调用记录。')
    expect(screen.queryByTestId('ai-audit-day')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

const gate = (patch: Partial<GateStatus>): GateStatus => ({
  phase: 'blocked', open: false, failures: 3, overrideUntil: null, overrideAvailableAt: 1_000_000, lastRoundAt: 1, saseRunning: true,
  targets: [{ target: 'jenkins.example.test:80', dns: { Err: 'DNS failed' }, addrs: [], ok: false }], roundEverySeconds: 5, timeline: [], ...patch,
})

describe('the SASE gate', () => {
  it('blocks the whole app with the page of the approved mock', async () => {
    tauri.answer = (cmd) => (cmd === 'sase_gate_status' ? gate({}) : undefined)
    render(<SaseGate><button type="button" data-testid="inside">app</button></SaseGate>)
    const page = await screen.findByTestId('sase-gate')
    expect(page.textContent).toContain('请先连接 SASE')
    expect(page.textContent).toContain('Penguin 用到的服务都在公司内网')
    expect(screen.getByTestId('sase-gate-app').textContent).toBe('SASE 已打开')
    expect(screen.getByTestId('sase-gate-intranet').textContent).not.toContain('example.test')
    expect(page.textContent).toContain('每 5 秒自动检查一次')
    expect(screen.getByTestId('inside').closest('[inert]')).not.toBeNull()
    fireEvent.click(screen.getByTestId('sase-gate-open'))
    await waitFor(() => expect(tauri.calls.some((c) => c.cmd === 'sase_gate_open_sase')).toBe(true))
  })

  it('opens at once when Rust says so', async () => {
    tauri.answer = (cmd) => (cmd === 'sase_gate_status' ? gate({}) : undefined)
    render(<SaseGate><span data-testid="inside">app</span></SaseGate>)
    await screen.findByTestId('sase-gate')
    act(() => tauri.listeners.get('sase-gate')!({ payload: gate({ phase: 'open', open: true, failures: 0, overrideAvailableAt: null }) }))
    await waitFor(() => expect(screen.queryByTestId('sase-gate')).toBeNull())
    expect(screen.getByTestId('inside').closest('[inert]')).toBeNull()
  })

  it('does not block before the first answer or while checking', async () => {
    tauri.answer = (cmd) => (cmd === 'sase_gate_status' ? gate({ phase: 'checking', overrideAvailableAt: null }) : undefined)
    render(<SaseGate><span data-testid="inside">app</span></SaseGate>)
    await waitFor(() => expect(tauri.calls.some((c) => c.cmd === 'sase_gate_status')).toBe(true))
    expect(screen.queryByTestId('sase-gate')).toBeNull()
  })

  it('"use anyway" appears only once Rust allows it (8 s after the block)', () => {
    const onStatus = vi.fn()
    const { rerender } = render(<SaseGatePage status={gate({ overrideAvailableAt: 10_000 })} onStatus={onStatus} now={9_999} />)
    expect(screen.queryByTestId('sase-gate-override')).toBeNull()
    expect(screen.getByTestId('sase-gate-diagnostics').textContent).toBe('复制诊断信息')
    rerender(<SaseGatePage status={gate({ overrideAvailableAt: 10_000 })} onStatus={onStatus} now={10_000} />)
    expect(screen.getByTestId('sase-gate-override').textContent).toBe('仍要使用（本次）')
  })

  it('says when SASE itself is not open', () => {
    render(<SaseGatePage status={gate({ saseRunning: false })} onStatus={vi.fn()} now={0} />)
    expect(screen.getByTestId('sase-gate-app').textContent).toBe('SASE 没有打开')
  })

  it('settings say targets count only inside the SASE ranges the user saved, with nothing built in (review F1)', () => {
    setLanguage('zh')
    expect(a('sase.ranges')).not.toContain('仅用于诊断')
    expect(a('sase.ranges_help')).toContain('必须解析到这些网段里的地址才算')
    for (const key of ['sase.ranges_help', 'sase.targets_help'] as const) expect(a(key)).not.toMatch(/内置|197\.18/)
    setLanguage('en')
    expect(a('sase.ranges')).not.toContain('diagnostics only')
    expect(a('sase.ranges_help')).toContain('counts only at an address inside these ranges')
    for (const key of ['sase.ranges_help', 'sase.targets_help'] as const) expect(a(key)).not.toMatch(/built-in|197\.18/i)
    setLanguage('zh')
  })

  it('says the check blocks nothing while no range is saved; a range is added as a chip and saved with the bar', async () => {
    let ranges: string[] = []
    tauri.answer = (cmd, args) => {
      if (cmd === 'sase_gate_config_get') return { ranges, extraTargets: [] }
      if (cmd === 'sase_gate_config_set') { ranges = (args as { config: { ranges: string[] } }).config.ranges; return { ranges, extraTargets: [] } }
      return undefined
    }
    render(<SaseSettingsPanel />)
    expect((await screen.findByTestId('sase-settings-not-set-up')).textContent).toContain('检查不会拦截任何操作')
    expect(screen.getByTestId('sase-settings-status').textContent).toBe('还没设置')
    // Nothing is built in or hinted: no range, no host, no text inside the fields.
    expect(screen.queryAllByTestId('sase-settings-ranges-chip')).toHaveLength(0)
    const field = screen.getByTestId('sase-settings-ranges-input') as HTMLInputElement
    expect([field.value, field.placeholder]).toEqual(['', ''])
    expect((screen.getByTestId('sase-settings-targets-input') as HTMLInputElement).placeholder).toBe('')
    // Nothing to save yet: the bar is out of reach.
    expect(screen.getByTestId('sase-settings-save').closest('[inert]')).not.toBeNull()
    fireEvent.change(field, { target: { value: ' 10.0.0.0/8 ' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(screen.getAllByTestId('sase-settings-ranges-chip').map((chip) => chip.textContent)).toEqual(['10.0.0.0/8'])
    expect(field.value).toBe('')
    // The same range twice is not added.
    fireEvent.change(field, { target: { value: '10.0.0.0/8' } })
    expect((screen.getByTestId('sase-settings-ranges-add') as HTMLButtonElement).disabled).toBe(true)
    expect(tauri.calls.some((c) => c.cmd === 'sase_gate_config_set')).toBe(false)
    expect(screen.getByTestId('sase-settings-save').closest('[inert]')).toBeNull()
    fireEvent.click(screen.getByTestId('sase-settings-save'))
    await waitFor(() => expect(screen.queryByTestId('sase-settings-not-set-up')).toBeNull())
    expect(tauri.calls.find((c) => c.cmd === 'sase_gate_config_set')!.args).toEqual({ config: { ranges: ['10.0.0.0/8'], extraTargets: [] } })
    await waitFor(() => expect(screen.getByTestId('sase-settings-save').closest('[inert]')).not.toBeNull())
  })

  it('放弃 puts the lists back as they are saved; what Rust refuses is said and nothing is lost', async () => {
    tauri.answer = (cmd) => {
      if (cmd === 'sase_gate_config_get') return { ranges: ['10.0.0.0/8'], extraTargets: ['git.example.test'] }
      if (cmd === 'sase_gate_config_set') throw new Error('not-a-range is not an address range')
      return undefined
    }
    render(<SaseSettingsPanel />)
    await waitFor(() => expect(screen.getAllByTestId('sase-settings-ranges-chip')).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: '移除 git.example.test' }))
    fireEvent.change(screen.getByTestId('sase-settings-ranges-input'), { target: { value: 'not-a-range' } })
    fireEvent.click(screen.getByTestId('sase-settings-ranges-add'))
    fireEvent.click(screen.getByTestId('sase-settings-save'))
    expect((await screen.findByTestId('sase-settings-error')).textContent).toContain('not-a-range is not an address range')
    expect(screen.getAllByTestId('sase-settings-ranges-chip')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: '放弃' }))
    expect(screen.getAllByTestId('sase-settings-ranges-chip').map((chip) => chip.textContent)).toEqual(['10.0.0.0/8'])
    expect(screen.getAllByTestId('sase-settings-targets-chip').map((chip) => chip.textContent)).toEqual(['git.example.test'])
    expect(screen.queryByTestId('sase-settings-error')).toBeNull()
  })

  it('draws the check as it runs: the state, what answered, the last rounds and the last time it dropped', async () => {
    const at = Date.now()
    const rounds = [true, true, false, false, true, true].map((ok, index) => ({ at: at - (5 - index) * 5000, ok }))
    tauri.answer = (cmd) => {
      if (cmd === 'sase_gate_config_get') return { ranges: ['10.0.0.0/8'], extraTargets: [] }
      if (cmd === 'sase_gate_status') return gate({ phase: 'open', open: true, failures: 0, timeline: rounds, targets: [{ target: 'vault.example.test:443', dns: { Ok: ['10.1.2.3'] }, addrs: [{ addr: '10.1.2.3:443', inRange: true, tcp: 'connected' }], ok: true }, { target: 'argo.example.test:443', dns: { Err: 'DNS failed' }, addrs: [], ok: false }] })
      return undefined
    }
    render(<SaseSettingsPanel />)
    await waitFor(() => expect(screen.getByTestId('sase-settings-hero').dataset.phase).toBe('open'))
    expect(screen.getByTestId('sase-settings-status').textContent).toBe('已连通')
    expect(screen.getByTestId('sase-settings-lead').textContent).toContain('你填的 2 个内网地址里，1 个连得上。')
    expect(screen.getByTestId('sase-settings-lead').textContent).toContain('每 5 秒检查一次')
    expect([...screen.getByTestId('sase-settings-history').querySelectorAll('i')].map((bar) => bar.dataset.ok)).toEqual(['true', 'true', 'false', 'false', 'true', 'true'])
    expect(screen.getByTestId('sase-settings-outage').textContent).toMatch(/断开了 10 秒$/)
    // The owner's own addresses, each with how it stands: which one does not answer is not a guess.
    const checked = screen.getByTestId('sase-settings-checked')
    expect(checked.textContent).toContain('vault.example.test:443连通')
    expect(checked.textContent).toContain('argo.example.test:443不通')
    // Rust's next status is followed as it comes.
    act(() => tauri.listeners.get('sase-gate')!({ payload: gate({ phase: 'blocked', failures: 3, timeline: [...rounds, { at: at + 5000, ok: false }] }) }))
    await waitFor(() => expect(screen.getByTestId('sase-settings-status').textContent).toBe('未连通'))
    expect(screen.getByTestId('sase-settings-lead').textContent).toContain('连续 3 次都连不上内网。')
  })

  it('the last outage is the last run of misses that has ended', () => {
    const rounds = (pattern: string): Array<{ at: number; ok: boolean }> => [...pattern].map((mark, index) => ({ at: index * 5000, ok: mark === '1' }))
    expect(lastOutage(rounds('111111'))).toBeNull()
    expect(lastOutage(rounds('110011'))).toEqual({ at: 10_000, seconds: 10 })
    // Still down: that is the state itself, not a past outage; an earlier one that ended is still said.
    expect(lastOutage(rounds('111100'))).toBeNull()
    expect(lastOutage(rounds('101100'))).toEqual({ at: 5000, seconds: 5 })
    expect(lastOutage(rounds('001111'))).toBeNull() // began before what is kept: no time to say
  })
})

describe('words', () => {
  it('every capability the app serves has its row label in both languages', () => {
    for (const capability of manifest.capabilities) {
      for (const language of ['zh', 'en'] as const) {
        setLanguage(language)
        const { label } = capabilityLabel(capability.id)
        expect(label, capability.id).not.toBe(capability.id)
        expect(label.length, capability.id).toBeGreaterThan(0)
      }
    }
  })

  it('English is one switch away', () => {
    setLanguage('en')
    expect(a('gate.title')).toBe('Connect SASE first')
    expect(a('confirm.allow')).toBe('Allow once')
  })
})

// The gate at the approved login gate's size, with motion option B「活泼」(owner 2026-11-28).
describe('the SASE gate, enlarged, with motion B', () => {
  const media = (reduce: boolean): void => {
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: (query: string) => ({ matches: reduce && query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} }) })
  }
  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve() }) }
  const classOf = (id: string): string => screen.getByTestId(id).getAttribute('class') ?? ''
  const opened = gate({ phase: 'open', open: true, failures: 0, overrideAvailableAt: null })
  afterEach(() => { delete (window as { matchMedia?: unknown }).matchMedia })

  /** The gate up, blocked, with 仍要使用 showing (8 s passed), under fake timers. */
  async function blockedGate(): Promise<void> {
    vi.useFakeTimers({ now: 2_000_000 })
    tauri.answer = (cmd) => (cmd === 'sase_gate_status' ? gate({ overrideAvailableAt: 1_000_000, lastRoundAt: 1_999_000 }) : undefined)
    render(<SaseGate><button type="button" data-testid="inside">app</button></SaseGate>)
    await vi.waitFor(async () => { await flush(); screen.getByTestId('sase-gate') })
  }

  it('is as big as the approved login gate: 560 px column, 150 px penguin, 32/17 px words, 44 px buttons, 14 px small text', () => {
    render(<SaseGatePage status={gate({ overrideAvailableAt: 0 })} onStatus={vi.fn()} now={1} />)
    const sheet = screen.getByRole('alertdialog')
    expect(sheet.className).toContain('w-[560px]')
    expect(classOf('sase-gate-mascot')).toMatch(/h-\[150px\] w-\[150px\]/)
    expect(screen.getByRole('heading').className).toMatch(/text-\[32px\]/)
    expect(sheet.querySelector('h1 + p')!.className).toMatch(/text-\[17px\]/)
    expect(classOf('sase-gate-card')).toMatch(/text-\[15px\]/)
    for (const id of ['sase-gate-recheck', 'sase-gate-open']) {
      expect(classOf(id)).toMatch(/(^| )h-11( |$)/)
      expect(classOf(id)).not.toContain('h-[34px]')
      expect(classOf(id)).toContain('text-[15px]')
      // The radius is the house token's, like every other button: no literal value.
      expect(classOf(id)).toContain('rounded-control')
      expect(classOf(id)).not.toMatch(/rounded-\[/)
    }
    expect(classOf('sase-gate-card')).toContain('rounded-card')
    expect(classOf('sase-gate-card')).not.toMatch(/rounded-\[/)
    // 14 px written out: the workbench's text-sm is 13 px.
    for (const id of ['sase-gate-override', 'sase-gate-diagnostics']) expect(classOf(id)).toContain('text-[14px]')
    expect(sheet.lastElementChild!.className).toContain('text-[14px]')
  })

  it('B: the page rises in, the penguin bobs and its sparkle glints; the line toward the next round is stepped', () => {
    media(false)
    render(<SaseGatePage status={gate({ lastRoundAt: Date.now() })} onStatus={vi.fn()} now={1} />)
    expect(classOf('sase-gate')).toContain('pg-gate-in')
    expect(classOf('sase-gate-mascot')).toContain('pg-gate-idle')
    expect(screen.getByTestId('sase-gate-glint')).toBeTruthy()
    expect(screen.getByTestId('sase-gate-round').style.getPropertyValue('--pg-round-steps')).toBe('50')
  })

  it('reads the line\'s start once per round: the page\'s every-second tick does not push it on', () => {
    media(false)
    vi.useFakeTimers({ now: 2_000_000 })
    const { rerender } = render(<SaseGatePage status={gate({ lastRoundAt: 1_998_800 })} onStatus={vi.fn()} />)
    const delay = (): string => screen.getByTestId('sase-gate-round').style.animationDelay
    expect(delay()).toBe('-1200ms')
    act(() => { vi.advanceTimersByTime(3000) })
    expect(delay()).toBe('-1200ms')
    rerender(<SaseGatePage status={gate({ lastRoundAt: 2_002_900 })} onStatus={vi.fn()} />)
    expect(delay()).toBe('-100ms')
  })

  it('connected: the card settles green, the penguin hops, the links stay put, the app is usable at once; then nothing is left running', async () => {
    media(false)
    await blockedGate()
    expect(screen.getByTestId('sase-gate-override')).toBeTruthy()
    act(() => tauri.listeners.get('sase-gate')!({ payload: opened }))
    expect(screen.getByTestId('inside').closest('[inert]')).toBeNull()
    expect(classOf('sase-gate')).toContain('pg-gate-leave')
    expect(classOf('sase-gate-card')).toContain('pg-done')
    expect(classOf('sase-gate-mascot')).toContain('pg-gate-hop')
    expect(screen.getByTestId('sase-gate-intranet').textContent).toBe('公司内网已连通')
    expect(screen.getByTestId('sase-gate-override')).toBeTruthy()
    expect(screen.queryByTestId('sase-gate-round')).toBeNull()
    expect(screen.queryByTestId('sase-gate-glint')).toBeNull()
    act(() => { vi.advanceTimersByTime(859) })
    expect(screen.queryByTestId('sase-gate')).not.toBeNull()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.queryByTestId('sase-gate')).toBeNull()
    act(() => { vi.advanceTimersByTime(1000) })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('opened by a wake\'s grace: the gate fades off without the green, as it was', async () => {
    media(false)
    await blockedGate()
    act(() => tauri.listeners.get('sase-gate')!({ payload: gate({ phase: 'checking', overrideAvailableAt: null }) }))
    expect(classOf('sase-gate')).toContain('pg-gate-leave')
    expect(classOf('sase-gate-card')).not.toContain('pg-done')
    expect(classOf('sase-gate-mascot')).not.toContain('pg-gate-hop')
    expect(screen.getByTestId('sase-gate-intranet').textContent).toBe('连不上公司内网')
    expect(screen.getByRole('heading').textContent).toBe('请先连接 SASE')
    act(() => { vi.advanceTimersByTime(280) })
    expect(screen.queryByTestId('sase-gate')).toBeNull()
  })

  it('reduced motion: none of the gate\'s own motion, no line; connected, it goes at once and every state still shows', async () => {
    media(true)
    await blockedGate()
    const gateEl = screen.getByTestId('sase-gate')
    expect(gateEl.outerHTML).not.toMatch(/pg-gate-(in|idle|hop|breathe)/)
    expect(screen.queryByTestId('sase-gate-glint')).toBeNull()
    expect(screen.queryByTestId('sase-gate-round')).toBeNull()
    expect(screen.getByTestId('sase-gate-app').textContent).toBe('SASE 已打开')
    act(() => tauri.listeners.get('sase-gate')!({ payload: opened }))
    expect(screen.queryByTestId('sase-gate')).toBeNull()
    act(() => { vi.advanceTimersByTime(1000) })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a hidden window pauses it: the page is marked, and the stylesheet pauses every animation under the mark', () => {
    media(false)
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    render(<SaseGatePage status={gate({})} onStatus={vi.fn()} now={1} />)
    expect(screen.getByTestId('sase-gate').hasAttribute('data-hidden')).toBe(false)
    hidden.mockReturnValue(true)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(screen.getByTestId('sase-gate').hasAttribute('data-hidden')).toBe(true)
    const css = readFileSync('src/workbench/components/page/motion.css', 'utf8')
    expect(css).toMatch(/\.pg-gate\[data-hidden\][^{]*\{\s*animation-play-state: paused !important;/)
  })

  it('a hidden window stops the page\'s every-second tick too; shown again, it catches up at once', () => {
    media(false)
    vi.useFakeTimers({ now: 2_000_000 })
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    render(<SaseGatePage status={gate({ overrideAvailableAt: 2_000_500, lastRoundAt: null })} onStatus={vi.fn()} />)
    act(() => { vi.advanceTimersByTime(3000) })
    expect(screen.queryByTestId('sase-gate-override')).toBeNull()
    hidden.mockReturnValue(false)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(screen.getByTestId('sase-gate-override')).toBeTruthy()
    hidden.mockRestore()
  })

  it('moves only inside the no-preference block, with the login gate mock\'s bob, hop and glint', () => {
    const css = readFileSync('src/workbench/components/page/motion.css', 'utf8')
    const at = css.indexOf('.pg-gate-')
    expect(at).toBeGreaterThan(-1)
    // Every gate rule that animates sits in the kit's one no-preference block (the house rule reads only the first).
    const head = '@media (prefers-reduced-motion: no-preference)'
    const start = css.indexOf(head)
    let end = css.indexOf('{', start)
    for (let depth = 0; end < css.length; end++) {
      if (css[end] === '{') depth++
      if (css[end] === '}' && --depth === 0) break
    }
    const motion = css.slice(start, end + 1)
    expect(css.indexOf(head, end)).toBe(-1)
    for (const name of ['pg-gate-in', 'pg-gate-leave', 'pg-gate-idle', 'pg-gate-hop', 'pg-gate-glint', 'pg-gate-round', 'pg-gate-breathe']) {
      expect(motion, name).toMatch(new RegExp(`\\.${name}[^{]*\\{[^}]*animation:`))
    }
    expect(css.replace(motion, '')).not.toMatch(/\.pg-gate[^{]*\{[^}]*animation\s*:/)
    // The glint is round by the house token; and its hidden default comes before the block, so the block wins.
    expect(/\.pg-gate-glint \{([^}]*)\}/.exec(motion)?.[1]).toContain('border-radius: var(--radius-round);')
    expect(css.indexOf('.pg-gate-round, .pg-gate-glint { display: none; }')).toBeLessThan(start)
    expect(css).toContain('@keyframes pg-gate-bob { 50% { transform: translateY(-3px) scale(1.012); } }')
    expect(css).toContain('@keyframes pg-gate-hop { 0% { transform: scale(1.04, 0.94); } 40% { transform: translateY(-12px) scale(0.98, 1.03); } 70% { transform: translateY(0) scale(1.03, 0.97); } }')
    expect(css).toContain('@keyframes pg-gate-glint { 0%, 78%, 100% { opacity: 0; transform: scale(0.4) rotate(0deg); } 86% { opacity: 1; transform: scale(1) rotate(45deg); } }')
    for (const frames of css.matchAll(/@keyframes pg-gate-[a-z-]+ \{(.*)\}$/gm)) expect(frames[1]).not.toMatch(/(width|height|top|left|margin|padding)\s*:/)
  })
})
