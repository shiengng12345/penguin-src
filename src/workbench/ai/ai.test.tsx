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

import { expectPinnedIn, pinLook } from '@/test/pinned'
import manifest from '../../../packages/mcp/src/bridge-manifest.json'
import { setLanguage } from '../lib/i18n'
import { a, capabilityLabel } from './ai.strings'
import { AiAuditPanel } from './AiAuditPanel'
import { AiConfirmDialog, AiConfirmHost, ARM_MS, clientName } from './AiConfirmHost'
import { AiPermissionsPanel } from './AiPermissionsPanel'
import { lastOutage, SaseSettingsPanel } from './SaseSettingsPanel'
import type { AuditEntry, CapabilityRow, ConfirmRequest, Fact, Facts, NetCheck, NetworkRound, NetworkStatus, Readable, ReadableRow, ReadableValue } from './aiApi'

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
    expect(screen.getByTestId('ai-confirm-title').textContent).toBe('同步 fpms-nt')
    expect(screen.getByText('AI 助手 claude-code 发来的请求，等你确认')).toBeTruthy()
    // Site and env as two chips (look B).
    const place = screen.getByTestId('ai-confirm-place')
    expect(within(place).getByText('CP')).toBeTruthy()
    expect(within(place).getByText('QAT')).toBeTruthy()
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

const zhEn = (text: string): { zh: string; en: string } => ({ zh: text, en: `EN ${text}` })

/** A Jenkins trigger as Rust's readable view would send it: one row of each value kind. */
const readable = (): Readable => ({
  headline: { zh: '在 CP UAT 部署 8 个服务和前端', en: 'Deploy 8 services and the front end to CP UAT' },
  place: { site: 'CP', env: 'UAT', derivedFrom: 'SITE / ENV_TYPE' },
  badge: { zh: '会部署 9 个东西', en: 'Deploys 9 things' },
  sections: [
    { title: zhEn('目标'), rows: [
      { label: zhEn('任务'), rawKey: 'job', value: { kind: 'text', text: 'FPMS-NT-SWIM-CREATE' }, change: null, source: 'ai' },
      { label: zhEn('连接'), rawKey: null, value: { kind: 'text', text: 'CP UAT Pulsar' }, change: null, source: 'penguin' },
    ] },
    { title: zhEn('要部署什么'), rows: [
      { label: zhEn('FPMS-NT 服务'), rawKey: 'FPMS_NT_SERVICES', value: { kind: 'list', items: ['player-private', 'promotion', 'ccms'] }, change: null, source: 'ai' },
      { label: zhEn('部署前端'), rawKey: 'FRONTEND', value: { kind: 'bool', value: true }, change: null, source: 'ai' },
      { label: zhEn('请求体'), rawKey: 'body', value: { kind: 'code', text: '{\n  "amount": "137.00"\n}' }, change: null, source: 'ai' },
      { label: zhEn('按钮打开'), rawKey: 'url', value: { kind: 'link', url: 'https://jenkins.example.invalid/job/1287/', text: '查看构建' }, change: null, source: 'ai' },
    ] },
    { title: zhEn('改了什么'), rows: [
      { label: zhEn('数据库密码'), rawKey: 'DB_PASSWORD', value: { kind: 'change', before: 'uat-Example-Pass-111', after: 'uat-Example-Pass-222' }, change: 'change', source: 'ai' },
      { label: zhEn('旧回调'), rawKey: 'LEGACY_CALLBACK_URL', value: { kind: 'change', before: 'http://old.example.invalid', after: null }, change: 'remove', source: 'ai' },
      { label: zhEn('新开关'), rawKey: 'FEATURE_X', value: { kind: 'change', before: null, after: 'true' }, change: 'add', source: 'ai' },
    ] },
  ],
  warnings: [{ level: 'danger', text: { zh: 'Vault 是整份替换：这次没写到的项会被删掉。', en: 'Vault replaces the whole secret.' } }],
})

const withReadable = (patch: Partial<ConfirmRequest['summary']> = {}): ConfirmRequest =>
  request({ site: null, env: null, summary: { ...request().summary, payloadPreview: '{"job":"FPMS_NT/FPMS-NT-SWIM-CREATE"}', readable: readable(), ...patch } })

const open = (r: ConfirmRequest): void => {
  render(<AiConfirmDialog waiting={{ request: r, until: Date.now() + 300_000 }} more={0} now={Date.now()} onAnswer={vi.fn()} />)
}

