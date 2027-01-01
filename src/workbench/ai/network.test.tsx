import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return tauri.answer(cmd, args) }),
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => { tauri.listeners.set(name, handler); return () => tauri.listeners.delete(name) }),
}))
const clipboard = vi.hoisted(() => ({ copied: [] as string[] }))
vi.mock('../lib/clipboard', () => ({ copyTextToClipboard: vi.fn(async (text: string) => { clipboard.copied.push(text) }) }))

import { setLanguage } from '../lib/i18n'
import type { NetCheck, NetworkStatus } from './aiApi'
import { answeredText, checkFor, networkLink, reasonText } from './network'
import { NetworkPill } from './NetworkPopup'

const check = (patch: Partial<NetCheck>): NetCheck => ({
  module: 'vault', site: 'CP', env: 'UAT', extra: null, target: 'vault.example.test:443', state: 'up', ok: true, latencyMs: 120,
  reason: null, fails: 0, downSince: null, checkedAt: 1, openedAnyway: false, ...patch,
})
const net = (checks: NetCheck[], patch: Partial<NetworkStatus> = {}): NetworkStatus => ({
  lastRoundAt: 1, roundEverySeconds: 5, failsToDown: 3, up: checks.filter((one) => one.state === 'up').length, total: checks.length, checks, timeline: [], ...patch,
})
const jenkins = (patch: Partial<NetCheck> = {}): NetCheck => check({ module: 'jenkins', site: null, env: null, target: 'jenkins.example.test:443', state: 'down', ok: false, latencyMs: null, reason: { kind: 'timeout', seconds: 2.5 }, fails: 3, downSince: 9, ...patch })
const fourWithJenkinsDown = (): NetworkStatus => net([check({}), check({ module: 'argocd', target: 'argo.example.test:443', latencyMs: 230 }), jenkins(), check({ module: 'grafana', site: null, env: null, target: 'grafana.example.test:443' })])

beforeEach(() => {
  tauri.calls = []
  tauri.answer = () => undefined
  tauri.listeners.clear()
  clipboard.copied = []
  setLanguage('zh')
})
afterEach(() => { cleanup(); setLanguage('en') })

describe('the network helpers', () => {
  it('find a module\'s row: Vault / Argo CD by site × env (any case), Jenkins / Grafana by their one row', () => {
    const status = net([check({}), check({ env: 'QAT', state: 'down' }), jenkins()])
    expect(checkFor(status, 'vault', { site: 'cp', env: 'qat' })?.state).toBe('down')
    expect(checkFor(status, 'vault', { site: 'CP', env: 'UAT' })?.state).toBe('up')
    expect(checkFor(status, 'vault', { site: 'NP', env: 'UAT' })).toBeUndefined()
    expect(checkFor(status, 'vault', null)).toBeUndefined()
    expect(checkFor(status, 'jenkins', { site: 'CP', env: 'UAT' })?.target).toBe('jenkins.example.test:443')
    expect(checkFor(status, 'grafana', null)).toBeUndefined()
    expect(checkFor(null, 'jenkins', null)).toBeUndefined()
  })

  it('say the network in one word', () => {
    expect(networkLink(null)).toBe('checking')
    expect(networkLink(net([]))).toBe('open')
    expect(networkLink(net([], { lastRoundAt: null }))).toBe('checking')
    expect(networkLink(net([check({})]))).toBe('open')
    expect(networkLink(net([jenkins(), check({ state: 'down' })]))).toBe('blocked')
    expect(networkLink(fourWithJenkinsDown())).toBe('partial')
    expect(networkLink(net([check({ state: 'checking', ok: null })]))).toBe('checking')
  })

  it('say why and how fast in plain words', () => {
    expect(reasonText({ kind: 'timeout', seconds: 2.5 })).toBe('等了 2.5 秒没有回应')
    expect(reasonText({ kind: 'dns', detail: 'x' })).toBe('找不到这个地址（DNS 没有结果）')
    expect(reasonText({ kind: 'refused' })).toBe('对方拒绝了连接')
    expect(reasonText({ kind: 'error', detail: 'reset' })).toBe('连接出错：reset')
    expect(answeredText(120)).toBe('0.1 秒有回应')
    expect(answeredText(3)).toBe('0.1 秒有回应')
    expect(answeredText(1260)).toBe('1.3 秒有回应')
  })
})

