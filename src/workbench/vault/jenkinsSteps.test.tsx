// CP UAT r5 (2026-11-29): an UNSTABLE build said nothing about which step failed. A finished build's console shows, above
// the log, 服务清单更新 / Argo 刷新 / 构建收尾 each ok or failed with the reason line, and the services it covered, from
// the same Rust reading the AI's jenkins_builds deploy_of gives. Made-up names only.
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

import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { setLanguage } from '../lib/i18n'
import { JenkinsPane } from './JenkinsPane'
import type { JenkinsBuild, JenkinsDeploy, JenkinsJobDetail } from './opsApi'
import { resetOpsCache } from './opsCache'
import { OPS_LOCAL_KEY } from './opsLocal'

const JOB = 'TEAM/branch-update'
const build = (number: number, result: string): JenkinsBuild => ({ number, result, building: false, timestamp: Date.now() - 60_000, durationMs: 60_000, by: 'someone', parameters: {} })
const deploy = (patch: Partial<JenkinsDeploy>): JenkinsDeploy => ({ images: [], manifests: [], gitops_repo: null, gitops_branch: null, gitops_commit: null, app_repo: null, app_commit: null, steps: [], services: [], ...patch })
const DEPLOYS: Record<number, JenkinsDeploy> = {
  1640: deploy({
    steps: [
      { kind: 'manifests', name: '服务清单更新', ok: true, reason: null },
      { kind: 'argo_refresh', name: 'Argo 刷新', ok: false, reason: 'level=fatal msg="rpc error: code = Unauthenticated"' },
      { kind: 'finish', name: '构建收尾', ok: false, reason: 'curl: (6) Could not resolve host: jenkins.example.invalid' },
    ],
    services: ['svc-alpha', 'svc-beta', 'svc-gamma', 'svc-delta'],
  }),
  1641: deploy({
    steps: [{ kind: 'manifests', name: '服务清单更新', ok: true, reason: null }, { kind: 'argo_refresh', name: 'Argo 刷新', ok: true, reason: null }], services: ['svc-alpha'],
    children: [{ job: 'TEAM/deploy-child', number: null, result: null }],
    timing: { total_ms: 676_903, queue_ms: null, stages: [{ name: 'Update Branch', status: 'SUCCESS', duration_ms: 61_500 }, { name: 'Argo Refresh', status: 'NOT_EXECUTED', duration_ms: null }] },
  }),
}
const detail = (deployOf?: number[]): JenkinsJobDetail => ({
  fullName: JOB, buildable: true, lastParameters: {}, parameters: [], builds: [build(1641, 'SUCCESS'), build(1640, 'UNSTABLE')],
  ...(deployOf ? { deploys: Object.fromEntries(deployOf.map((n) => [String(n), { deploy: DEPLOYS[n]!, console_cut: false }])) } : {}),
})
const buildRow = (n: number): HTMLElement => screen.getAllByTestId('jenkins-build-row').find((row) => row.getAttribute('aria-label')?.startsWith(`#${n} `))!

beforeEach(() => {
  resetOpsCache()
  setLanguage('zh', { remember: false })
  tauri.calls = []
  tauri.answer = (cmd, args) => {
    const a = args.args as { deploy_of?: number[] } | undefined
    return cmd === 'jenkins_list_jobs' ? [] : cmd === 'jenkins_builds' ? detail(a?.deploy_of) : cmd === 'jenkins_console' ? { text: 'hello\n', next: 6, more: false } : undefined
  }
  deletePersistedValue(OPS_LOCAL_KEY)
  setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})

describe('a finished build says how each step went', () => {
  it('UNSTABLE #1640: the failed steps with their reason lines, and the four services it covered', async () => {
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(screen.getAllByTestId('jenkins-build-row')).toHaveLength(2))
    fireEvent.click(buildRow(1640))
    const box = await screen.findByTestId('jenkins-steps')
    const rows = within(box).getAllByTestId('jenkins-step')
    expect(rows.map((row) => row.getAttribute('data-ok'))).toEqual(['true', 'false', 'false'])
    expect(rows[0]!.textContent).toContain('服务清单更新')
    expect(rows[0]!.textContent).toContain('成功')
    expect(rows[1]!.textContent).toContain('Argo 刷新')
    expect(rows[1]!.textContent).toContain('失败')
    expect(rows[1]!.textContent).toContain('code = Unauthenticated')
    expect(rows[2]!.textContent).toContain('Could not resolve host')
    expect(within(box).getByTestId('jenkins-services').textContent).toBe('覆盖服务（4）：svc-alpha、svc-beta、svc-gamma、svc-delta')
    expect(tauri.calls.some((call) => call.cmd === 'jenkins_builds' && (call.args.args as { deploy_of?: number[] }).deploy_of?.[0] === 1640)).toBe(true)
  })

  it('#1641 covered one service: shown, so what the next build left out is visible', async () => {
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(screen.getAllByTestId('jenkins-build-row')).toHaveLength(2))
    fireEvent.click(buildRow(1641))
    expect((await screen.findByTestId('jenkins-services')).textContent).toBe('覆盖服务（1）：svc-alpha')
  })

  it('#1641 says total, queue and stage times apart (未知 when Jenkins does not say), and a child job only as requested', async () => {
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(screen.getAllByTestId('jenkins-build-row')).toHaveLength(2))
    fireEvent.click(buildRow(1641))
    expect((await screen.findByTestId('jenkins-timing')).textContent).toBe('总耗时 11 分 17 秒 · 排队耗时 未知 · 阶段耗时 Update Branch 1 分 02 秒、Argo Refresh 未执行')
    expect(screen.getByTestId('jenkins-child').textContent).toBe('子任务 TEAM/deploy-child：已请求调度，子任务结果未知')
  })
})

describe('the build list', () => {
  it('says each result in words and how long it ran; a build still running counts on', async () => {
    const running: JenkinsBuild = { ...build(1642, ''), result: null, building: true, timestamp: Date.now() - 65_000, durationMs: 0 }
    tauri.answer = (cmd) => cmd === 'jenkins_list_jobs' ? [] : cmd === 'jenkins_builds' ? { ...detail(), builds: [running, build(1641, 'SUCCESS'), build(1640, 'FAILURE')] } : undefined
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(screen.getAllByTestId('jenkins-build-row')).toHaveLength(3))
    const cells = (n: number): string[] => [...buildRow(n).children].slice(2, 5).map((cell) => cell.textContent ?? '')
    expect(cells(1641)).toEqual(['成功', 'someone', '1 分 00 秒'])
    expect(cells(1640)[0]).toBe('失败')
    expect(buildRow(1640).children[2]!.className).toContain('text-destructive')
    const before = cells(1642)[2]
    expect(before).toMatch(/^1 分 \d\d 秒$/)
    await waitFor(() => expect(cells(1642)[2]).not.toBe(before), { timeout: 3000 })
  })

  it('folds the job list in a narrow window while a job is open, and opens it to choose another', async () => {
    render(<JenkinsPane jenkinsUrl={null} />)
    const other = await screen.findByTestId('jenkins-other-job')
    const folded = (): boolean => screen.getByTestId('jenkins-groups').className.includes('max-md:hidden')
    expect([other.getAttribute('aria-expanded'), folded()]).toEqual(['false', true])
    fireEvent.click(other)
    expect([other.getAttribute('aria-expanded'), folded()]).toEqual(['true', false])
    fireEvent.click(screen.getAllByTestId('jenkins-job-row')[0]!)
    expect(folded()).toBe(true)
  })
})