describe('the confirm dialog, readable view (look B)', () => {
  it('draws Rust’s readable: headline, place read from the parameters, badge, sections and warnings', () => {
    open(withReadable())
    expect(screen.getByTestId('ai-confirm-title').textContent).toBe('在 CP UAT 部署 8 个服务和前端')
    const place = screen.getByTestId('ai-confirm-place')
    expect(within(place).getByText('CP')).toBeTruthy()
    expect(within(place).getByText('UAT')).toBeTruthy()
    expect(screen.getByTestId('ai-confirm-derived').textContent).toBe('从 SITE / ENV_TYPE 看出来的')
    expect(screen.getByTestId('ai-confirm-badge').textContent).toBe('会部署 9 个东西')
    expect(screen.getByText('要部署什么')).toBeTruthy()
    const warning = screen.getByTestId('ai-confirm-warning')
    expect(warning.dataset.level).toBe('danger')
    expect(warning.textContent).toContain('整份替换')
    // Its own label, the argument's key small under it; a fact Penguin knows is marked as such.
    expect(screen.getByText('FPMS-NT 服务')).toBeTruthy()
    expect(screen.getByText('FPMS_NT_SERVICES')).toBeTruthy()
    expect(screen.getByText('Penguin 查到')).toBeTruthy()
    // A change row makes the dialog the wide one.
    expect(screen.getByTestId('ai-confirm').className).toContain('max-w-[760px]')
    // The target and operation as Penguin records them stay, folded with the raw content.
    const raw = screen.getByTestId('ai-confirm-raw')
    expect(within(raw).getByTestId('ai-confirm-operation').textContent).toContain('同步到 0e24814')
    expect(within(raw).getByText('fpms-nt')).toBeTruthy()
  })

  it('draws each value kind: list as chips with a count, bool as 是/否, code, link (not clickable) and change', () => {
    open(withReadable())
    const list = document.querySelector<HTMLElement>('[data-kind="list"]')!
    expect(within(list).getByText('player-private')).toBeTruthy()
    expect(within(list).getByText('3 个')).toBeTruthy()
    expect(document.querySelector('[data-kind="bool"]')!.textContent).toBe('是')
    expect(document.querySelector('[data-kind="code"]')!.textContent).toBe('{\n  "amount": "137.00"\n}')
    const link = document.querySelector<HTMLElement>('[data-kind="link"]')!
    expect(link.textContent).toContain('查看构建')
    expect(link.textContent).toContain('https://jenkins.example.invalid/job/1287/')
    expect(link.querySelector('a')).toBeNull()
    const changes = Array.from(document.querySelectorAll<HTMLElement>('[data-kind="change"]'))
    expect(changes.map((c) => c.textContent)).toEqual(['uat-Example-Pass-111→uat-Example-Pass-222', 'http://old.example.invalid→会被删掉', '（没有）→true'])
    expect(screen.getByText('删掉')).toBeTruthy()
    expect(screen.getByText('新增')).toBeTruthy()
  })

  it('shows secret values in full, never masked (owner rule: this popup is the owner’s alone)', () => {
    const secret = 'uat-Example-Pass-222-' + 'x'.repeat(600)
    const r = readable()
    r.sections[2]!.rows[0]!.value = { kind: 'change', before: 'uat-Example-Pass-111', after: secret }
    open(withReadable({ readable: r }))
    expect(screen.getByTestId('ai-confirm').textContent).toContain(secret)
    expect(screen.getByTestId('ai-confirm').textContent).not.toMatch(/\*{3}|•{3}/)
  })

  it('English is one switch away for the readable text too', () => {
    setLanguage('en')
    open(withReadable())
    expect(screen.getByTestId('ai-confirm-title').textContent).toBe('Deploy 8 services and the front end to CP UAT')
    expect(screen.getByText('EN 要部署什么')).toBeTruthy()
    expect(document.querySelector('[data-kind="bool"]')!.textContent).toBe('Yes')
  })

  it('keeps the raw content folded under 原始内容, with the diff', () => {
    open(withReadable({ diff: ['{"A":"1"}', '{"A":"2"}'] }))
    const raw = screen.getByTestId('ai-confirm-raw') as HTMLDetailsElement
    expect(raw.open).toBe(false)
    expect(raw.textContent).toContain('原始内容（AI 发来的原样，用来对照）')
    expect(raw.textContent).toContain('{"job":"FPMS_NT/FPMS-NT-SWIM-CREATE"}')
    expect(raw.textContent).toContain('{"A":"2"}')
  })

  it('without readable, humanises a JSON payload into rows: lists, 是/否, nested keys', () => {
    open(request({ summary: { ...request().summary, payloadPreview: JSON.stringify({ job: 'FPMS_NT/X', parameters: { FRONTEND: false, FPMS_SERVICES: 'mgnt,mgnt-webserver' } }) } }))
    const payload = screen.getByTestId('ai-confirm-payload')
    expect(within(payload).getByText('parameters')).toBeTruthy()
    expect(within(payload).getByText('FRONTEND')).toBeTruthy()
    expect(within(payload).getByText('否')).toBeTruthy()
    // One string stays one string: only Rust knows which fields are lists.
    expect(within(payload).getByText('mgnt,mgnt-webserver')).toBeTruthy()
    expect(screen.getByTestId('ai-confirm-raw').textContent).toContain('"FPMS_NT/X"')
  })

  it('without readable, a payload that is not JSON is shown as it is, once', () => {
    open(request({ summary: { ...request().summary, payloadPreview: 'curl -X POST https://api.example.invalid/v1' } }))
    expect(screen.getByTestId('ai-confirm-payload').querySelector('pre')!.textContent).toBe('curl -X POST https://api.example.invalid/v1')
    expect(screen.queryByTestId('ai-confirm-raw')).toBeNull()
  })

  it('says plainly what the 1-hour approval covers; where Rust offers none, says it always asks', () => {
    open(request())
    expect(screen.getByTestId('ai-confirm-remember-scope').textContent).toBe('只认这类操作和目标「fpms-nt」，只在 CP QAT；不认具体内容：1 小时内对同一个目标换了内容也不会再问。')
    cleanup()
    // Jenkins: the request has no site or env (the place chips are read from SITE / ENV_TYPE): never claims one.
    open(withReadable({ target: 'Jenkins · FPMS_NT/FPMS-NT-SWIM-CREATE' }))
    const scope = screen.getByTestId('ai-confirm-remember-scope').textContent!
    expect(scope).toContain('「Jenkins · FPMS_NT/FPMS-NT-SWIM-CREATE」，不分站点和环境')
    expect(scope).toContain('从 SITE / ENV_TYPE 看出来的站点和环境不算在内，换了也不会再问。')
    expect(scope).not.toContain('只在')
    cleanup()
    setLanguage('en')
    open(withReadable({ target: 'Jenkins · X' }))
    expect(screen.getByTestId('ai-confirm-remember-scope').textContent).toContain('“Jenkins · X”, on any site and environment')
    setLanguage('zh')
    cleanup()
    open(request({ canRemember: false }))
    expect(screen.queryByTestId('ai-confirm-remember')).toBeNull()
    expect(screen.getByTestId('ai-confirm-never').textContent).toContain('每次都要问')
  })

  it('keeps whitespace as sent, says a removal without a known value only goes, and survives unknown contract values', () => {
    const r = readable()
    r.sections[2]!.rows = [
      { label: zhEn('密码'), rawKey: 'P', value: { kind: 'change', before: 'abc', after: 'abc ' }, change: 'change', source: 'ai' },
      { label: zhEn('OLD'), rawKey: 'remove', value: { kind: 'change', before: null, after: null }, change: 'remove', source: 'ai' },
      { label: zhEn('新'), rawKey: 'n', value: { kind: 'future', x: 1 } as unknown as ReadableValue, change: null, source: 'ai' },
      { label: zhEn('多'), rawKey: 'm', value: { kind: 'list', items: ['a', '… +1500'] }, change: null, source: 'ai' },
    ]
    r.warnings = [{ level: 'severe' as unknown as 'warn', text: zhEn('新等级') }]
    open(withReadable({ readable: r }))
    const changes = Array.from(document.querySelectorAll<HTMLElement>('[data-kind="change"]'))
    expect(changes[0]!.textContent).toBe('abc→abc ')
    expect(changes[0]!.querySelector('[data-testid="ai-confirm-after"]')!.className).toContain('whitespace-break-spaces')
    expect(changes[1]!.textContent).toBe('会被删掉')
    expect(screen.getByTestId('ai-confirm').textContent).toContain('"kind": "future"')
    expect(screen.getByText('1501 个')).toBeTruthy()
    expect(screen.getByTestId('ai-confirm-warning').dataset.level).toBe('warn')
  })

  it('a readable request with no site or env shows no "where" chips', () => {
    const r = readable()
    r.place = null
    r.badge = null
    open(withReadable({ readable: r }))
    expect(screen.queryByTestId('ai-confirm-place')).toBeNull()
  })

  it('traps Tab inside the dialog, both ways, even from outside it', () => {
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    open(request({ summary: { ...request().summary, payloadPreview: '{"a":1}' } }))
    const dialog = screen.getByTestId('ai-confirm')
    const reject = screen.getByTestId('ai-confirm-reject')
    const remember = screen.getByTestId('ai-confirm-remember')
    expect(document.activeElement).toBe(reject)
    // Allow is still arming (disabled): Reject is the last stop, so Tab wraps to the first one.
    fireEvent.keyDown(reject, { key: 'Tab' })
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(screen.getByTestId('ai-confirm-body'))
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(reject)
    remember.focus()
    fireEvent.keyDown(remember, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByTestId('ai-confirm-scope-link'))
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    expect(document.activeElement).toBe(reject)
    outside.focus()
    fireEvent.keyDown(outside, { key: 'Tab' })
    expect(dialog.contains(document.activeElement)).toBe(true)
    outside.remove()
  })

  it('Escape rejects even when focus has left the dialog', () => {
    const onAnswer = vi.fn()
    render(<AiConfirmDialog waiting={{ request: request(), until: Date.now() + 300_000 }} more={0} now={Date.now()} onAnswer={onAnswer} />)
    ;(document.activeElement as HTMLElement).blur()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onAnswer).toHaveBeenCalledTimes(1)
    expect(onAnswer).toHaveBeenCalledWith(false, false)
  })
})