describe('the rail pill and its popup', () => {
  it('is hidden while nothing is checked (the status call is still made)', async () => {
    tauri.answer = (cmd) => (cmd === 'sase_gate_status' ? net([]) : undefined)
    render(<NetworkPill />)
    await waitFor(() => expect(tauri.calls.some((c) => c.cmd === 'sase_gate_status')).toBe(true))
    expect(screen.queryByTestId('network-pill')).toBeNull()
  })

  it('shows 3/4 with a red light; a click opens the centred popup of the approved mock', async () => {
    tauri.answer = (cmd) => (cmd === 'sase_gate_status' ? fourWithJenkinsDown() : undefined)
    render(<NetworkPill />)
    const pill = await screen.findByTestId('network-pill')
    expect(pill.textContent).toBe('网络3/4')
    expect(pill.getAttribute('aria-label')).toBe('网络 3/4 通')
    expect(pill.dataset.state).toBe('down')
    expect(pill.querySelector('[data-state="down"]')).not.toBeNull()
    fireEvent.click(pill)
    const dialog = screen.getByRole('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.parentElement!.className).toContain('place-items-center')
    expect(dialog.parentElement!.className).toContain('fixed')
    expect(screen.getByTestId('network-title').textContent).toBe('Jenkins 连不上')
    // The state in its colour, never a mascot (the popup opens from the status bar on every page).
    expect(screen.getByTestId('network-mark').dataset.state).toBe('down')
    expect(screen.getByTestId('network-count').textContent).toBe('3/4个服务通')
    const rows = screen.getAllByTestId('network-row')
    expect(rows).toHaveLength(4)
    expect([...rows[2]!.querySelectorAll('td')].map((cell) => cell.textContent)).toEqual(['Jenkins', '全部站点', '不通', '等了 2.5 秒没有回应'])
    expect([...rows[1]!.querySelectorAll('td')].map((cell) => cell.textContent)).toEqual(['Argo CD', 'CP · UAT', '通', '0.2 秒有回应'])
    expect(within(screen.getByTestId('network-row-not-checked')).getByText('日志')).toBeTruthy()
    expect(within(screen.getByTestId('network-row-not-checked')).getByText('走公网，不检查')).toBeTruthy()
    expect(dialog.textContent).toContain('每 5 秒自动检查一次')
    expect(document.querySelector('[placeholder]')).toBeNull()
    expect(dialog.querySelector('img')).toBeNull()
    expect(screen.queryByTestId('network-mascot')).toBeNull()
  })

  it('the platform has one row for every site, named 平台 in Chinese and Platform in English', async () => {
    tauri.answer = (cmd) => (cmd === 'sase_gate_status' ? net([check({}), check({ module: 'platform', site: null, env: null, target: 'platform.example.test:443' })]) : undefined)
    render(<NetworkPill />)
    fireEvent.click(await screen.findByTestId('network-pill'))
    const cells = (row: HTMLElement) => [...row.querySelectorAll('td')].map((cell) => cell.textContent)
    expect(screen.getAllByTestId('network-row').map(cells).map((row) => row.slice(0, 3))).toContainEqual(['平台', '全部站点', '通'])
    cleanup()
    setLanguage('en')
    render(<NetworkPill />)
    fireEvent.click(await screen.findByTestId('network-pill'))
    expect(screen.getAllByTestId('network-row').map(cells).map((row) => row[0])).toContain('Platform')
  })

  it('a row opened anyway says so', async () => {
    tauri.answer = (cmd) => (cmd === 'sase_gate_status' ? net([check({}), jenkins({ openedAnyway: true })]) : undefined)
    render(<NetworkPill />)
    fireEvent.click(await screen.findByTestId('network-pill'))
    const rows = screen.getAllByTestId('network-row')
    expect(rows[1]!.querySelectorAll('td')[3]!.textContent).toBe('等了 2.5 秒没有回应 · 已手动打开')
    expect(within(rows[0]!).queryByTestId('network-row-opened')).toBeNull()
  })

  it('再查一次 runs a round now and shows its answer; 复制诊断 copies the diagnostics', async () => {
    const allUp = net([check({}), jenkins({ state: 'up', ok: true, latencyMs: 300, reason: null, fails: 0, downSince: null })], { lastRoundAt: 2 })
    tauri.answer = (cmd) => (cmd === 'sase_gate_status' ? fourWithJenkinsDown() : cmd === 'sase_gate_recheck' ? allUp : cmd === 'sase_gate_diagnostics' ? 'Penguin network check diagnostics' : undefined)
    render(<NetworkPill />)
    fireEvent.click(await screen.findByTestId('network-pill'))
    fireEvent.click(screen.getByTestId('network-recheck'))
    await waitFor(() => expect(screen.getByTestId('network-title').textContent).toBe('全部连得上'))
    expect(tauri.calls.some((c) => c.cmd === 'sase_gate_recheck')).toBe(true)
    expect(screen.getByTestId('network-mark').dataset.state).toBe('up')
    expect(screen.getByTestId('network-pill').dataset.state).toBe('up')
    fireEvent.click(screen.getByTestId('network-copy'))
    await waitFor(() => expect(clipboard.copied).toEqual(['Penguin network check diagnostics']))
    expect(screen.getByRole('status').textContent).toBe('已复制')
  })

  it('关闭 and Escape close it; a round heard later updates the pill', async () => {
    tauri.answer = (cmd) => (cmd === 'sase_gate_status' ? fourWithJenkinsDown() : undefined)
    render(<NetworkPill />)
    fireEvent.click(await screen.findByTestId('network-pill'))
    fireEvent.click(screen.getByTestId('network-close'))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByTestId('network-pill'))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    act(() => tauri.listeners.get('network-check')!({ payload: net([check({}), jenkins({ state: 'checking', ok: false })]) }))
    expect(screen.getByTestId('network-pill').getAttribute('aria-label')).toBe('网络 1/2 通')
    expect(screen.getByTestId('network-pill').dataset.state).toBe('checking')
  })
})
