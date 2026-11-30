// The update gate as the person sees it (mock approved 2026-11-30): each screen's words and buttons, the MCP pause
// line where the mock has it, a gated cold start that never mounts the app, and a gate found mid-use over an inert app.
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createUpdateController, type Deps, type Snapshot } from '@/lib/update-gate/controller'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null), isTauri: () => false }))
vi.mock('@tauri-apps/plugin-updater', () => ({ check: vi.fn(async () => null) }))
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn(async () => undefined) }))
const shared = vi.hoisted(() => ({ controller: null as unknown }))
vi.mock('./updateApi', () => ({ appUpdateController: () => shared.controller }))

import { setLanguage } from '../lib/i18n'
import { UpdateGate, UpdateGatePage, failureDetail, type GateActions } from './UpdateGate'

const base: Snapshot = { enabled: true, current: '1.16.0', required: '1.17.0', notes: '- Broker: filter sends by result\n- SLS: faster\n- Fixed: Jenkins logs\n- Settings: partial export', screen: { kind: 'required' }, mountApp: false, checking: false, lastCheckAt: null, lastCheckOk: true }
const actions = (): GateActions => ({ update: vi.fn(), retry: vi.fn(), recheck: vi.fn(), waitForBusy: vi.fn(), stopBusyAndUpdate: vi.fn(), restart: vi.fn() })
const page = (patch: Partial<Snapshot>, acts = actions()) => render(<UpdateGatePage snap={{ ...base, ...patch }} actions={acts} moving={false} />)

beforeEach(() => setLanguage('zh'))
afterEach(() => setLanguage('zh'))

describe('UpdateGatePage', () => {
  it('需要更新: both versions, the notes, one button and the MCP line', () => {
    const acts = actions()
    page({}, acts)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('有新版本，先更新一下')
    expect(screen.getByTestId('update-gate-versions').textContent).toContain('1.16.0')
    expect(screen.getByTestId('update-gate-versions').textContent).toContain('1.17.0')
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Broker: filter sends by result', 'SLS: faster', 'Fixed: Jenkins logs', 'Settings: partial export'])
    expect(screen.getByTestId('update-gate-mcp').textContent).toBe('AI 工具（MCP）也已暂停，更新后自动恢复')
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['下载并更新'])
    fireEvent.click(screen.getByTestId('update-gate-download'))
    expect(acts.update).toHaveBeenCalledTimes(1)
    // One click at a time.
    fireEvent.click(screen.getByTestId('update-gate-download'))
    expect(acts.update).toHaveBeenCalledTimes(1)
  })

  it('正在检查: a spinner, no MCP line, no button', () => {
    page({ screen: { kind: 'checking' } })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('正在检查更新')
    expect(screen.getByRole('status')).toBeTruthy()
    expect(screen.queryByTestId('update-gate-mcp')).toBeNull()
    expect(screen.queryAllByRole('button')).toEqual([])
  })

  it('下载中: percent and MB; size unknown is indeterminate; nothing to cancel', () => {
    const view = page({ screen: { kind: 'downloading', downloaded: 40_265_318, total: 64_906_444 } })
    const bar = screen.getByRole('progressbar')
    expect(bar.getAttribute('aria-valuenow')).toBe('62')
    expect(bar.textContent).toContain('38.4 / 61.9 MB')
    expect(screen.queryAllByRole('button')).toEqual([])
    view.rerender(<UpdateGatePage snap={{ ...base, screen: { kind: 'downloading', downloaded: 25_270_682, total: null } }} actions={actions()} moving={false} />)
    expect(screen.getByRole('progressbar').getAttribute('aria-busy')).toBe('true')
    expect(screen.getByRole('progressbar').textContent).toContain('已下载 24.1 MB')
    expect(screen.getByRole('progressbar').textContent).toContain('总大小未知')
  })

  it('已装好: restart only on the click', () => {
    const acts = actions()
    page({ screen: { kind: 'installed' } }, acts)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('装好了')
    expect(acts.restart).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('update-gate-restart'))
    expect(acts.restart).toHaveBeenCalledTimes(1)
  })

  it('有工作没做完: what runs, wait or stop, and the no-resend warning', () => {
    const acts = actions()
    const view = page({ screen: { kind: 'busy', waiting: false, items: [{ kind: 'broker_send', count: 1, oldestSeconds: 12, done: false }, { kind: 'jenkins_follow', count: 2, oldestSeconds: 30, done: false }] } }, acts)
    expect(screen.getByTestId('update-gate-busy').textContent).toContain('Broker 发送1 个在等结果已等 12 秒')
    expect(screen.getByTestId('update-gate-busy').textContent).toContain('Jenkins 日志实时流2 个在读停了不丢东西')
    expect(screen.getByTestId('update-gate-warn').textContent).toBe('停止的话，还没回结果的发送不会重发。')
    expect(screen.queryByTestId('update-gate-mcp')).toBeNull()
    fireEvent.click(screen.getByTestId('update-gate-wait'))
    expect(acts.waitForBusy).toHaveBeenCalled()
    view.rerender(<UpdateGatePage snap={{ ...base, screen: { kind: 'busy', waiting: true, items: [{ kind: 'jenkins_follow', count: 2, oldestSeconds: 30, done: false }, { kind: 'broker_send', count: 1, oldestSeconds: 12, done: true }] } }} actions={acts} moving={false} />)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('等它们做完就更新')
    expect(screen.getByTestId('update-gate-waiting').textContent).toBe('还剩 1 项')
    expect(screen.getByTestId('update-gate-busy').textContent).toContain('结果回来了')
    expect(screen.getByTestId('update-gate-warn').textContent).toBe('停止的话，实时查看和日志流会断开；Jenkins 上的构建照常跑。')
    fireEvent.click(screen.getByTestId('update-gate-stop'))
    expect(acts.stopBusyAndUpdate).toHaveBeenCalled()
  })

  it('失败: the step that failed, retry and check again, copyable details; never 暂时继续使用', () => {
    const acts = actions()
    page({ screen: { kind: 'failed', step: 'sign', message: 'The signature verification failed', at: Date.UTC(2026, 10, 30, 6, 2, 48) } }, acts)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('签名对不上，没有安装')
    expect(screen.getByRole('alertdialog').textContent).toContain('没有安装它')
    const steps = screen.getByTestId('update-gate-steps').textContent
    expect(steps).toBe('下载完成签名检查对不上安装没进行')
    expect(screen.queryByText(/暂时继续使用/)).toBeNull()
    fireEvent.click(screen.getByTestId('update-gate-details'))
    expect(screen.getByTestId('update-gate-detail').textContent).toBe('step: signature\nversion: 1.16.0 -> 1.17.0\nerror: The signature verification failed\nresult: not installed, file discarded, still 1.16.0\nat: 2026-11-30 14:02:48 (MYT)')
    fireEvent.click(screen.getByTestId('update-gate-retry'))
    expect(acts.retry).toHaveBeenCalled()
    expect(screen.getByTestId('update-gate-mcp')).toBeTruthy()
  })

  it('failure details name each step', () => {
    const at = Date.UTC(2026, 10, 30, 6, 2, 11)
    expect(failureDetail({ kind: 'failed', step: 'download', message: 'reset', at }, '1.16.0', '1.17.0')).toContain('step: download')
    expect(failureDetail({ kind: 'failed', step: 'install', message: 'denied', at }, '1.16.0', '1.17.0')).toContain('result: still 1.16.0')
  })

  it('English too', () => {
    setLanguage('en')
    page({})
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('A new version is out: update first')
    expect(screen.getByRole('button').textContent).toBe('Download and update')
  })
})