const fact = (label: string, value: string, source: Fact['source'] = 'ai', sub: string | null = null): Fact =>
  ({ label: zhEn(label), value: zhEn(value), sub: sub === null ? null : zhEn(sub), source })

/** The owner's case of 2026-12-24 as Rust's `readable::facts` writes it: a rolling restart on NP UAT. */
const argoFacts = (patch: Partial<Facts> = {}): Facts => ({
  sentence: { zh: '滚动重启 Rollout provider-public', en: 'Rolling restart of Rollout provider-public' },
  chips: ['NP', 'UAT'],
  place: fact('环境', 'NP UAT'),
  object: fact('服务', 'provider-public', 'ai', 'Rollout · 应用 public-uat'),
  action: fact('动作', '滚动重启', 'penguin'),
  strip: [],
  ...patch,
})

const argo = (facts: Facts = argoFacts(), patch: Partial<ConfirmRequest> = {}): ConfirmRequest => request({
  tool: 'argocd_restart', capability: 'argocd.restart', site: 'NP', env: 'UAT',
  summary: {
    title: '重启 Argo CD 里的部署', target: 'NP × UAT · Argo CD · public-uat · Rollout provider-public', operation: 'rolling restart',
    payloadPreview: '{"app":"public-uat","kind":"Rollout","resource":"provider-public"}', diff: null, aiReason: 'Reload PLAYER_SERVICE_EP',
    readable: {
      headline: { zh: '在 NP UAT 滚动重启 Rollout provider-public', en: 'Rolling restart of Rollout provider-public on NP UAT' },
      place: { site: 'NP', env: 'UAT', derivedFrom: null }, badge: null,
      sections: [{ title: zhEn('目标'), rows: [
        { label: zhEn('应用'), rawKey: 'app', value: { kind: 'text', text: 'public-uat' }, change: null, source: 'ai' },
        { label: zhEn('API 组'), rawKey: 'group', value: { kind: 'text', text: 'argoproj.io' }, change: null, source: 'ai' },
      ] }],
      warnings: [{ level: 'warn', text: zhEn('滚动重启：新的副本起来后旧的才停') }],
    },
    facts,
  },
  ...patch,
})

const inDetails = (el: Element): boolean => el.closest('[data-testid="ai-confirm-more"]') !== null

describe('the confirm dialog, first screen (look A: one sentence, three cells)', () => {
  it('leads with one sentence and 环境 / 服务·对象 / 动作, each saying whose word it is; the rest is folded under 详情', () => {
    open(argo())
    expect(screen.getByTestId('ai-confirm-title').textContent).toBe('滚动重启 Rollout provider-public')
    const where = screen.getByTestId('ai-confirm-fact-place')
    expect(within(within(where).getByTestId('ai-confirm-place')).getByText('NP')).toBeTruthy()
    expect(within(where).getByText('AI 给的')).toBeTruthy()
    expect(screen.getByTestId('ai-confirm-fact-object-value').textContent).toBe('provider-public')
    expect(screen.getByTestId('ai-confirm-object-sub').textContent).toBe('Rollout · 应用 public-uat')
    expect(screen.getByTestId('ai-confirm-fact-action-value').textContent).toBe('滚动重启')
    expect(within(screen.getByTestId('ai-confirm-fact-action')).getByText('Penguin 查到')).toBeTruthy()
    expect(screen.queryByTestId('ai-confirm-strip')).toBeNull()
    // The warning and the reason on the first screen; the rows, the legend and the raw content in 详情, closed.
    expect(inDetails(screen.getByTestId('ai-confirm-warning'))).toBe(false)
    expect(screen.getByTestId('ai-confirm-reason').textContent).toContain('Reload PLAYER_SERVICE_EP')
    const more = screen.getByTestId('ai-confirm-more') as HTMLDetailsElement
    expect(more.open).toBe(false)
    expect(more.querySelector('summary')!.textContent).toContain('详情全部 2 项 · 原始内容')
    for (const id of ['ai-confirm-ai-supplied', 'ai-confirm-raw', 'ai-confirm-remember-scope']) expect(inDetails(screen.getByTestId(id))).toBe(true)
    expect(within(more).getByText('argoproj.io')).toBeTruthy()
    // Countdown, Reject focused, the 1-hour box with its 「管哪些？」.
    expect(screen.getByTestId('ai-confirm-countdown').textContent).toContain('300 秒后自动拒绝')
    expect(document.activeElement).toBe(screen.getByTestId('ai-confirm-reject'))
    expect(screen.getByTestId('ai-confirm-scope-link').textContent).toBe('管哪些？')
  })

  it('the strip shows changes in full, lists, and a long body as its first lines with one click for the rest', () => {
    const body = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n')
    const strip: ReadableRow[] = [
      { label: zhEn('DB_HOST'), rawKey: 'DB_HOST', value: { kind: 'change', before: 'pg-old.example.net', after: 'pg-new.example.net' }, change: 'change', source: 'ai' },
      { label: zhEn('键'), rawKey: 'keys', value: { kind: 'list', items: ['A', 'B', 'C'] }, change: null, source: 'ai' },
      { label: zhEn('消息内容'), rawKey: 'payload', value: { kind: 'code', text: body }, change: null, source: 'ai' },
    ]
    open(argo(argoFacts({ strip })))
    const shown = screen.getByTestId('ai-confirm-strip')
    expect(inDetails(shown)).toBe(false)
    expect(within(shown).getByTestId('ai-confirm-before').textContent).toBe('pg-old.example.net')
    expect(within(shown).getByTestId('ai-confirm-after').textContent).toBe('pg-new.example.net')
    expect(within(shown).getByText('3 个')).toBeTruthy()
    const code = shown.querySelector<HTMLElement>('[data-kind="code"]')!
    expect(code.textContent).toBe(body.split('\n').slice(0, 8).join('\n'))
    fireEvent.click(within(shown).getByTestId('ai-confirm-expand'))
    expect(code.textContent).toBe(body)
    expect(within(shown).getByTestId('ai-confirm-expand').textContent).toBe('收起')
  })

  it('every 注意 and 小心 stays on the first screen, each on its own line; a 提示 goes to 详情', () => {
    const r = argo().summary.readable!
    r.warnings = [
      { level: 'danger', text: zhEn('发出去撤不回') },
      { level: 'warn', text: zhEn('像一个尖括号占位字') },
      { level: 'danger', text: zhEn('会 @所有人') },
      { level: 'info', text: zhEn('只发一次') },
    ]
    const strip: ReadableRow[] = Array.from({ length: 8 }, (_, i) => ({ label: zhEn(`P${i}`), rawKey: `P${i}`, value: { kind: 'text', text: `v${i}` }, change: null, source: 'ai' }))
    open(argo(argoFacts({ strip }), { summary: { ...argo(argoFacts({ strip })).summary, readable: r } }))
    const lines = screen.getAllByTestId('ai-confirm-warning')
    expect(lines.filter((el) => !inDetails(el)).map((el) => el.dataset.level)).toEqual(['danger', 'warn', 'danger'])
    // Above the strip, so a job's 8 parameters never push them below a 900x600 window (RECHECK-A A2).
    const below = (el: Element) => (el.compareDocumentPosition(screen.getByTestId('ai-confirm-strip')) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    expect(lines.filter((el) => !inDetails(el)).every(below)).toBe(true)
    expect(lines.filter(inDetails).map((el) => el.textContent)).toEqual(['提示只发一次'])
    expect(screen.getByTestId('ai-confirm-more').querySelector('summary')!.textContent).toContain('1 条提示')
  })

  it('「管哪些？」 opens 详情 at what the 1-hour choice covers', () => {
    open(argo())
    const more = screen.getByTestId('ai-confirm-more') as HTMLDetailsElement
    fireEvent.click(screen.getByTestId('ai-confirm-scope-link'))
    expect(more.open).toBe(true)
    expect(screen.getByTestId('ai-confirm-remember-scope').textContent).toBe('只认这类操作和目标「NP × UAT · Argo CD · public-uat · Rollout provider-public」，只在 NP UAT；不认具体内容：1 小时内对同一个目标换了内容也不会再问。')
  })

  it('in English: the sentence, the cells and the footer', () => {
    setLanguage('en')
    const english = argoFacts({ place: { ...fact('环境', 'NP UAT'), label: { zh: '环境', en: 'Where' } }, action: { ...fact('动作', '滚动重启', 'penguin'), value: { zh: '滚动重启', en: 'Rolling restart' } } })
    open(argo(english))
    expect(screen.getByTestId('ai-confirm-title').textContent).toBe('Rolling restart of Rollout provider-public')
    expect(screen.getByTestId('ai-confirm-fact-place').textContent).toContain('Where')
    expect(screen.getByTestId('ai-confirm-fact-action-value').textContent).toBe('Rolling restart')
    expect(within(screen.getByTestId('ai-confirm-fact-place')).getByText('From the AI')).toBeTruthy()
    expect(screen.getByText('Don’t ask again for 1 hour')).toBeTruthy()
    expect(screen.getByTestId('ai-confirm-scope-link').textContent).toBe('What does this cover?')
    expect(screen.getByTestId('ai-confirm-more').querySelector('summary')!.textContent).toContain('Details')
    expect(screen.getByTestId('ai-confirm-more').querySelector('summary')!.textContent).toContain('all 2 rows')
    cleanup()
    // One row and one note: singular in English (REVIEW-2 nit 5).
    const one = argo(english)
    one.summary.readable!.sections[0]!.rows.splice(1)
    one.summary.readable!.warnings = [{ level: 'info', text: zhEn('Kept for the next launch') }]
    open(one)
    expect(screen.getByTestId('ai-confirm-more').querySelector('summary')!.textContent).toContain('1 row · 1 note · raw content')
  })

  it('a long value never grows the header: the sentence 3 lines, a cell value whole but past 6 lines bounded in its cell; names break at their separators', () => {
    const job = `${'folder/'.repeat(140)}job`
    open(argo(argoFacts({ sentence: zhEn(`停止构建 ${job}`), object: fact('任务', job, 'ai', `构建 #42 ${'x'.repeat(600)}`) })))
    const title = screen.getByTestId('ai-confirm-title')
    expect([title.className.includes('line-clamp-3'), title.getAttribute('title')]).toEqual([true, `停止构建 ${job}`])
    const value = screen.getByTestId('ai-confirm-fact-object-value')
    // Never cut (RECHECK-A A1: a REST address lost its path): no line clamp; past 6 lines bounded in its own cell, and
    // what follows is said (RECHECK-KP K3, the next test).
    expect([/line-clamp/.test(value.className), value.className.includes('max-h-[120px]'), value.textContent]).toEqual([false, true, job])
    // A break chance after every "/", so "persistent://public/default" never wraps as "defa / ult".
    expect(value.querySelectorAll('wbr')).toHaveLength(140)
    expect(screen.getByTestId('ai-confirm-object-sub').className).toContain('line-clamp-2')
    // The three facts are part of what a screen reader announces with the dialog.
    expect(screen.getByTestId('ai-confirm').getAttribute('aria-describedby')).toBe('ai-confirm-via ai-confirm-facts')
    expect(document.getElementById('ai-confirm-facts')).toBe(screen.getByTestId('ai-confirm-facts'))
  })

  it('a value past its 6 lines says so: its last line fades, 「…展开」 shows the rest in place (by keyboard too), the whole text on hover (RECHECK-KP K3)', () => {
    const job = `${'team-folder.example/'.repeat(12)}abort-me`
    // jsdom lays nothing out: the job's cell says it is taller than its box, the others fit.
    const sized = (value: number) => ({ configurable: true, get(this: HTMLElement) { return this.dataset.testid === 'ai-confirm-fact-object-value' ? value : 0 } })
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', sized(300))
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', sized(120))
    try {
      open(argo(argoFacts({ object: fact('任务', job) })))
      const cell = screen.getByTestId('ai-confirm-fact-object')
      const value = screen.getByTestId('ai-confirm-fact-object-value')
      const button = within(cell).getByTestId('ai-confirm-fact-object-whole')
      expect([value.getAttribute('title'), value.textContent, value.className.includes('overflow-hidden'), button.textContent, button.getAttribute('aria-expanded'), button.tagName]).toEqual([job, job, true, '…展开', 'false', 'BUTTON'])
      expect(within(cell).getByTestId('ai-confirm-fact-object-fade')).toBeTruthy()
      // In place: the cell lets the rest show (bounded by the window, scrolled by keyboard too), and folds back.
      fireEvent.click(button)
      expect([value.className.includes('max-h-[40vh]'), value.className.includes('overflow-y-auto'), value.tabIndex, button.textContent, button.getAttribute('aria-expanded')]).toEqual([true, true, 0, '收起', 'true'])
      value.scrollTop = 180
      fireEvent.scroll(value)
      expect(within(cell).queryByTestId('ai-confirm-fact-object-fade')).toBeNull()
      fireEvent.click(button)
      expect([value.className.includes('max-h-[120px]'), button.textContent]).toEqual([true, '…展开'])
      // A value that fits has neither.
      for (const other of ['ai-confirm-fact-action', 'ai-confirm-fact-place']) expect(within(screen.getByTestId(other)).queryByRole('button', { name: '…展开' })).toBeNull()
      expect(screen.queryByTestId('ai-confirm-fact-action-fade')).toBeNull()
    } finally {
      delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight
      delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
    }
  })

  it('a REST address is shown whole in the 地址 cell, path included; a version is never broken at its dots', () => {
    const address = 'POST https://api.uat.example.invalid/v1/orders/ORD-20261202-00017/refund'
    open(argo(argoFacts({ object: fact('地址', address), action: fact('动作', '发请求', 'penguin', '@scope/pkg@1.2.3') })))
    const value = screen.getByTestId('ai-confirm-fact-object-value')
    expect([value.textContent, /line-clamp/.test(value.className)]).toEqual([address, false])
    // "1.2.3" stays whole (RECHECK-A N3): the only break chance is after the "/".
    const badge = screen.getByTestId('ai-confirm-badge')
    expect([badge.textContent, badge.querySelectorAll('wbr').length]).toEqual(['@scope/pkg@1.2.3', 1])
    expect(value.querySelectorAll('wbr').length).toBe(12)
  })

  it('ticking the 1-hour box puts what it covers on the first screen and says so on Allow', () => {
    // Jenkins: the place is read from parameters, so the 1-hour choice reaches further than the 环境 cell shows.
    const jenkins = argo(argoFacts(), { site: null, env: null })
    jenkins.summary.readable!.place = { site: 'CP', env: 'UAT', derivedFrom: 'SITE / ENV_TYPE' }
    open(jenkins)
    expect(inDetails(screen.getByTestId('ai-confirm-scope'))).toBe(true)
    expect(screen.getByTestId('ai-confirm-allow').textContent).toBe('允许这一次')
    fireEvent.click(screen.getByTestId('ai-confirm-remember'))
    const scope = screen.getByTestId('ai-confirm-scope')
    expect(inDetails(scope)).toBe(false)
    expect(scope.textContent).toContain('不分站点和环境')
    expect(scope.textContent).toContain('SITE / ENV_TYPE')
    expect(screen.getByTestId('ai-confirm-allow').textContent).toBe('允许，1 小时内不再问')
    fireEvent.click(screen.getByTestId('ai-confirm-remember'))
    expect(inDetails(screen.getByTestId('ai-confirm-scope'))).toBe(true)
    expect(screen.getByTestId('ai-confirm-allow').textContent).toBe('允许这一次')
  })

  it('no site: the 环境 cell says it in words, without chips; an operation that always asks says so in the footer and in 详情', () => {
    open(argo(argoFacts({ chips: [], place: fact('环境', '不分站点', 'penguin') }), { site: null, env: null, canRemember: false }))
    const where = screen.getByTestId('ai-confirm-fact-place')
    expect(within(where).queryByTestId('ai-confirm-place')).toBeNull()
    expect(screen.getByTestId('ai-confirm-fact-place-value').textContent).toBe('不分站点')
    expect(screen.queryByTestId('ai-confirm-remember')).toBeNull()
    expect(screen.getByTestId('ai-confirm-never-short').textContent).toBe('这类操作每次都问')
    expect(inDetails(screen.getByTestId('ai-confirm-never'))).toBe(true)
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
    expect(screen.getByText('只有键名和版本，不含值')).toBeTruthy()
    // The whole table at a glance: how many of each.
    expect(PERM_NAMES.map((perm) => screen.getByTestId(`ai-perm-count-${perm}`).textContent)).toEqual(['1禁止', '1先问我', '1允许'])
    expect([...screen.getByTestId('ai-permissions').querySelectorAll('[data-testid^="ai-perm-module-"]')].map((card) => card.getAttribute('aria-label'))).toEqual(['Client', 'Vault'])
    const row = screen.getByTestId('ai-perm-switch-vault.read_value')
    expect(row.querySelector('[aria-checked="true"]')!.textContent).toBe('禁止')
    fireEvent.click(row.querySelector('[data-perm="ask"]')!)
    await waitFor(() => expect(tauri.calls.find((c) => c.cmd === 'ai_permission_set')!.args).toEqual({ module: 'vault', op: 'read_value', site: null, env: null, perm: 'ask' }))
    expect(screen.getByTestId('ai-perm-vault.list').textContent).toContain('无法识别')
    // The page claims only what Penguin's own tools do: nothing about what else can read this computer.
    expect(screen.getByTestId('ai-permissions').textContent).toContain('你存在 Penguin 里的令牌和密码不会交给 AI；Vault 的值看「读取密钥的值」这一项。')
  })

  it('the row that lets the AI read Vault values says the AI will see them and what a site\'s setting covers, in Chinese and in English', async () => {
    const values: CapabilityRow = { module: 'vault', op: 'reveal_values', default: 'ask', needsSite: true, perm: 'ask', invalid: false, overrides: [], tools: ['vault_read_values'] }
    tauri.answer = (cmd) => (cmd === 'ai_permissions_list' ? [values] : cmd === 'sites_list' ? [] : undefined)
    for (const [language, label, hint, choice] of [
      ['zh', '读取密钥的值', 'AI 会看到这些值。给某个站点单独设置时，管的是那个站点能读到的全部密钥：直连用那个站点保存的 Vault 登录，经过平台用平台令牌', '先问我'],
      ['en', 'Read secret values', 'The AI sees these values. A site\'s own setting covers every secret that site can read: with the Vault login saved for it, or with the platform token where the site goes through the platform', 'Ask me'],
    ] as const) {
      setLanguage(language)
      render(<AiPermissionsPanel />)
      const row = await screen.findByTestId('ai-perm-vault.reveal_values')
      expect(row.textContent).toContain(label)
      expect(row.textContent).toContain(hint)
      expect(screen.getByTestId('ai-perm-switch-vault.reveal_values').querySelector('[aria-checked="true"]')!.textContent).toBe(choice)
      cleanup()
    }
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
    pinLook()
    const page = render(<AiPermissionsPanel />).container
    expect((await screen.findByTestId('ai-perm-broker.send')).textContent).toContain('发送消息（每次都会先问你）')
    const choice = screen.getByTestId('ai-perm-switch-broker.send')
    fireEvent.click(choice.querySelector('[data-perm="allow"]')!)
    const why = await screen.findByText('这一项每次都会先问你，不能设成「允许」。')
    // It is said in the bar pinned at the page's top (owner 2026-12-06), which stays in sight however far down the row
    // pressed is: not above the modules, where the bar would lie over it.
    const tools = screen.getByTestId('ai-perm-tools')
    expect(tools.contains(why)).toBe(true)
    expectPinnedIn(tools, page)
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
    // Done is the quiet case: only a refusal or a failure is said on its row.
    expect(items[0]!.textContent).not.toMatch(/完成|失败|禁止/)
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
    pinLook()
    const page = render(<AiAuditPanel />).container
    await screen.findByTestId('ai-audit-row')
    // The search and the filter stay at the page's top while the list scrolls (owner 2026-12-06).
    expectPinnedIn(screen.getByTestId('ai-audit-tools'), page)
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

const check = (patch: Partial<NetCheck>): NetCheck => ({
  module: 'vault', site: 'CP', env: 'UAT', extra: null, target: 'vault.example.test:443', state: 'up', ok: true, latencyMs: 120,
  reason: null, fails: 0, downSince: null, checkedAt: 1, openedAnyway: false, ...patch,
})
const net = (checks: NetCheck[], patch: Partial<NetworkStatus> = {}): NetworkStatus => ({
  lastRoundAt: 1, roundEverySeconds: 5, failsToDown: 3, up: checks.filter((one) => one.state === 'up').length, total: checks.length, checks, timeline: [], ...patch,
})

describe('Settings › 网络检查', () => {
  const jenkinsDown = check({ module: 'jenkins', site: null, env: null, target: 'jenkins.example.test:443', state: 'down', ok: false, reason: { kind: 'timeout', seconds: 2.5 }, fails: 3, downSince: 5 })

  it('draws the check as it runs: x of y, the last rounds, the addresses checked by themselves, the rule in three lines, no ranges', async () => {
    const at = Date.now()
    const rounds = [true, true, false, false, true, true].map((ok, index) => ({ at: at - (5 - index) * 5000, ok, up: ok ? 4 : 3, total: 4 }))
    const checks = [check({}), check({ module: 'argocd', target: 'argo.example.test:443' }), jenkinsDown, check({ module: 'grafana', site: null, env: null, target: 'grafana.example.test:443' })]
    tauri.answer = (cmd) => {
      if (cmd === 'sase_gate_config_get') return { extraTargets: [] }
      if (cmd === 'sase_gate_status') return net(checks, { timeline: rounds })
      return undefined
    }
    render(<SaseSettingsPanel />)
    await waitFor(() => expect(screen.getByTestId('sase-settings-status').textContent).toBe('4 个里 3 个通'))
    expect(screen.getByTestId('sase-settings-hero').dataset.state).toBe('partial')
    expect(screen.getByTestId('sase-settings-lead').textContent).toContain('每 5 秒检查一次')
    expect([...screen.getByTestId('sase-settings-history').querySelectorAll('i')].map((bar) => bar.dataset.ok)).toEqual(['true', 'true', 'false', 'false', 'true', 'true'])
    expect(screen.getByTestId('sase-settings-history').querySelectorAll('i')[2]!.getAttribute('title')).toMatch(/· 3\/4$/)
    expect(screen.getByTestId('sase-settings-outage').textContent).toMatch(/持续了 10 秒$/)
    const chips = screen.getAllByTestId('sase-settings-auto-chip')
    expect(chips.map((chip) => chip.textContent)).toEqual(['Vault · CP · UAT', 'Argo CD · CP · UAT', 'Jenkins · 全部站点', 'Grafana · 全部站点'])
    expect(chips[2]!.querySelector('[data-state]')!.getAttribute('data-state')).toBe('down')
    expect(chips[2]!.getAttribute('title')).toBe('jenkins.example.test:443')
    expect(screen.queryByTestId('sase-settings-ranges-card')).toBeNull()
    expect(screen.getByTestId('sase-settings-rule').textContent).toContain('连续 3 次不通才算不通，')
    expect(screen.getByTestId('sase-settings-rule').querySelectorAll('li')).toHaveLength(3)
    // Rust's next round is followed as it comes.
    act(() => tauri.listeners.get('network-check')!({ payload: net([check({}), check({ module: 'argocd', target: 'argo.example.test:443' }), { ...jenkinsDown, state: 'up', ok: true, reason: null, downSince: null }, check({ module: 'grafana', site: null, env: null, target: 'grafana.example.test:443' })]) }))
    await waitFor(() => expect(screen.getByTestId('sase-settings-status').textContent).toBe('4 个里 4 个通'))
  })

  it('the hero is red only when nothing answers: some down is a warning, all up is green', async () => {
    const vault = check({})
    const argo = check({ module: 'argocd', target: 'argo.example.test:443' })
    const down = (one: NetCheck): NetCheck => ({ ...one, state: 'down', ok: false, reason: { kind: 'refused' }, fails: 3, downSince: 5 })
    for (const [checks, state, ink] of [
      [[vault, argo], 'up', 'pg-ly-ok-ink'],
      [[vault, down(argo)], 'partial', 'pg-ly-warn-ink'],
      [[down(vault), down(argo)], 'down', 'text-destructive'],
    ] as const) {
      tauri.answer = (cmd) => (cmd === 'sase_gate_config_get' ? { extraTargets: [] } : cmd === 'sase_gate_status' ? net([...checks]) : undefined)
      const view = render(<SaseSettingsPanel />)
      await waitFor(() => expect(screen.getByTestId('sase-settings-hero').dataset.state).toBe(state))
      expect(screen.getByTestId('sase-settings-status').className).toContain(ink)
      view.unmount()
    }
  })

  it('before the first round lands it says checking, not "nothing to check"', async () => {
    tauri.answer = (cmd) => (cmd === 'sase_gate_config_get' ? { extraTargets: [] } : cmd === 'sase_gate_status' ? net([], { lastRoundAt: null }) : undefined)
    render(<SaseSettingsPanel />)
    await waitFor(() => expect(screen.getByTestId('sase-settings-hero').dataset.state).toBe('checking'))
    expect(screen.getByTestId('sase-settings-status').textContent).toBe(a('net.title_checking'))
    expect(screen.getByTestId('sase-settings-lead').textContent).not.toContain('连接与凭据')
  })

  it('with nothing to check it says where addresses come from', async () => {
    tauri.answer = (cmd) => (cmd === 'sase_gate_config_get' ? { extraTargets: [] } : cmd === 'sase_gate_status' ? net([]) : undefined)
    render(<SaseSettingsPanel />)
    await waitFor(() => expect(screen.getByTestId('sase-settings-status').textContent).toBe('还没有要检查的地址'))
    expect(screen.getByTestId('sase-settings-lead').textContent).toContain('连接与凭据')
    expect(screen.queryByTestId('sase-settings-auto')).toBeNull()
  })

  it('an extra address is added as a chip with its own light and saved with the bar, without ranges; nothing is pre-filled', async () => {
    let extras: string[] = ['git.example.test']
    tauri.answer = (cmd, args) => {
      if (cmd === 'sase_gate_config_get') return { extraTargets: extras }
      if (cmd === 'sase_gate_config_set') { extras = (args as { config: { extraTargets: string[] } }).config.extraTargets; return { extraTargets: extras } }
      if (cmd === 'sase_gate_status') return net([check({ module: 'extra', site: null, env: null, extra: 'git.example.test', target: 'git.example.test:443', state: 'down', ok: false, reason: { kind: 'refused' } })])
      return undefined
    }
    render(<SaseSettingsPanel />)
    await waitFor(() => expect(screen.getAllByTestId('sase-settings-targets-chip')).toHaveLength(1))
    await waitFor(() => expect(screen.getByTestId('sase-settings-targets-chip').querySelector('[data-state]')?.getAttribute('data-state')).toBe('down'))
    expect(screen.queryByTestId('sase-settings-auto')).toBeNull()
    expect(document.querySelector('[placeholder]')).toBeNull()
    const field = screen.getByTestId('sase-settings-targets-input') as HTMLInputElement
    expect(field.value).toBe('')
    expect(screen.getByTestId('sase-settings-save').closest('[inert]')).not.toBeNull()
    fireEvent.change(field, { target: { value: ' more.example.test:8443 ' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(screen.getAllByTestId('sase-settings-targets-chip').map((chip) => chip.textContent)).toEqual(['git.example.test', 'more.example.test:8443'])
    fireEvent.click(screen.getByTestId('sase-settings-save'))
    await waitFor(() => expect(tauri.calls.find((c) => c.cmd === 'sase_gate_config_set')?.args).toEqual({ config: { extraTargets: ['git.example.test', 'more.example.test:8443'] } }))
    await waitFor(() => expect(screen.getByTestId('sase-settings-save').closest('[inert]')).not.toBeNull())
  })

  it('放弃 puts the list back as it is saved; what Rust refuses is said and nothing is lost', async () => {
    tauri.answer = (cmd) => {
      if (cmd === 'sase_gate_config_get') return { extraTargets: ['git.example.test'] }
      if (cmd === 'sase_gate_config_set') throw new Error('a b is not a host')
      return undefined
    }
    render(<SaseSettingsPanel />)
    await waitFor(() => expect(screen.getAllByTestId('sase-settings-targets-chip')).toHaveLength(1))
    fireEvent.change(screen.getByTestId('sase-settings-targets-input'), { target: { value: 'a b' } })
    fireEvent.click(screen.getByTestId('sase-settings-targets-add'))
    fireEvent.click(screen.getByTestId('sase-settings-save'))
    expect((await screen.findByTestId('sase-settings-error')).textContent).toContain('a b is not a host')
    expect(screen.getAllByTestId('sase-settings-targets-chip')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: '放弃' }))
    expect(screen.getAllByTestId('sase-settings-targets-chip').map((chip) => chip.textContent)).toEqual(['git.example.test'])
    expect(screen.queryByTestId('sase-settings-error')).toBeNull()
  })

  it('the last outage is the last run of misses that has ended', () => {
    const rounds = (pattern: string): NetworkRound[] => [...pattern].map((mark, index) => ({ at: index * 5000, ok: mark === '1', up: mark === '1' ? 1 : 0, total: 1 }))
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
    expect(a('net.card_retry')).toBe('Try again')
    expect(a('confirm.allow')).toBe('Allow once')
  })
})

// The gates' motion option B「活泼」(owner 2026-11-28): the login and terms gates still use these classes; the network
// pill's ring and popup mascot too.
describe('the gate motion', () => {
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
    for (const name of ['pg-gate-in', 'pg-gate-leave', 'pg-gate-idle', 'pg-gate-hop', 'pg-gate-glint', 'pg-gate-round', 'pg-gate-breathe', 'pg-net-ring']) {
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