describe('UpdateGate', () => {
  function deps(remote: string | null): Deps {
    return {
      devBuild: false,
      check: async () => (remote ? { version: remote, body: null, download: async () => {}, install: async () => {} } : null),
      state: async () => ({ enabled: true, current: '1.16.0', required: null, blocked: false, lastCheckAt: null, lastCheckOk: null }),
      record: async (r) => ({ enabled: true, current: '1.16.0', required: r.outcome === 'found' ? r.version : null, blocked: r.outcome === 'found', lastCheckAt: 1, lastCheckOk: r.outcome !== 'failed' }),
      phase: async () => {},
      busy: async () => [],
      stopBusy: async () => {},
      restart: vi.fn(async () => {}),
      monoNow: () => performance.now(),
      wallNow: () => Date.now(),
      onFocus: () => () => {},
    }
  }

  it('a gated cold start never mounts the app', async () => {
    shared.controller = createUpdateController(deps('1.17.0'))
    render(<UpdateGate><div data-testid="the-app" /></UpdateGate>)
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(screen.getByTestId('update-gate').getAttribute('data-screen')).toBe('required')
    expect(screen.queryByTestId('the-app')).toBeNull()
  })

  it('no update: the app mounts and nothing covers it', async () => {
    shared.controller = createUpdateController(deps(null))
    render(<UpdateGate><div data-testid="the-app" /></UpdateGate>)
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(screen.getByTestId('the-app')).toBeTruthy()
    expect(screen.queryByTestId('update-gate')).toBeNull()
  })

  it('found mid-use: the app stays mounted, inert, under the gate', async () => {
    let remote: string | null = null
    const d = deps(null)
    d.check = async () => (remote ? { version: remote, body: null, download: async () => {}, install: async () => {} } : null)
    const controller = createUpdateController(d)
    shared.controller = controller
    render(<UpdateGate><div data-testid="the-app" /></UpdateGate>)
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    remote = '1.17.0'
    await act(async () => { await controller.checkNow() })
    expect(screen.getByTestId('the-app')).toBeTruthy()
    expect(screen.getByTestId('update-gate-app').hasAttribute('inert')).toBe(true)
    expect(screen.getByTestId('update-gate').getAttribute('data-screen')).toBe('required')
  })
})
